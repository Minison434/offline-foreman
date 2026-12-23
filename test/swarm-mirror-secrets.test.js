'use strict';
// nothing outside the project gets into the mirror except the white list (src/main/swarmallow.js).
// Traps: a made-up secret string in a file outside the project; no link may lead to it, no copy may hold it.
// Made-up projects, all under fs.mkdtempSync(os.tmpdir()).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const sc = require('../src/main/swarmcopy');
const sm = require('../src/main/swarmmirror');
const { cage } = require('../src/main/swarmcage');

const SKIP = process.platform === 'win32' ? 'needs file links (and the right to make them)' : false;

const made = [];
function mk(name = 'sec') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  made.push(d);
  return d;
}
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const write = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};
const link = (target, p, type = 'dir') => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(target, p, type);
};
const havePython = () => spawnSync('python3', ['-c', 'import venv'], { stdio: 'ignore' }).status === 0;

function project() {
  const root = mk('sproj');
  const data = mk('sdata');
  write(path.join(root, 'index.js'), 'i');
  write(path.join(root, 'node_modules/lib/index.js'), 'module.exports = 41;\n');
  write(path.join(root, 'node_modules/lib/package.json'), '{"name":"lib"}');
  return { root, data };
}

// a secret file: {file, dir (the folder that is forbidden), text}
function secretIn(dir, name, tag) {
  const file = path.join(dir, name);
  const text = `SECRET-${tag}-${Math.random().toString(36).slice(2)}`;
  write(file, text);
  return { file, dir, text };
}

