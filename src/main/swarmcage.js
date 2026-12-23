// Cage for the swarm's commands (node, npm test, ws_test): they run code written by the model with the owner's rights.
// The cage is Node's built-in permission model (--permission, or --experimental-permission on old Node), switched on
// through NODE_OPTIONS of the child's environment. Reads are allowed only in the work folder, the temp folder, extra
// read folders and the Node install folder (npm needs it). Writes are allowed only in the work folder and the temp folder.
// Child processes and workers are allowed only for test runs (node --test, npm, npx, pnpm, yarn).
// The monorepo root (a folder up from the work folder with .git, workspaces, pnpm-workspace.yaml or lerna.json) is
// readable, not writable. The preload (swarmcage-preload.js, copied into the temp folder) puts the cage back on node
// children started with an env without NODE_OPTIONS, and drops the empty --allow-fs-* arguments of node 24's test runner.
// The preload is NOT a security boundary: it only adds limits and repairs arguments.
// The cage covers node processes only. It does not cover shell commands, other interpreters, or links inside the
// work folder that point outside (see the tests that witness this). Written for Linux; Windows is not verified by a run.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const PRELOAD = path.join(__dirname, 'swarmcage-preload.js'); // copied into the temp folder of each run
const PRELOAD_COPY = 'swarm-cage-preload.js';
const MARKERS = ['.git', 'pnpm-workspace.yaml', 'lerna.json']; // a folder with one of these (or package.json workspaces) is a monorepo root
const MONOREPO_UP = 3; // how many levels up from the work folder the root is looked for

