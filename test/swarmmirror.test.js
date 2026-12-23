'use strict';
// Tests for src/main/swarmmirror.js. Made-up projects, all under fs.mkdtempSync(os.tmpdir()).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const sm = require('../src/main/swarmmirror');
const swarmcopy = require('../src/main/swarmcopy');
const { spawn, spawnSync } = require('node:child_process');
const { dirLink, FILE_LINKS } = require('./links');

const SM_PATH = path.join(__dirname, '..', 'src', 'main', 'swarmmirror.js');
const DAY = 24 * 3600 * 1000;
const metaOf = (dir) => JSON.parse(read(path.join(dir, 'meta.json')));

const made = [];
function mk(name = 'hsm') {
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
const read = (p) => fs.readFileSync(p, 'utf8');
const link = (target, p, type = 'dir') => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (type === 'dir') dirLink(target, p);
  else fs.symlinkSync(target, p, type);
};

// Byte-exact picture of a folder: names, kinds, contents, link targets, mtimes. Links are not followed.
function snap(dir, prefix = '', out = []) {
  for (const n of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    const r = prefix + n;
    if (st.isSymbolicLink()) out.push(`L ${r} ${fs.readlinkSync(p)}`);
    else if (st.isDirectory()) {
      out.push(`D ${r}`);
      snap(p, `${r}/`, out);
    } else out.push(`F ${r} ${st.mtimeMs} ${st.mode} ${fs.readFileSync(p).toString('base64')}`);
  }
  return out;
}

// the name exists (a link is looked at, not followed; a dangling one counts)
const lexists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

function allLinks(dir, out = []) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) out.push(p);
    else if (st.isDirectory()) allLinks(p, out);
  }
  return out;
}

function project() {
  const root = mk('proj');
  const data = mk('data');
  write(path.join(root, 'node_modules/a/index.js'), 'A');
  write(path.join(root, 'node_modules/a/package.json'), '{"name":"a"}');
  write(path.join(root, 'node_modules/b/lib/deep.js'), 'BB');
  write(path.join(root, 'src/main.js'), 'main');
  return { root, data };
}

const run = (p, extra = {}) => sm.ensureMirror({
  dataDir: p.data, realRoot: p.root, rels: ['node_modules'], platform: 'linux', ...extra,
});

async function countCopies(fn) {
  const orig = fs.promises.copyFile;
  const seen = [];
  fs.promises.copyFile = (a, b, c) => {
    seen.push(a);
    return orig.call(fs.promises, a, b, c);
  };
  try {
    return { res: await fn(), seen };
  } finally {
    fs.promises.copyFile = orig;
  }
}

test('first mirror repeats the paths; writes through a link never reach the real folder', async () => {
  const p = project();
  write(path.join(p.root, 'packages/x/node_modules/c.js'), 'C');
  const before = snap(p.root);
  const res = await run(p, { rels: ['node_modules', 'packages/x/node_modules'] });
  assert.deepEqual(res.failed, []);
  const m = sm.mirrorRoot(p.data, p.root);
  assert.equal(res.ok[0].dir, path.join(m, 't', 'node_modules'));
  assert.equal(res.ok[1].dir, path.join(m, 't', 'packages/x/node_modules'));
  assert.equal(res.bytes, 1 + 12 + 2 + 1);

  const copy = mk('copy');
  link(res.ok[0].dir, path.join(copy, 'node_modules'));
  write(path.join(copy, 'node_modules/a/index.js'), 'hacked');
  write(path.join(copy, 'node_modules/new.js'), 'n');
  fs.rmSync(path.join(copy, 'node_modules/b'), { recursive: true });
  assert.deepEqual(snap(p.root), before);
  assert.equal(fs.statSync(path.join(res.ok[0].dir, 'a/index.js')).nlink, 1);
});

test('damage in the mirror is repaired without following planted links', async () => {
  const p = project();
  const res = await run(p);
  const d = res.ok[0].dir;
  const victim = mk('victim');
  write(path.join(victim, 'keep.txt'), 'keep');
  // same size, mtime restored
  const st = fs.statSync(path.join(d, 'a/index.js'));
  fs.writeFileSync(path.join(d, 'a/index.js'), 'Z');
  fs.utimesSync(path.join(d, 'a/index.js'), st.atime, st.mtime);
  fs.rmSync(path.join(d, 'a/package.json'));
  fs.mkdirSync(path.join(d, 'a/package.json'));
  fs.rmSync(path.join(d, 'b'), { recursive: true });
  link(victim, path.join(d, 'b'));
  link(victim, path.join(d, 'extra'));
  write(path.join(d, 'junk/j.txt'), 'j');
  const before = snap(victim);
  const real = snap(p.root);

  const again = await run(p);
  assert.deepEqual(again.failed, []);
  assert.equal(read(path.join(d, 'a/index.js')), 'A');
  assert.equal(read(path.join(d, 'a/package.json')), '{"name":"a"}');
  assert.equal(read(path.join(d, 'b/lib/deep.js')), 'BB');
  assert.equal(fs.lstatSync(path.join(d, 'b')).isSymbolicLink(), false);
  assert.equal(fs.existsSync(path.join(d, 'extra')), false);
  assert.equal(fs.existsSync(path.join(d, 'junk')), false);
  assert.deepEqual(snap(victim), before);
  assert.deepEqual(snap(p.root), real);
});

test('a hardlink planted in the mirror is replaced, not written through', async () => {
  const p = project();
  const res = await run(p);
  const victim = mk('victim');
  write(path.join(victim, 'v.txt'), 'victim');
  const f = path.join(res.ok[0].dir, 'a/index.js');
  fs.rmSync(f);
  fs.linkSync(path.join(victim, 'v.txt'), f);
  await run(p);
  assert.equal(read(path.join(victim, 'v.txt')), 'victim');
  assert.equal(read(f), 'A');
});

test('an update copies only the difference and drops what is gone', async () => {
  const p = project();
  const first = await countCopies(() => run(p));
  assert.equal(first.seen.length, 3);
  const same = await countCopies(() => run(p));
  assert.equal(same.seen.length, 0);
  write(path.join(p.root, 'node_modules/a/index.js'), 'A2');
  write(path.join(p.root, 'node_modules/c.js'), 'c');
  fs.rmSync(path.join(p.root, 'node_modules/b'), { recursive: true });
  const upd = await countCopies(() => run(p));
  assert.deepEqual(upd.seen.map((f) => path.relative(p.root, f).split(path.sep).join('/')).sort(),
    ['node_modules/a/index.js', 'node_modules/c.js']);
  const d = upd.res.ok[0].dir;
  assert.equal(read(path.join(d, 'a/index.js')), 'A2');
  assert.equal(fs.existsSync(path.join(d, 'b')), false);
  assert.equal(fs.statSync(path.join(d, 'c.js')).mtimeMs | 0,
    fs.statSync(path.join(p.root, 'node_modules/c.js')).mtimeMs | 0);
});