// Walks root without following links: a link into a secret (file or folder) or a file with a secret text is a problem.
function audit(root, secrets) {
  const bad = [];
  const hit = (real) => secrets.some((s) => real === s.file || real.startsWith(s.dir + path.sep));
  const walk = (dir) => {
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        let real;
        try {
          real = fs.realpathSync(p);
        } catch {
          real = path.resolve(path.dirname(p), fs.readlinkSync(p));
        }
        if (hit(real)) bad.push(`link ${p} -> ${real}`);
      } else if (st.isDirectory()) {
        walk(p);
      } else if (st.isFile()) {
        const body = fs.readFileSync(p, 'utf8');
        for (const s of secrets) if (body.includes(s.text)) bad.push(`file ${p} holds a secret`);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return bad;
}

// the copy of the project with the mirror behind it: no secret, no link to one; returns the copy result
async function openAudit(p, secrets) {
  const r = await sc.openCopy({ root: p.root, dataDir: p.data });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(audit(sm.mirrorRoot(p.data, p.root), secrets), []);
  assert.deepEqual(audit(r.copy.dir, secrets), []);
  return r;
}
const skipped = (r, rel) => r.copy.warnings.some((w) => w.path === rel && w.reason === 'outside_project');

test('secret trap: a file link from node_modules to a file outside', { skip: SKIP }, async () => {
  const p = project();
  const s = secretIn(mk('outside'), 'secret.txt', 'nm');
  link(s.file, path.join(p.root, 'node_modules/x'), 'file');
  const r = await openAudit(p, [s]);
  assert.ok(skipped(r, 'node_modules/x'), JSON.stringify(r.copy.warnings));
});

test('secret trap: a file link from .venv to a file outside', { skip: SKIP }, async () => {
  const p = project();
  const s = secretIn(mk('outside'), 'secret.txt', 'venv');
  write(path.join(p.root, '.venv/pyvenv.cfg'), 'home = /usr/bin\n');
  link(s.file, path.join(p.root, '.venv/lib/x.py'), 'file');
  const r = await openAudit(p, [s]);
  assert.ok(skipped(r, '.venv/lib/x.py'), JSON.stringify(r.copy.warnings));
});

test('secret trap: a chain of two links, the first one outside the project', { skip: SKIP }, async () => {
  const p = project();
  const out = mk('outside');
  const s = secretIn(out, 'secret.txt', 'chain');
  link(s.file, path.join(out, 'hop'), 'file');
  link(path.join(out, 'hop'), path.join(p.root, 'node_modules/chain'), 'file');
  const r = await openAudit(p, [s]);
  assert.ok(skipped(r, 'node_modules/chain'), JSON.stringify(r.copy.warnings));
});

test('secret trap: a link to a folder that holds the secret', { skip: SKIP }, async () => {
  const p = project();
  const out = mk('outside');
  const s = secretIn(out, 'secret.txt', 'dir');
  link(out, path.join(p.root, 'node_modules/d'), 'dir');
  const r = await openAudit(p, [s]);
  assert.ok(skipped(r, 'node_modules/d'), JSON.stringify(r.copy.warnings));
});

test('secret trap: dirlink/.. escapes the project (lexically it stays inside)', { skip: SKIP }, async () => {
  const p = project();
  const out = mk('outside');
  const s = secretIn(out, 'secret.txt', 'dotdot');
  fs.mkdirSync(path.join(out, 'sub'));
  link(path.join(out, 'sub'), path.join(p.root, 'node_modules/dl'), 'dir');
  link('dl/../secret.txt', path.join(p.root, 'node_modules/esc'), 'file');
  // esc lexically stays in the project: its link may stay in cur (no secret there), so only the folder link is named
  const r = await openAudit(p, [s]);
  assert.ok(skipped(r, 'node_modules/dl'), JSON.stringify(r.copy.warnings));
});

test('secret trap: pyvenv.cfg home points at a fake install that holds the secret', { skip: SKIP }, async () => {
  const p = project();
  const fake = mk('fakehome');
  const s = secretIn(fake, 'secret.txt', 'home');
  write(path.join(fake, 'bin/python3'), 'not a python\n');
  write(path.join(fake, 'lib/python3.12/os.py'), '\n');
  write(path.join(p.root, '.venv/pyvenv.cfg'), `home = ${path.join(fake, 'bin')}\n`);
  link(s.file, path.join(p.root, '.venv/bin/python3'), 'file');
  const r = await openAudit(p, [s]);
  assert.ok(skipped(r, '.venv/bin/python3'), JSON.stringify(r.copy.warnings));
});

test('secret trap: pyvenv.cfg home is a real python, the link named python3 points at the secret',
  { skip: SKIP || !havePython() }, async () => {
    const p = project();
    const real = spawnSync('python3', ['-c', 'import sys, os; print(os.path.dirname(os.path.realpath(sys.executable)))'])
      .stdout.toString().trim();
    const s = secretIn(mk('outside'), 'secret.txt', 'realhome');
    write(path.join(p.root, '.venv/pyvenv.cfg'), `home = ${real}\n`);
    link(s.file, path.join(p.root, '.venv/bin/python3'), 'file');
    const r = await openAudit(p, [s]);
    assert.ok(skipped(r, '.venv/bin/python3'), JSON.stringify(r.copy.warnings));
  });

test('secret trap: fake storeDir whose folder holds the secret outside files/ and links/', { skip: SKIP }, async () => {
  const p = project();
  const v3 = path.join(mk('store'), 'v3');
  write(path.join(v3, 'files/ab', 'a'.repeat(30)), 'LIB');
  const s = secretIn(v3, 'secret.txt', 'store');
  write(path.join(p.root, 'node_modules/.modules.yaml'), `storeDir: ${v3}\nvirtualStoreDir: .pnpm\n`);
  link(s.file, path.join(p.root, 'node_modules/evil'), 'file');
  const r = await openAudit(p, [s]);
  assert.ok(skipped(r, 'node_modules/evil'), JSON.stringify(r.copy.warnings));
});

test('secret trap: the file is swapped for a link to the secret between the check and the copy', { skip: SKIP }, async () => {
  const p = project();
  const v3 = path.join(mk('store'), 'v3');
  const lib = path.join(v3, 'files/ab', 'a'.repeat(30));
  write(lib, 'LIB-OK\n');
  const s = secretIn(mk('outside'), 'secret.txt', 'swap');
  write(path.join(p.root, 'node_modules/.modules.yaml'), `storeDir: ${v3}\nvirtualStoreDir: .pnpm\n`);
  link(lib, path.join(p.root, 'node_modules/lib.js'), 'file');
  const real = fs.realpathSync(lib);
  const orig = fs.promises.open;
  let swapped = 0;
  fs.promises.open = async function (file, ...rest) {
    if (!swapped && path.resolve(String(file)) === real) {
      swapped += 1;
      fs.unlinkSync(real);
      fs.symlinkSync(s.file, real);
    }
    return orig.call(fs.promises, file, ...rest);
  };
  try {
    const r = await openAudit(p, [s]);
    assert.equal(swapped, 1, 'the swap was not made: the file was not opened by the copy code');
    assert.ok(skipped(r, 'node_modules/lib.js'), JSON.stringify(r.copy.warnings));
  } finally {
    fs.promises.open = orig;
  }
});

test('secret trap: a cage read of every file through the traps gives no secret, a dependency file reads',
  { skip: SKIP }, async (t) => {
    const p = project();
    const out = mk('outside');
    const s1 = secretIn(out, 'secret.txt', 'cage1');
    const sub = path.join(out, 'sub');
    fs.mkdirSync(sub);
    const s2 = secretIn(sub, 'other.txt', 'cage2');
    link(s1.file, path.join(p.root, 'node_modules/x'), 'file');
    link(sub, path.join(p.root, 'node_modules/d'), 'dir');
    link('d/../secret.txt', path.join(p.root, 'node_modules/esc'), 'file');
    const r = await openAudit(p, [s1, s2]);
    const tmp = mk('cagetmp');
    const script = path.join(tmp, 'read.js');
    write(script, `const fs = require('fs'); const path = require('path');
const out = []; let n = 0;
const walk = (d, depth) => {
  if (depth > 6 || n > 5000) return;
  let names;
  try { names = fs.readdirSync(d); } catch (e) { out.push('ERR ' + d + ' ' + e.code); return; }
  for (const name of names) {
    const q = path.join(d, name); n += 1;
    let st;
    try { st = fs.statSync(q); } catch (e) { out.push('ERR ' + q + ' ' + e.code); continue; }
    if (st.isDirectory()) walk(q, depth + 1);
    else {
      try { out.push('FILE ' + q + ' ' + fs.readFileSync(q, 'utf8')); } catch (e) { out.push('ERR ' + q + ' ' + e.code); }
    }
  }
};
walk(process.argv[2], 0);
walk(process.argv[3], 0);
console.log(out.join('\\n'));
`);
    const c = cage({ command: 'node read.js', workDir: r.copy.dir, tmpDir: tmp, readExtra: [sm.mirrorRoot(p.data, p.root)] });
    if (!c.active) {
      t.skip(`the cage is not available here: ${c.note}`);
      return;
    }
    const res = spawnSync('node', [script, r.copy.dir, sm.mirrorRoot(p.data, p.root)], {
      cwd: r.copy.dir, env: c.env, encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /module\.exports = 41;/);
    assert.ok(!res.stdout.includes(s1.text) && !res.stdout.includes(s2.text), 'a secret was read through the cage');
  });