const probeCache = new Map(); // exe -> {version, flag}; the cache is per exe name
const FLAGS = ['--permission', '--experimental-permission'];
const TEST_RUN = /(^|[\s;&|(])(npm|npx|pnpm|yarn)(\s|$)|(^|[\s;&|(])node(\s+--?[\w-]+(=\S+)?)*\s+--test(\s|$)/;

/**
 * Finds out which permission flag this exe understands, by a real run of `exe <flag> --allow-fs-read=* -e ""`.
 * Resolves {version, flag, execPath}: version is the output of `exe --version` (or null), flag is '--permission',
 * '--experimental-permission' or null when the exe has no permission model or does not start at all.
 * execPath is the output of `exe -p process.execPath` (the binary of that exe itself), or null when that run fails.
 * Electron as exe gives its own exe here, not the node that runs the commands.
 * spawnFn has the signature of child_process.spawnSync. The result is cached by exe.
 */
function probeNode(exe = 'node', { spawnFn = spawnSync } = {}) {
  if (probeCache.has(exe)) return probeCache.get(exe);
  const run = (args) => {
    try {
      const r = spawnFn(exe, args, { encoding: 'utf8', timeout: 20000, windowsHide: true });
      return r && r.status === 0 && !r.error ? r : null;
    } catch {
      return null;
    }
  };
  const v = run(['--version']);
  const version = v ? String(v.stdout || '').trim() || null : null;
  let flag = null;
  for (const f of FLAGS) {
    if (run([f, '--allow-fs-read=*', '-e', ''])) {
      flag = f;
      break;
    }
  }
  const ep = run(['-p', 'process.execPath']);
  const execPath = ep ? String(ep.stdout || '').trim() || null : null;
  const res = { version, flag, execPath };
  probeCache.set(exe, res);
  return res;
}

/** Forgets the probe cache (used by tests). */
function resetProbeCache() {
  probeCache.clear();
}

/**
 * One NODE_OPTIONS token. Quoted only when it has a space, a double quote or a backslash (then backslash and double
 * quote are escaped inside the quotes); a plain token such as --permission stays bare, so node reads it as a flag.
 */
function quoteOption(text) {
  const t = String(text);
  if (!/[\s"\\]/.test(t)) return t;
  return '"' + t.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** Existing path (realpath when it exists), otherwise the resolved path. */
function absPath(p) {
  const resolved = path.resolve(String(p));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Folder with the node binary tree of the given exe: dirname of dirname (npm lives there); on Windows node.exe sits in
 * the folder itself. Default: the node that runs this code (process.execPath).
 */
function nodeInstallDir(execPath = process.execPath) {
  const exe = absPath(execPath);
  return process.platform === 'win32' ? path.dirname(exe) : path.dirname(path.dirname(exe));
}

/** True when the folder is the home folder or one of its ancestors (or the home folder is inside it). */
function isHomeOrAbove(dir, home) {
  const rel = path.relative(dir, home);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

/** True when the folder has a monorepo marker: .git, pnpm-workspace.yaml, lerna.json, or package.json with workspaces. */
function hasMonorepoMarker(dir) {
  for (const m of MARKERS) {
    if (fs.existsSync(path.join(dir, m))) return true;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return !!pkg && Object.prototype.hasOwnProperty.call(pkg, 'workspaces');
  } catch {
    return false;
  }
}

/**
 * The monorepo root for the given start folders: the nearest ancestor (up to MONOREPO_UP levels, the folder itself is
 * not checked) with a marker. Never the home folder, its ancestors or the root of the disk. Null when none is found.
 */
function monorepoRoot(starts, homeDir) {
  const home = absPath(homeDir);
  for (const start of starts) {
    if (!start) continue;
    let dir = absPath(start);
    for (let i = 0; i < MONOREPO_UP; i++) {
      const parent = path.dirname(dir);
      if (parent === dir) break; // the root of the disk
      dir = parent;
      if (isHomeOrAbove(dir, home)) break;
      if (hasMonorepoMarker(dir)) return dir;
    }
  }
  return null;
}

/**
 * cage({command, workDir, tmpDir, readExtra=[], env=process.env, probe, projectDir, homeDir=os.homedir()}) ->
 * {active, env, note}.
 * probe: a result of probeNode(); by default probeNode('node'). When the node has no permission model, active is false,
 * env is the same object as given, and note says why. Otherwise env is a copy with NODE_OPTIONS (existing options kept)
 * and the temp variables set. The input env is never changed.
 * Also: the monorepo root (see monorepoRoot) is readable, not writable; the preload is copied to tmpDir and loaded
 * through --require. projectDir (optional) is one more start folder for the monorepo search. homeDir is never used as
 * the monorepo root (tests pass their own).
 */
function cage({ command = '', workDir, tmpDir, readExtra = [], env = process.env, probe, projectDir, homeDir = os.homedir() } = {}) {
  const pr = probe || probeNode('node');
  if (!pr || !pr.flag) {
    const what = pr && pr.version ? `node ${pr.version}` : 'node (not found or not started)';
    return { active: false, env, note: `${what} has no permission model; the command runs without the cage` };
  }
  if (!workDir || !tmpDir) throw new Error('cage: workDir and tmpDir are required');

  const work = absPath(workDir);
  const tmp = absPath(tmpDir);
  // the install folder of the node that runs the commands (probe.execPath); without it, of this process's node
  const install = pr.execPath ? nodeInstallDir(pr.execPath) : nodeInstallDir();
  const root = monorepoRoot([workDir, projectDir], homeDir);
  const reads = [work, tmp, ...readExtra.map((p) => absPath(p)), install, ...(root ? [root] : [])];
  const writes = [work, tmp];
  const childOk = TEST_RUN.test(String(command));

  // the preload: a copy in the temp folder, loaded by every node of the cage (the copy is what the cage can read)
  fs.mkdirSync(tmp, { recursive: true });
  const preloadCopy = path.join(tmp, PRELOAD_COPY);
  fs.writeFileSync(preloadCopy, fs.readFileSync(PRELOAD));

  const tokens = [pr.flag, ...reads.map((p) => `--allow-fs-read=${p}`), ...writes.map((p) => `--allow-fs-write=${p}`)];
  if (childOk) tokens.push('--allow-child-process', '--allow-worker');
  tokens.push(`--require=${preloadCopy}`);
  const quoted = tokens.map(quoteOption).join(' ');

  const existing = String(env.NODE_OPTIONS || '').trim();
  const out = {
    ...env,
    NODE_OPTIONS: existing ? `${existing} ${quoted}` : quoted,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    npm_config_cache: path.join(tmp, 'npm-cache'),
    npm_config_logs_dir: path.join(tmp, 'npm-logs'),
    npm_config_userconfig: path.join(tmp, 'npmrc'),
    npm_config_update_notifier: 'false',
  };
  delete out.NODE_TEST_CONTEXT; // node --test sets it for its children; the child must not switch to the test reporter protocol
  const note = `node ${pr.version || ''} with ${pr.flag}; child processes ${childOk ? 'allowed (test run)' : 'denied'}`;
  return { active: true, env: out, note };
}

const REFUSALS = ['ERR_ACCESS_DENIED', 'ERR_DLOPEN_DISABLED', '--permission is required', 'is not allowed in NODE_OPTIONS', '--allow-fs-read= requires an argument'];
const WHAT = {
  ChildProcess: 'запуск программ',
  WorkerThreads: 'рабочие потоки',
  FileSystemRead: 'чтение или запись вне копии проекта',
  FileSystemWrite: 'чтение или запись вне копии проекта',
};
const GENERAL = 'запуск программ, рабочие потоки, чтение или запись вне копии проекта, нативные модули';

/**
 * The output of a command with a note added when the cage refused something: the output first, then one line that says
 * it is the sandbox and not a bug in the code. Without the cage (active false) or without a refusal, the output is
 * returned unchanged. The kind of the refusal comes from "permission: '...'" in the output; without it, a general phrase.
 */
function explain(output, { active } = {}) {
  const text = String(output ?? '');
  if (!active || !REFUSALS.some((r) => text.includes(r))) return text;
  const m = text.match(/permission:\s*'(ChildProcess|FileSystemRead|FileSystemWrite|WorkerThreads)'/);
  const what = m ? WHAT[m[1]] : GENERAL;
  return `${text}\nЭто ограничение песочницы, а не ошибка кода: ${what}. Не исправляйте код из-за этого отказа.`;
}

module.exports = { probeNode, cage, resetProbeCache, explain };