test('pnpm and workspace links never lead into the project; workspace goes to the copy via cur', { skip: FILE_LINKS }, async () => {
  const p = project();
  const out = mk('outside');
  write(path.join(out, 'pkg/o.js'), 'o');
  write(path.join(out, 'python3'), 'py');
  write(path.join(p.root, 'node_modules/.pnpm/dep@1/node_modules/dep/i.js'), 'dep');
  write(path.join(p.root, 'packages/ws/index.js'), 'real ws');
  write(path.join(p.root, 'packages/ws/node_modules/own.js'), 'own');
  const nm = path.join(p.root, 'node_modules');
  link('.pnpm/dep@1/node_modules/dep', path.join(nm, 'dep'));
  link(path.join(nm, '.pnpm/dep@1/node_modules/dep'), path.join(nm, 'dep-abs'));
  link('../packages/ws', path.join(nm, 'ws'));
  link(path.join(p.root, 'packages/ws'), path.join(nm, 'ws-abs'));
  link(path.join(nm, 'ws'), path.join(nm, 'ws-chain'));
  link('../../../node_modules/dep', path.join(p.root, 'packages/ws/node_modules/dep'));
  link(path.join(out, 'pkg'), path.join(nm, 'ext'));
  link(path.join(out, 'python3'), path.join(nm, 'py'), 'file');
  link('py', path.join(nm, 'py2'), 'file');
  link(path.join(out, 'python3'), path.join(p.root, 'tools/pyalias'), 'file');
  link(path.join(p.root, 'tools/pyalias'), path.join(nm, 'py3'), 'file');
  link(path.join(p.root, 'src'), path.join(out, 'back'));
  link(path.join(out, 'back'), path.join(nm, 'roundtrip'));
  link('gone', path.join(nm, 'dangling'));
  link(path.join(out, 'nothing'), path.join(nm, 'dangling-out'));

  const before = snap(p.root);
  const rels = ['node_modules', 'packages/ws/node_modules'];
  const res = await run(p, { rels });
  assert.deepEqual(res.failed, []);
  const m = sm.mirrorRoot(p.data, p.root);
  const t = path.join(m, 't');
  const cur = path.join(m, 'cur');
  for (const l of allLinks(t)) {
    const tgt = path.resolve(path.dirname(l), fs.readlinkSync(l));
    assert.ok(!tgt.startsWith(p.root + path.sep) && tgt !== p.root, `${l} -> ${tgt}`);
  }
  const at = (n) => fs.readlinkSync(path.join(t, 'node_modules', n));
  assert.equal(at('dep'), path.join(t, 'node_modules/.pnpm/dep@1/node_modules/dep'));
  assert.equal(at('dep-abs'), path.join(t, 'node_modules/.pnpm/dep@1/node_modules/dep'));
  assert.equal(at('ws'), path.join(cur, 'packages/ws'));
  assert.equal(at('ws-abs'), path.join(cur, 'packages/ws'));
  assert.equal(at('ws-chain'), path.join(t, 'node_modules/ws'));
  // a link to a file outside the project is not on the white list (no store, no python install): skipped, nothing in t
  for (const n of ['py', 'py2', 'py3']) {
    assert.equal(lexists(path.join(t, 'node_modules', n)), false, n);
  }
  assert.equal(at('roundtrip'), path.join(cur, 'src'));
  assert.equal(at('dangling'), path.join(t, 'node_modules/gone'));
  assert.equal(fs.readlinkSync(path.join(t, 'packages/ws/node_modules/dep')), path.join(t, 'node_modules/dep'));
  assert.equal(fs.existsSync(path.join(t, 'node_modules/ext')), false);
  assert.deepEqual(res.skippedLinks.map((s) => s.path).sort(),
    ['node_modules/dangling-out', 'node_modules/ext', 'node_modules/py', 'node_modules/py2', 'node_modules/py3']);

  const copy = mk('copy');
  write(path.join(copy, 'packages/ws/index.js'), 'copy ws');
  sm.pointAt({ dataDir: p.data, realRoot: p.root, copyDir: copy, platform: 'linux' });
  assert.equal(read(path.join(t, 'node_modules/ws/index.js')), 'copy ws');
  write(path.join(t, 'node_modules/ws/index.js'), 'written');
  assert.deepEqual(snap(p.root), before);

  const copy2 = mk('copy');
  write(path.join(copy2, 'packages/ws/index.js'), 'second');
  sm.pointAt({ dataDir: p.data, realRoot: p.root, copyDir: copy2, platform: 'linux' });
  assert.equal(read(path.join(t, 'node_modules/ws/index.js')), 'second');
  assert.equal(read(path.join(copy, 'packages/ws/index.js')), 'written');
  assert.throws(() => sm.pointAt({ dataDir: p.data, realRoot: p.root, copyDir: p.root }));

  // a script re-points a link at the real project: it is put back
  fs.unlinkSync(path.join(t, 'node_modules/ws'));
  link(path.join(p.root, 'packages/ws'), path.join(t, 'node_modules/ws'));
  await run(p, { rels });
  assert.equal(at('ws'), path.join(cur, 'packages/ws'));
});

test('win32: links are matched without regard to letter case', async () => {
  const p = project();
  const upper = path.join(p.root.toUpperCase(), 'packages/ws');
  write(path.join(p.root, 'packages/ws/index.js'), 'ws');
  link(upper, path.join(p.root, 'node_modules/ws'));
  const res = await run(p, { platform: 'win32', spawnRobocopy: fakeRobocopy([]) });
  assert.deepEqual(res.failed, []);
  const got = fs.readlinkSync(path.join(res.ok[0].dir, 'ws'));
  assert.ok(got.startsWith(path.join(sm.mirrorRoot(p.data, p.root), 'cur') + path.sep), got);
});

function fakeRobocopy(calls, code = 1) {
  return async (args, opts) => {
    calls.push({ args, opts });
    const [src, dst] = args;
    fs.cpSync(src, dst, {
      recursive: true,
      preserveTimestamps: true,
      force: true,
      filter: (s) => !fs.lstatSync(s).isSymbolicLink(),
    });
    return { code };
  };
}

