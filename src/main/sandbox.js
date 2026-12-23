// Runs a piece of JavaScript code in a separate Node process with the permission model on: it reads only the project
// folder (and the guard file), writes only into <root>/.hub-tmp, and the network and child processes are blocked by the
// guard (see GUARD below). The code is written to a temporary .cjs file next to the project files and removed after the
// run. Used by the hub; it never throws from runCode.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const runcmd = require('./runcmd');

const OUTPUT_KEEP = 20000; // characters of output kept while the process runs (the tail)
const LONG_LINE = 300; // a line longer than this is minified code (Electron's own files), not a message
const MESSAGE = /Error|error:/; // such a long line is kept when it carries an error
const BLOCKED = ['net', 'tls', 'http', 'https', 'http2', 'dgram', 'dns', 'child_process', 'cluster', 'worker_threads', 'inspector'];
const BLOCKED_GLOBALS = ['fetch', 'WebSocket', 'EventSource'];

// Loaded with --require before the code. Blocked modules and globals throw on any use.
const GUARD = `'use strict';
const Module = require('module');
const BLOCKED = ${JSON.stringify(BLOCKED)};
const BLOCKED_GLOBALS = ${JSON.stringify(BLOCKED_GLOBALS)};
const msg = (name) => 'not available in the sandbox: ' + name;
const stubs = new Map();
function stubFor(name) {
  if (!stubs.has(name)) {
    stubs.set(name, new Proxy(function () {}, {
      get() { throw new Error(msg(name)); },
      set() { throw new Error(msg(name)); },
      apply() { throw new Error(msg(name)); },
      construct() { throw new Error(msg(name)); },
    }));
  }
  return stubs.get(name);
}
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const name = String(request).replace(/^node:/, '');
  if (BLOCKED.includes(name)) return stubFor(name);
  return origLoad.apply(this, arguments);
};
// import() does not go through Module._load: a resolve hook blocks it too (Node 22.15+, registerHooks).
if (typeof Module.registerHooks === 'function') {
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const name = String(specifier).replace(/^node:/, '');
      if (BLOCKED.includes(name)) {
        return { url: 'data:text/javascript,' + encodeURIComponent('throw new Error(' + JSON.stringify(msg(name)) + ')'), shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
for (const g of BLOCKED_GLOBALS) {
  Object.defineProperty(globalThis, g, {
    value: function () { throw new Error(msg(g)); },
    writable: true,
    configurable: true,
  });
}
`;

/**
 * Each run of long lines (minified code) becomes one line "[N long lines omitted]"; a long line with Error or error: stays.
 */
function omitLongLines(text) {
  const out = [];
  let run = 0;
  const flush = () => {
    if (run) out.push(`[${run} long lines omitted]`);
    run = 0;
  };
  for (const line of text.split('\n')) {
    if (line.length > LONG_LINE && !MESSAGE.test(line)) {
      run += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out.join('\n');
}

/** Time limit in seconds: clamp(timeoutSec, 1, 60); a value that is not a number gives 10. */
function clampSec(v) {
  const t = Number(v);
  return Number.isFinite(t) ? Math.min(60, Math.max(1, t)) : 10;
}

/** Stops the process and everything it started. */
function killTree(child, platform) {
  try {
    if (platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      return;
    }
    if (Number.isInteger(child.pid) && child.pid > 1) {
      try {
        process.kill(-child.pid, 'SIGKILL'); // the whole process group (the child is detached)
        return;
      } catch { /* no group: stop the child itself */ }
    }
    child.kill('SIGKILL');
  } catch { /* the process is already gone */ }
}

/**
 * createSandbox({root, dataDir, platform, spawnFn}) -> {runCode, available}.
 * root: function returning the project folder. dataDir: folder where the guard file is written.
 */
function createSandbox({ root, dataDir, platform = process.platform, spawnFn = spawn }) {
  const guardDir = path.join(dataDir, 'sandbox');
  fs.mkdirSync(guardDir, { recursive: true });
  const guardFile = path.join(guardDir, 'guard.cjs');
  fs.writeFileSync(guardFile, GUARD);

  /**
   * Runs [code]. base is the project folder or <root>/.hub-orig (default: the project folder).
   * Resolves {ok, code, timedOut, ms, output}; output is the exit line and the tail of the output.
   */
  async function runCode(opts = {}) {
    const started = Date.now();
    const fail = (output) => ({ ok: false, code: null, timedOut: false, ms: Date.now() - started, output });
    let file = null;
    try {
      const rootAbs = path.resolve(String(root()));
      const realRoot = runcmd.cwdInside(rootAbs, '');
      if (!realRoot) return fail('base is outside the project');
      const base = opts.base ?? rootAbs;
      const real = runcmd.cwdInside(realRoot, path.resolve(realRoot, String(base)));
      if (!real) return fail('base is outside the project');
      const rel = path.relative(realRoot, real);
      if (rel !== '' && rel !== '.hub-orig') return fail('base is outside the project');

      const tmpDir = path.join(realRoot, '.hub-tmp');
      fs.mkdirSync(tmpDir, { recursive: true });
      file = path.join(real, `.hub-run-${crypto.randomBytes(4).toString('hex')}.cjs`);
      fs.writeFileSync(file, String(opts.code ?? ''));

      const sec = clampSec(opts.timeoutSec ?? 10);
      const env = {
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || '',
        TEMP: tmpDir,
        TMP: tmpDir,
        TMPDIR: tmpDir,
        ELECTRON_RUN_AS_NODE: '1',
      };
      const flags = [
        '--permission',
        `--allow-fs-read=${realRoot}`,
        `--allow-fs-read=${guardDir}`,
        `--allow-fs-write=${tmpDir}`,
        '--max-old-space-size=512',
        `--require=${guardFile}`,
      ];

      const r = await new Promise((resolve) => {
        let out = '';
        let timedOut = false;
        let done = false;
        let timer = null;
        const end = (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(res);
        };
        let child;
        try {
          child = spawnFn(process.execPath, [...flags, file], {
            cwd: real,
            env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: platform !== 'win32',
          });
        } catch (e) {
          end({ ok: false, code: null, timedOut: false, output: String(e.message || e) });
          return;
        }
        const add = (d) => {
          out = (out + d.toString()).slice(-OUTPUT_KEEP);
        };
        if (child.stdout) child.stdout.on('data', add);
        if (child.stderr) child.stderr.on('data', add);
        timer = setTimeout(() => {
          timedOut = true;
          killTree(child, platform);
          end({ ok: false, code: null, timedOut: true, output: out });
        }, sec * 1000);
        child.on('error', (e) => end({ ok: false, code: null, timedOut: false, output: out + String(e.message || e) }));
        child.on('close', (code) => end({ ok: code === 0 && !timedOut, code, timedOut, output: out }));
      });
      const output = omitLongLines(runcmd.formatOutput({ ...r, timeoutSec: sec }));
      return { ok: !!r.ok, code: r.code ?? null, timedOut: !!r.timedOut, ms: Date.now() - started, output };
    } catch (e) {
      return fail(String(e.message || e));
    } finally {
      if (file) {
        try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
      }
    }
  }

  /** True when this Node has the permission model (--permission). */
  function available() {
    try {
      return process.allowedNodeEnvironmentFlags.has('--permission');
    } catch {
      return false;
    }
  }

  return { runCode, available };
}

module.exports = { createSandbox, GUARD };