test('win32: robocopy only into deps, only the first time, without /MIR and /PURGE', async () => {
  const p = project();
  const calls = [];
  const spawnRobocopy = fakeRobocopy(calls);
  const first = await countCopies(() => run(p, { platform: 'win32', spawnRobocopy }));
  assert.deepEqual(first.res.failed, []);
  assert.equal(calls.length, 1);
  assert.equal(first.seen.length, 0, 'what robocopy brought is not copied twice');
  const { args, opts } = calls[0];
  assert.equal(args[0], path.join(p.root, 'node_modules'));
  assert.equal(args[1], path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules'));
  assert.deepEqual(args.slice(2),
    ['/E', '/XJ', '/COPY:DAT', '/DCOPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP']);
  assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 600000);
  write(path.join(p.root, 'node_modules/c.js'), 'c');
  await run(p, { platform: 'win32', spawnRobocopy });
  assert.equal(calls.length, 1);
  assert.equal(read(path.join(args[1], 'c.js')), 'c');
});

test('win32: robocopy code 8 is a failure; venv never goes through robocopy', async () => {
  const p = project();
  write(path.join(p.root, '.venv/pyvenv.cfg'), 'x = 1\n');
  const calls = [];
  const res = await run(p, {
    platform: 'win32', rels: ['node_modules', '.venv'], spawnRobocopy: fakeRobocopy(calls, 8),
  });
  assert.deepEqual(res.failed.map((f) => [f.rel, f.reason]), [['node_modules', 'failed']]);
  assert.deepEqual(res.ok.map((o) => o.rel), ['.venv']);
  assert.equal(calls.length, 1);
});

test('win32: an unfinished folder is cleared of links before robocopy runs again', async () => {
  const p = project();
  const victim = mk('victim');
  write(path.join(victim, 'keep.txt'), 'keep');
  await run(p, { platform: 'win32', spawnRobocopy: fakeRobocopy([], 8) });
  const d = path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules');
  fs.rmSync(path.join(d, 'a'), { recursive: true, force: true });
  link(victim, path.join(d, 'a'));
  const before = snap(victim);
  const res = await run(p, { platform: 'win32', spawnRobocopy: fakeRobocopy([]) });
  assert.deepEqual(res.failed, []);
  assert.deepEqual(snap(victim), before);
});

test('planted links deps, deps/<key> or t pointing at the owner: unlinked, nothing touched', async () => {
  for (const at of ['deps', 'key', 't', 'rel']) {
    const p = project();
    const victim = mk('victim');
    write(path.join(victim, 'node_modules/mine.txt'), 'mine');
    write(path.join(victim, 'mine.txt'), 'mine');
    const m = sm.mirrorRoot(p.data, p.root);
    const where = { deps: path.join(p.data, 'deps'), key: m, t: path.join(m, 't'), rel: path.join(m, 't/node_modules') }[at];
    link(victim, where);
    const before = snap(victim);
    const calls = [];
    const res = await run(p, { platform: 'win32', spawnRobocopy: fakeRobocopy(calls) });
    assert.deepEqual(res.failed, [], at);
    assert.deepEqual(snap(victim), before, at);
    assert.equal(fs.lstatSync(where).isSymbolicLink(), false, at);
    assert.equal(fs.realpathSync(calls[0].args[1]), calls[0].args[1], at);
  }
});

test('data folder inside the project or the project inside the data folder: failed', async () => {
  const p = project();
  const a = await run({ root: p.root, data: path.join(p.root, 'hubdata') });
  assert.deepEqual(a.failed.map((f) => f.reason), ['failed']);
  assert.equal(fs.existsSync(path.join(p.root, 'hubdata')), false);
  const b = await run({ root: p.root, data: path.dirname(p.root) });
  assert.deepEqual(b.failed.map((f) => f.reason), ['failed']);
});

test('bad rels and a linked or missing source never throw', async () => {
  const p = project();
  const out = mk('outside');
  link(out, path.join(p.root, 'vendor'));
  const res = await run(p, { rels: ['../x', '/etc', 'vendor', 'nope', 'node_modules'] });
  assert.deepEqual(res.failed.map((f) => [f.rel, f.reason]),
    [['../x', 'failed'], ['/etc', 'failed'], ['vendor', 'failed'], ['nope', 'failed']]);
  assert.deepEqual(res.ok.map((o) => o.rel), ['node_modules']);
  const none = await sm.ensureMirror({});
  assert.deepEqual(none.ok, []);
});

test('no space: nothing is copied', async () => {
  const p = project();
  const res = await run(p, { statfs: async () => ({ bavail: 10, bsize: 4096 }) });
  assert.deepEqual(res.failed.map((f) => f.reason), ['space']);
  assert.deepEqual(res.ok, []);
  assert.equal(res.announce, false);
  assert.equal(fs.existsSync(path.join(sm.mirrorRoot(p.data, p.root), 't/node_modules/a/index.js')), false);
});

test('time is out: not ok, continued next time', async () => {
  const p = project();
  const res = await run(p, { maxMs: 0 });
  assert.deepEqual(res.failed.map((f) => f.reason), ['time']);
  assert.deepEqual(res.ok, []);
  const rc = await run(p, { platform: 'win32', spawnRobocopy: async () => ({ code: null, timedOut: true }) });
  assert.deepEqual(rc.failed.map((f) => f.reason), ['time']);
  const orig = fs.promises.copyFile;
  const now = Date.now;
  // the clock jumps past the limit right after the first copied file
  fs.promises.copyFile = async (a, b, c) => {
    await orig.call(fs.promises, a, b, c);
    Date.now = () => now() + 3600000;
  };
  let part;
  try {
    part = await run(p);
  } finally {
    Date.now = now;
    fs.promises.copyFile = orig;
  }
  assert.deepEqual(part.failed.map((f) => f.reason), ['time']);
  const rest = await countCopies(() => run(p));
  assert.deepEqual(rest.res.failed, []);
  assert.equal(rest.seen.length, 2);
});

test('announce is true only once, with the size of the mirror', async () => {
  const p = project();
  const a = await run(p);
  assert.equal(a.announce, true);
  assert.equal(a.bytes, 15);
  const b = await run(p);
  assert.equal(b.announce, false);
  assert.equal(b.bytes, 15);
  const meta = JSON.parse(read(path.join(sm.mirrorRoot(p.data, p.root), 'meta.json')));
  assert.deepEqual(meta, { root: p.root, notified: true, bytes: 15 });
});

test('venv: paths are rewritten, launchers with embedded paths are left out, no recopy', async () => {
  const p = project();
  const v = path.join(p.root, '.venv');
  write(path.join(v, 'pyvenv.cfg'), `command = python -m venv ${v}\n`);
  write(path.join(v, 'bin/tool'), `#!${v}/bin/python\nprint(1)\n`);
  fs.chmodSync(path.join(v, 'bin/tool'), 0o755);
  write(path.join(v, 'bin/activate'), `VIRTUAL_ENV="${v}"\nOTHER="${p.root}-old"\n`);
  write(path.join(v, 'lib/site-packages/x.pth'), `${p.root}/src\n`);
  write(path.join(v, 'lib/site-packages/__editable___x_finder.py'), `M = '${p.root}/src'\n`);
  write(path.join(v, 'lib/site-packages/x.dist-info/direct_url.json'), `{"url":"file://${p.root}"}`);
  write(path.join(v, 'Scripts/pip.exe'), Buffer.concat([Buffer.from([0x4d, 0x5a, 0, 0]), Buffer.from(`#!${v}\\python.exe`)]));
  write(path.join(v, 'Scripts/w.exe'), Buffer.concat([Buffer.from([0x4d, 0x5a, 0, 0]), Buffer.from(p.root.replace(/\//g, '\\'), 'utf16le')]));
  write(path.join(v, 'Scripts/clean.exe'), Buffer.from([0x4d, 0x5a, 0, 0, 1]));
  const before = snap(p.root);
  const res = await run(p, { rels: ['.venv'] });
  assert.deepEqual(res.failed, []);
  const d = res.ok[0].dir;
  const cur = path.join(sm.mirrorRoot(p.data, p.root), 'cur');
  assert.equal(read(path.join(d, 'pyvenv.cfg')), `command = python -m venv ${d}\n`);
  assert.equal(read(path.join(d, 'bin/tool')), `#!${d}/bin/python\nprint(1)\n`);
  // NTFS has no execute bit: on win32 the copy only keeps the source's mode, so compare with the source there
  if (process.platform === 'win32') {
    assert.equal(fs.statSync(path.join(d, 'bin/tool')).mode, fs.statSync(path.join(v, 'bin/tool')).mode);
  } else {
    assert.equal(fs.statSync(path.join(d, 'bin/tool')).mode & 0o777, 0o755);
  }
  assert.equal(read(path.join(d, 'bin/activate')), `VIRTUAL_ENV="${d}"\nOTHER="${p.root}-old"\n`);
  assert.equal(read(path.join(d, 'lib/site-packages/x.pth')), `${cur}/src\n`);
  assert.equal(read(path.join(d, 'lib/site-packages/__editable___x_finder.py')), `M = '${cur}/src'\n`);
  assert.equal(read(path.join(d, 'lib/site-packages/x.dist-info/direct_url.json')), `{"url":"file://${cur}"}`);
  assert.deepEqual(res.removedLaunchers.sort(), ['.venv/Scripts/pip.exe', '.venv/Scripts/w.exe']);
  assert.equal(fs.existsSync(path.join(d, 'Scripts/pip.exe')), false);
  assert.equal(fs.existsSync(path.join(d, 'Scripts/clean.exe')), true);
  assert.deepEqual(snap(p.root), before);

  const again = await countCopies(() => run(p, { rels: ['.venv'] }));
  assert.equal(again.seen.length, 0);
  assert.deepEqual(again.res.removedLaunchers.sort(), ['.venv/Scripts/pip.exe', '.venv/Scripts/w.exe']);
  const st = fs.statSync(path.join(d, 'bin/activate'));
  await run(p, { rels: ['.venv'] });
  assert.equal(fs.statSync(path.join(d, 'bin/activate')).ctimeMs, st.ctimeMs);
});

test('cleanupMirrors removes only mirrors of projects that are gone, never follows links', async () => {
  const p = project();
  const q = { root: mk('proj2'), data: p.data };
  write(path.join(q.root, 'node_modules/q.js'), 'q');
  await run(p);
  await run(q);
  const victim = mk('victim');
  write(path.join(victim, 'keep.txt'), 'keep');
  const m = sm.mirrorRoot(p.data, p.root);
  link(victim, path.join(m, 'cur'));
  link(victim, path.join(m, 't/node_modules/evil'));
  write(path.join(p.data, 'deps/nometa/file'), 'x');
  write(path.join(p.data, 'deps/badmeta/meta.json'), '{"root":"/nowhere"}');
  link(victim, path.join(p.data, 'deps/linked'));
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, graceMs: 0 }), { removed: 0 });
  fs.rmSync(p.root, { recursive: true });
  const before = snap(victim);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, graceMs: 0 }), { removed: 1 });
  assert.equal(fs.existsSync(m), false);
  assert.equal(fs.existsSync(sm.mirrorRoot(q.data, q.root)), true);
  assert.equal(fs.existsSync(path.join(p.data, 'deps/nometa/file')), true);
  assert.equal(fs.existsSync(path.join(p.data, 'deps/badmeta/meta.json')), true);
  assert.deepEqual(snap(victim), before);
});

// A project folder taken away (a disk pulled out) and put back under another name for a while.
function away(p) {
  const dir = `${p.root}-away`;
  made.push(dir);
  fs.renameSync(p.root, dir);
  return dir;
}

test('cleanupMirrors: a mirror of a missing project stays for graceMs, then goes; 0 removes at once', async () => {
  const p = project();
  await run(p);
  const m = sm.mirrorRoot(p.data, p.root);
  const t0 = Date.now();
  const gone = away(p);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 }), { removed: 0 });
  assert.equal(fs.existsSync(m), true);
  assert.equal(metaOf(m).missingSince, t0);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 + 13 * DAY }), { removed: 0 });
  assert.equal(fs.existsSync(m), true);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 + 15 * DAY }), { removed: 1 });
  assert.equal(fs.existsSync(m), false);
  fs.renameSync(gone, p.root);
  const q = project();
  await run(q);
  const mq = sm.mirrorRoot(q.data, q.root);
  away(q);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: q.data, graceMs: 0 }), { removed: 1 });
  assert.equal(fs.existsSync(mq), false);
});

test('cleanupMirrors: a project back in place clears missingSince and the count starts again', async () => {
  const p = project();
  await run(p);
  const m = sm.mirrorRoot(p.data, p.root);
  const t0 = Date.now();
  const gone = away(p);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 }), { removed: 0 });
  fs.renameSync(gone, p.root);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 + 20 * DAY }), { removed: 0 });
  assert.equal('missingSince' in metaOf(m), false);
  away(p);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 + 21 * DAY }), { removed: 0 });
  assert.equal(metaOf(m).missingSince, t0 + 21 * DAY);
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 + 34 * DAY }), { removed: 0 });
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, now: t0 + 36 * DAY }), { removed: 1 });
  assert.equal(fs.existsSync(m), false);
});

test('cleanupMirrors keeps a mirror whose lock is held by a live process', async () => {
  const p = project();
  await run(p);
  const m = sm.mirrorRoot(p.data, p.root);
  fs.rmSync(p.root, { recursive: true });
  write(path.join(m, 'lock'), JSON.stringify({ pid: process.pid, token: 'holder', stamp: swarmcopy.selfStamp(), at: Date.now() }));
  assert.deepEqual(sm.cleanupMirrors({ dataDir: p.data, graceMs: 0 }), { removed: 0 });
  assert.equal(fs.existsSync(path.join(m, 'lock')), true);
  assert.equal(fs.existsSync(m), true);
});

// ---- the lock of a mirror: two hub processes on one project ----

function hundredFiles(p) {
  for (let i = 0; i < 100; i++) write(path.join(p.root, `node_modules/bulk/f${i}.js`), `module.exports = ${i};\n`);
}

// A child hub process: waits until go (ms), then mirrors the project and prints the failed list.
function hubChild(p, go) {
  const code = `
    const sm = require(process.env.SM);
    const go = Number(process.env.GO);
    const start = () => sm.ensureMirror({ dataDir: process.env.DATA, realRoot: process.env.ROOT, rels: ['node_modules'], platform: 'linux' })
      .then((r) => process.stdout.write(JSON.stringify({ failed: r.failed })));
    const wait = () => (Date.now() < go ? setTimeout(wait, 2) : start());
    wait();
  `;
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', code], {
      env: { ...process.env, SM: SM_PATH, DATA: p.data, ROOT: p.root, GO: String(go) },
    });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', reject);
    c.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exit ${code}: ${err}`))));
  });
}

// A lock of a live holder: this very process with its real start mark.
const liveLock = (file) => write(file, JSON.stringify({ pid: process.pid, token: 'holder', stamp: swarmcopy.selfStamp(), at: Date.now() }));

test('two hub processes at once on one project: both get the mirror, neither fails', async () => {
  for (let i = 0; i < 3; i++) {
    const p = project();
    hundredFiles(p);
    const go = Date.now() + 1500;
    const [a, b] = await Promise.all([hubChild(p, go), hubChild(p, go)]);
    assert.deepEqual(a.failed, []);
    assert.deepEqual(b.failed, []);
    assert.equal(fs.existsSync(path.join(sm.mirrorRoot(p.data, p.root), 't/node_modules/bulk/f99.js')), true);
    assert.equal(fs.existsSync(path.join(sm.mirrorRoot(p.data, p.root), 'lock')), false);
  }
});

test('lock of a dead pid is taken over at once', async () => {
  const p = project();
  await run(p);
  const m = sm.mirrorRoot(p.data, p.root);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  write(path.join(m, 'lock'), JSON.stringify({ pid: dead, token: 'old', stamp: null, at: Date.now() }));
  const res = await run(p, { lockWaitMs: 300 });
  assert.deepEqual(res.failed, []);
  assert.equal(fs.existsSync(path.join(m, 'lock')), false);
});

test('lock of a live pid with another start mark (pid reused) is taken over', async () => {
  const p = project();
  await run(p);
  const m = sm.mirrorRoot(p.data, p.root);
  write(path.join(m, 'lock'), JSON.stringify({ pid: process.pid, token: 'old', stamp: 'another-process', at: Date.now() }));
  const res = await run(p, { lockWaitMs: 300 });
  assert.deepEqual(res.failed, []);
  assert.equal(fs.existsSync(path.join(m, 'lock')), false);
});

test('lock of a live holder: after lockWaitMs it fails with time, the mirror and the foreign lock stay as they are', async () => {
  const p = project();
  await run(p);
  const m = sm.mirrorRoot(p.data, p.root);
  liveLock(path.join(m, 'lock'));
  write(path.join(p.root, 'node_modules/a/index.js'), 'CHANGED');
  const before = snap(m);
  const res = await run(p, { lockWaitMs: 300 });
  assert.deepEqual(res.ok, []);
  assert.deepEqual(res.failed.map((f) => [f.rel, f.reason]), [['node_modules', 'time']]);
  assert.match(res.failed[0].detail, /another hub is preparing the dependencies/);
  assert.deepEqual(snap(m), before);
});

test('signal: a wait for the lock ends at once when the signal aborts', async () => {
  const p = project();
  await run(p);
  const m = sm.mirrorRoot(p.data, p.root);
  liveLock(path.join(m, 'lock'));
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const t0 = Date.now();
  const res = await run(p, { lockWaitMs: 60000, signal: ac.signal });
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(res.failed.map((f) => [f.rel, f.reason]), [['node_modules', 'time']]);
  assert.equal(fs.existsSync(path.join(m, 'lock')), true);
});

const binary = (text) => Buffer.concat([Buffer.from([0x4d, 0x5a, 0, 0]), Buffer.from(text)]);

test('venv: only launchers in Scripts/ and bin/ are left out; .pyc silently; other binaries copied as is', async () => {
  const p = project();
  const v = path.join(p.root, '.venv');
  const data = binary(`${v}/lib`);
  write(path.join(v, 'Scripts/pip.exe'), data);
  write(path.join(v, 'bin/python-tool'), data);
  const kept = ['Lib/site-packages/m/_c.pyd', 'lib/m/_c.so', 'Scripts/sub/x.dll', 'Lib/site-packages/bin/y.so'];
  for (const f of kept) write(path.join(v, f), data);
  const pyc = 'lib/m/__pycache__/a.cpython-312.pyc';
  write(path.join(v, pyc), data);
  const res = await run(p, { rels: ['.venv'] });
  assert.deepEqual(res.failed, []);
  const d = res.ok[0].dir;
  assert.deepEqual(res.removedLaunchers.sort(), ['.venv/Scripts/pip.exe', '.venv/bin/python-tool']);
  for (const f of kept) assert.deepEqual(fs.readFileSync(path.join(d, f)), data, f);
  assert.equal(fs.existsSync(path.join(d, pyc)), false);
  const again = await countCopies(() => run(p, { rels: ['.venv'] }));
  assert.equal(again.seen.length, 0);
  assert.equal(fs.existsSync(path.join(d, pyc)), false);
  assert.deepEqual(again.res.removedLaunchers.sort(), ['.venv/Scripts/pip.exe', '.venv/bin/python-tool']);
});

test('venv: paths in *.egg-link are rewritten', async () => {
  const p = project();
  const f = 'lib/site-packages/x.egg-link';
  write(path.join(p.root, '.venv', f), `${p.root}/src\n.`);
  const res = await run(p, { rels: ['.venv'] });
  assert.deepEqual(res.failed, []);
  // the root is replaced by the cur folder (path.join: backslashes on win32), the '/src' tail stays as in the file
  assert.equal(read(path.join(res.ok[0].dir, f)), `${path.join(sm.mirrorRoot(p.data, p.root), 'cur')}/src\n.`);
});

const havePython = () => spawnSync('python3', ['-c', 'import venv'], { stdio: 'ignore' }).status === 0;

// a pnpm store (<store>/v3/files/<2 hex>/<hash>) as the project's .modules.yaml names it
function fakeStore(p) {
  const v3 = path.join(mk('store'), 'v3');
  const file = path.join(v3, 'files/ab', 'a'.repeat(30));
  write(file, 'v1');
  write(path.join(p.root, 'node_modules/.modules.yaml'), `storeDir: ${v3}\nvirtualStoreDir: .pnpm\n`);
  return file;
}

test('a file link to the pnpm store is copied: the store file is not changed, a change comes next run', { skip: process.platform === 'win32' }, async () => {
  const p = project();
  const ext = fakeStore(p);
  link(ext, path.join(p.root, 'node_modules/extfile.txt'), 'file');
  const res = await run(p);
  assert.deepEqual(res.failed, []);
  const m = sm.mirrorRoot(p.data, p.root);
  const f = path.join(m, 't/node_modules/extfile.txt');
  const plain = () => {
    const st = fs.lstatSync(f);
    assert.ok(st.isFile(), 'a file, not a link');
    assert.equal(st.nlink, 1);
  };
  plain();
  assert.equal(read(f), 'v1');
  // a script in the copy writes through the mirror: the external file stays as it is
  const copy = mk('copy');
  link(path.join(m, 't/node_modules'), path.join(copy, 'node_modules'));
  const before = fs.statSync(ext);
  write(path.join(copy, 'node_modules/extfile.txt'), 'script');
  assert.equal(read(ext), 'v1');
  assert.equal(fs.statSync(ext).mtimeMs, before.mtimeMs);
  // the owner changes the external file: the next run brings it, and a fresh copy is not copied again
  fs.writeFileSync(ext, 'v2 longer');
  const again = await countCopies(() => run(p));
  assert.deepEqual(again.res.failed, []);
  plain();
  assert.equal(read(f), 'v2 longer');
  const third = await countCopies(() => run(p));
  assert.equal(third.seen.length, 0);
  assert.equal(read(ext), 'v2 longer');
  assert.equal(read(f), 'v2 longer');
});

test('an interpreter that breaks after the move stays a link; the probe is removed', { skip: process.platform === 'win32' }, async () => {
  const p = project();
  // a fake install: <fake>/bin/python3 (breaks away from its place) + <fake>/lib/python3.12/os.py, home = <fake>/bin
  const fake = mk('fakepy');
  write(path.join(fake, 'bin/python3'), '#!/bin/sh\n[ -f "$(dirname "$0")/marker" ] || exit 1\n');
  write(path.join(fake, 'bin/marker'), 'm');
  fs.chmodSync(path.join(fake, 'bin/python3'), 0o755);
  write(path.join(fake, 'lib/python3.12/os.py'), '\n');
  write(path.join(p.root, '.venv/pyvenv.cfg'), `home = ${path.join(fake, 'bin')}\n`);
  link(path.join(fake, 'bin/python3'), path.join(p.root, '.venv/bin/python3'), 'file');
  const res = await run(p, { rels: ['.venv'] });
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.keptLinks, ['.venv/bin/python3']);
  const m = sm.mirrorRoot(p.data, p.root);
  const l = path.join(m, 't/.venv/bin/python3');
  assert.ok(fs.lstatSync(l).isSymbolicLink());
  assert.equal(fs.readlinkSync(l), path.join(fake, 'bin/python3'));
  assert.equal(fs.existsSync(path.join(m, 'probe')), false);
});

test('white list: pnpm store files (files/ and links/) are copied as plain files and updated next run', { skip: process.platform === 'win32' }, async () => {
  const p = project();
  const v3 = path.join(mk('store'), 'v3');
  const f1 = path.join(v3, 'files/ab', 'a'.repeat(30));
  const f2 = path.join(v3, 'links/@s/pkg/1.0.0/abc/node_modules/@s/pkg/index.js');
  write(f1, 'F1');
  write(path.join(v3, 'links/@s/pkg/1.0.0/abc/node_modules/@s/pkg/package.json'), '{"name":"@s/pkg"}');
  write(f2, 'L1');
  write(path.join(p.root, 'node_modules/.modules.yaml'), `{"storeDir": "${v3}", "virtualStoreDir": ".pnpm"}`);
  link(f1, path.join(p.root, 'node_modules/one.js'), 'file');
  link(f2, path.join(p.root, 'node_modules/two.js'), 'file');
  const res = await run(p);
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.skippedLinks, []);
  const t = path.join(sm.mirrorRoot(p.data, p.root), 't/node_modules');
  for (const [n, body] of [['one.js', 'F1'], ['two.js', 'L1']]) {
    const st = fs.lstatSync(path.join(t, n));
    assert.ok(st.isFile() && !st.isSymbolicLink(), n);
    assert.equal(st.nlink, 1, n);
    assert.equal(read(path.join(t, n)), body, n);
  }
  fs.writeFileSync(f1, 'F1 longer');
  const again = await run(p);
  assert.deepEqual(again.failed, []);
  assert.equal(read(path.join(t, 'one.js')), 'F1 longer');
  assert.equal(read(f1), 'F1 longer');
});

test('white list: a python library of the install named by pyvenv.cfg is copied; site-packages is not', { skip: process.platform === 'win32' }, async () => {
  const p = project();
  const fake = mk('fakepy');
  write(path.join(fake, 'bin/python3'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(fake, 'bin/python3'), 0o755);
  write(path.join(fake, 'lib/python3.12/os.py'), '\n');
  write(path.join(fake, 'lib/python3.12/extra.py'), 'EXTRA = 1\n');
  write(path.join(fake, 'lib/python3.12/site-packages/sp.py'), 'SP = 1\n');
  write(path.join(p.root, '.venv/pyvenv.cfg'), `home = ${path.join(fake, 'bin')}\n`);
  link(path.join(fake, 'lib/python3.12/extra.py'), path.join(p.root, '.venv/lib/extra.py'), 'file');
  link(path.join(fake, 'lib/python3.12/site-packages/sp.py'), path.join(p.root, '.venv/lib/sp.py'), 'file');
  const res = await run(p, { rels: ['.venv'] });
  assert.deepEqual(res.failed, []);
  const t = path.join(sm.mirrorRoot(p.data, p.root), 't/.venv');
  const st = fs.lstatSync(path.join(t, 'lib/extra.py'));
  assert.ok(st.isFile() && !st.isSymbolicLink());
  assert.equal(read(path.join(t, 'lib/extra.py')), 'EXTRA = 1\n');
  assert.equal(lexists(path.join(t, 'lib/sp.py')), false);
  assert.deepEqual(res.skippedLinks.map((s) => s.path), ['.venv/lib/sp.py']);
});

test('real venv: the interpreter is copied, the copy runs with its own prefix, nothing kept', { skip: process.platform === 'win32' || !havePython() }, async () => {
  const p = project();
  const v = path.join(p.root, '.venv');
  const made = spawnSync('python3', ['-m', 'venv', '--without-pip', v]);
  assert.equal(made.status, 0, String(made.stderr));
  const sp = spawnSync(path.join(v, 'bin/python3'), ['-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])']);
  const purelib = sp.stdout.toString().trim();
  write(path.join(purelib, 'mymod.py'), 'X = 42\n');
  const res = await run(p, { rels: ['.venv'] });
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.keptLinks, []);
  const m = sm.mirrorRoot(p.data, p.root);
  const t = path.join(m, 't', '.venv');
  const bin = path.join(t, 'bin');
  for (const l of allLinks(bin)) {
    const tgt = path.resolve(path.dirname(l), fs.readlinkSync(l));
    assert.ok(!tgt.startsWith(p.root + path.sep) && tgt !== p.root, `${l} -> ${tgt}`);
  }
  const r = spawnSync(path.join(bin, 'python'), ['-c', 'import mymod, sys; print(mymod.X, sys.prefix)']);
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(r.stdout.toString().trim(), `42 ${t}`);
  assert.deepEqual(res.keptLinks, []);
});

const stopped = [['node_modules', 'time', 'stopped']];
const brief = (res) => res.failed.map((f) => [f.rel, f.reason, f.detail]);

test('signal: an aborted call is failed with time/stopped, nothing unchecked is ok', async () => {
  const p = project();
  write(path.join(p.root, 'vendor/v.php'), 'v');
  const before = await run(p, { signal: AbortSignal.abort() });
  assert.deepEqual(brief(before), stopped);
  assert.deepEqual(before.ok, []);
  assert.equal(fs.existsSync(path.join(p.data, 'deps')), false);

  // abort in the middle of the pass: the first folder is done, the second is not ok
  const ac = new AbortController();
  const orig = fs.promises.copyFile;
  fs.promises.copyFile = async (a, b, c) => {
    await orig.call(fs.promises, a, b, c);
    if (String(a).includes('vendor')) return;
    ac.abort();
  };
  let res;
  try {
    res = await run(p, { rels: ['vendor', 'node_modules'], signal: ac.signal });
  } finally {
    fs.promises.copyFile = orig;
  }
  assert.deepEqual(brief(res).map((f) => f.slice(1)), [['time', 'stopped']]);
  assert.equal(res.ok.length, 1);
  assert.equal(res.announce, false);
});

test('signal: robocopy gets it, and a stopped robocopy is time/stopped', async () => {
  const p = project();
  const ac = new AbortController();
  let got;
  const res = await run(p, {
    platform: 'win32',
    signal: ac.signal,
    spawnRobocopy: async (args, opts) => {
      got = opts.signal;
      ac.abort();
      return { code: null };
    },
  });
  assert.equal(got, ac.signal);
  assert.deepEqual(brief(res), stopped);
  assert.deepEqual(res.ok, []);
});

test('signal: the running robocopy process is killed and waited for', { skip: process.platform === 'win32' }, async () => {
  const p = project();
  const fake = mk('sysroot');
  const pidFile = path.join(fake, 'pid');
  write(path.join(fake, 'System32/Robocopy.exe'), `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 20\n`);
  fs.chmodSync(path.join(fake, 'System32/Robocopy.exe'), 0o755);
  const ac = new AbortController();
  const old = process.env.SystemRoot;
  process.env.SystemRoot = fake;
  const poll = setInterval(() => {
    if (fs.existsSync(pidFile) && read(pidFile).endsWith('\n')) ac.abort();
  }, 20);
  let res;
  try {
    res = await run(p, { platform: 'win32', signal: ac.signal, maxMs: 15000 });
  } finally {
    clearInterval(poll);
    if (old === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = old;
  }
  assert.deepEqual(brief(res), stopped);
  assert.ok(res.ms < 10000, `took ${res.ms} ms`);
  assert.throws(() => process.kill(Number(read(pidFile)), 0), { code: 'ESRCH' });
});

test('a busy manifest or meta is renamed again after pauses', async () => {
  const p = project();
  const orig = fs.promises.rename;
  const tries = new Map();
  fs.promises.rename = async (a, b) => {
    const name = path.basename(b);
    const n = (tries.get(name) || 0) + 1;
    tries.set(name, n);
    if (n <= 2) throw Object.assign(new Error('busy'), { code: n === 1 ? 'EPERM' : 'EBUSY' });
    return orig.call(fs.promises, a, b);
  };
  let res;
  try {
    res = await run(p);
  } finally {
    fs.promises.rename = orig;
  }
  assert.deepEqual(res.failed, []);
  assert.equal(res.ok.length, 1);
  assert.ok(tries.get('meta.json') > 2 && tries.get('manifest.json') >= 1);
});

// ---- an unreadable source file does not fail the folder ----

// Makes the given source paths unreadable: copyFile and open throw for them. Returns the undo.
function busyFile(files, { copy = true, open = true, code = 'EBUSY' } = {}) {
  const list = Array.isArray(files) ? files : [files];
  const origCopy = fs.promises.copyFile;
  const origOpen = fs.promises.open;
  const err = () => Object.assign(new Error('busy'), { code });
  if (copy) {
    fs.promises.copyFile = async (a, b, c) => {
      if (list.includes(a)) throw err();
      return origCopy.call(fs.promises, a, b, c);
    };
  }
  if (open) {
    fs.promises.open = async (a, ...rest) => {
      if (list.includes(a)) throw err();
      return origOpen.call(fs.promises, a, ...rest);
    };
  }
  return () => {
    fs.promises.copyFile = origCopy;
    fs.promises.open = origOpen;
  };
}

test('unreadable source file: the rest is copied, the file is listed, failed stays empty; next run copies it', async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/a/index.js');
  const m = path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules');
  const undo = busyFile(bad);
  let res;
  try {
    res = await run(p);
  } finally {
    undo();
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.unreadable, ['node_modules/a/index.js']);
  assert.equal(res.ok.length, 1);
  assert.equal(fs.existsSync(path.join(m, 'a/index.js')), false);
  assert.equal(read(path.join(m, 'a/package.json')), '{"name":"a"}');
  assert.equal(read(path.join(m, 'b/lib/deep.js')), 'BB');

  const again = await run(p);
  assert.deepEqual(again.failed, []);
  assert.deepEqual(again.unreadable, []);
  assert.equal(read(path.join(m, 'a/index.js')), 'A');
});

test('a fresh copy stays when the source is busy now; not read again', async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/a/index.js');
  const m = path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules');
  assert.deepEqual((await run(p)).failed, []);
  const undo = busyFile(bad);
  let res;
  try {
    res = await run(p);
  } finally {
    undo();
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.unreadable, []);
  assert.equal(read(path.join(m, 'a/index.js')), 'A');
});

test('changed and unreadable: the old copy is removed, the file is listed', async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/a/index.js');
  const m = path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules');
  assert.deepEqual((await run(p)).failed, []);
  write(bad, 'A2');
  const undo = busyFile(bad);
  let res;
  try {
    res = await run(p);
  } finally {
    undo();
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.unreadable, ['node_modules/a/index.js']);
  assert.equal(fs.existsSync(path.join(m, 'a/index.js')), false);
});

test('maxUnreadable 2: three unreadable files = failed', async () => {
  const p = project();
  const files = [
    path.join(p.root, 'node_modules/a/index.js'),
    path.join(p.root, 'node_modules/a/package.json'),
    path.join(p.root, 'node_modules/b/lib/deep.js'),
  ];
  const undo = busyFile(files);
  let res;
  try {
    res = await run(p, { maxUnreadable: 2 });
  } finally {
    undo();
  }
  assert.deepEqual(res.ok, []);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].rel, 'node_modules');
  assert.equal(res.failed[0].reason, 'failed');
  assert.match(res.failed[0].detail, /^3 files cannot be read, first: node_modules\/a\/index\.js: /);
});

test('nested folder that cannot be listed: its path is listed with a slash, the rest is copied', async () => {
  const p = project();
  const dir = path.join(p.root, 'node_modules/b/lib');
  const m = path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules');
  const origRd = fs.promises.readdir;
  fs.promises.readdir = async (d, ...rest) => {
    if (d === dir) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return origRd.call(fs.promises, d, ...rest);
  };
  let res;
  try {
    res = await run(p);
  } finally {
    fs.promises.readdir = origRd;
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.unreadable, ['node_modules/b/lib/']);
  assert.equal(res.ok.length, 1);
  assert.equal(fs.existsSync(path.join(m, 'b/lib/deep.js')), false);
  assert.equal(read(path.join(m, 'a/index.js')), 'A');
});

test('a child that cannot be stat-ed is listed; the rest is copied', async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/b');
  const m = path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules');
  const origLs = fs.promises.lstat;
  fs.promises.lstat = async (a, ...rest) => {
    if (a === bad) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return origLs.call(fs.promises, a, ...rest);
  };
  let res;
  try {
    res = await run(p);
  } finally {
    fs.promises.lstat = origLs;
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.unreadable, ['node_modules/b']);
  assert.equal(fs.existsSync(path.join(m, 'b')), false);
  assert.equal(read(path.join(m, 'a/index.js')), 'A');
});

test('the top folder that cannot be listed is still a failure', async () => {
  const p = project();
  const top = path.join(p.root, 'node_modules');
  const origRd = fs.promises.readdir;
  fs.promises.readdir = async (d, ...rest) => {
    if (d === top) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return origRd.call(fs.promises, d, ...rest);
  };
  let res;
  try {
    res = await run(p);
  } finally {
    fs.promises.readdir = origRd;
  }
  assert.deepEqual(res.ok, []);
  assert.deepEqual(res.unreadable, []);
  assert.deepEqual(res.failed.map((f) => [f.rel, f.reason]), [['node_modules', 'failed']]);
});

test('write error only (open not touched): as before, failed', async () => {
  const p = project();
  const dstFile = path.join(sm.mirrorRoot(p.data, p.root), 't', 'node_modules', 'a', 'index.js');
  const origCopy = fs.promises.copyFile;
  fs.promises.copyFile = async (a, b, c) => {
    if (b === dstFile) throw Object.assign(new Error('boom'), { code: 'EIO' });
    return origCopy.call(fs.promises, a, b, c);
  };
  let res;
  try {
    res = await run(p);
  } finally {
    fs.promises.copyFile = origCopy;
  }
  assert.deepEqual(res.unreadable, []);
  assert.deepEqual(res.ok, []);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].reason, 'failed');
  assert.match(res.failed[0].detail, /^node_modules\/a\/index\.js: boom/);
});

test('venv file that cannot be scanned: listed as unreadable, venv ok', async () => {
  const p = project();
  write(path.join(p.root, '.venv/pyvenv.cfg'), 'x = 1\n');
  write(path.join(p.root, '.venv/lib/a.txt'), 'x');
  const bad = path.join(p.root, '.venv/lib/a.txt');
  const undo = busyFile(bad);
  let res;
  try {
    res = await run(p, { rels: ['.venv'] });
  } finally {
    undo();
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.ok.map((o) => o.rel), ['.venv']);
  assert.deepEqual(res.unreadable, ['.venv/lib/a.txt']);
});

test('win32: robocopy code 8 with one busy file: the folder is ok, the file is unreadable', async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/a/index.js');
  const calls = [];
  const spawnRobocopy = async (args, opts) => {
    calls.push({ args, opts });
    const [src, dst] = args;
    fs.cpSync(src, dst, {
      recursive: true,
      preserveTimestamps: true,
      force: true,
      filter: (s) => !fs.lstatSync(s).isSymbolicLink() && s !== bad,
    });
    return { code: 8 };
  };
  const undo = busyFile(bad);
  let res;
  try {
    res = await run(p, { platform: 'win32', spawnRobocopy });
  } finally {
    undo();
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.unreadable, ['node_modules/a/index.js']);
  assert.equal(res.ok.length, 1);
  assert.equal(calls.length, 1);
});

test('win32: robocopy code 16 is a failure even with a busy file', async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/a/index.js');
  const undo = busyFile(bad);
  let res;
  try {
    res = await run(p, { platform: 'win32', spawnRobocopy: fakeRobocopy([], 16) });
  } finally {
    undo();
  }
  assert.deepEqual(res.unreadable, []);
  assert.deepEqual(res.failed.map((f) => [f.rel, f.reason, f.detail]),
    [['node_modules', 'failed', 'robocopy failed: exit code 16']]);
});

test('a really unreadable file (chmod 000)', { skip: process.platform === 'win32' || process.getuid() === 0 }, async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/a/index.js');
  fs.chmodSync(bad, 0o000);
  try {
    const res = await run(p);
    assert.deepEqual(res.failed, []);
    assert.deepEqual(res.unreadable, ['node_modules/a/index.js']);
  } finally {
    fs.chmodSync(bad, 0o644);
  }
});

test('syncDeps: the unreadable file is in out.failed, the folder stays linked, nothing is missing', async () => {
  const p = project();
  const bad = path.join(p.root, 'node_modules/a/index.js');
  const copy = { root: p.root, dir: mk('copy'), dataDir: p.data, linked: ['node_modules'], missing: [] };
  const undo = busyFile(bad);
  let out;
  try {
    out = await swarmcopy.syncDeps(copy, { platform: 'linux' });
  } finally {
    undo();
  }
  assert.deepEqual(out.failed, [{ path: 'node_modules/a/index.js', reason: 'deps_failed', detail: 'the file cannot be read' }]);
  assert.deepEqual(out.unreadable, ['node_modules/a/index.js']);
  assert.ok(copy.linked.includes('node_modules'));
  assert.deepEqual(copy.missing, []);
});
