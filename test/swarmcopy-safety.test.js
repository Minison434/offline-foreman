'use strict';
// Safety tests for src/main/swarmcopy.js: owner's working state in the copy, retries on busy files, journal and lock,
// case-only renames. Real folders and real git, all under fs.mkdtempSync(os.tmpdir()).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const sc = require('../src/main/swarmcopy');
const { dirLink } = require('./links');

const made = [];
function mk(name = 'hsc') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  made.push(d);
  return d;
}
// Is the folder mk() makes case-insensitive (NTFS, or ext4 with casefold)? Checked once, when the file loads.
const CASE_INSENSITIVE_FS = (() => {
  const d = mk('ci');
  fs.writeFileSync(path.join(d, 'A'), '');
  return fs.existsSync(path.join(d, 'a'));
})();
after(() => {
  for (const d of made) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const write = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};
const read = (p) => fs.readFileSync(p);
const git = (cwd, args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

// Hash of every regular file under a folder (no skips), keyed by relative path.
function hashTree(root) {
  const out = {};
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(abs, e.name);
      if (e.isSymbolicLink()) out[r] = `link:${fs.readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p, r);
      else out[r] = sha(fs.readFileSync(p));
    }
  };
  walk(root, '');
  return out;
}

function makeDirtyRepo(root) {
  git(root, ['init', '-q']);
  write(path.join(root, 'a.txt'), 'a1\n');
  write(path.join(root, 'sub/b.txt'), 'b1\n');
  write(path.join(root, 'del.txt'), 'gone\n');
  write(path.join(root, '.gitignore'), 'ignored.log\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'init']);
  // a stash entry, then the working tree is put back
  write(path.join(root, 'sub/b.txt'), 'b stash\n');
  git(root, ['stash', 'push', '-q', '-m', 's1']);
  // a.txt: staged version, then an unstaged edit on top of it
  write(path.join(root, 'a.txt'), 'a2 staged\n');
  git(root, ['add', 'a.txt']);
  write(path.join(root, 'a.txt'), 'a3 unstaged\n');
  write(path.join(root, 'new.txt'), 'untracked\n');
  fs.rmSync(path.join(root, 'del.txt'));
  write(path.join(root, 'ignored.log'), 'log\n');
  write(path.join(root, 'staged.txt'), 'st1\n');
  git(root, ['add', 'staged.txt']);
  write(path.join(root, 'staged.txt'), 'st2\n');
}

// Bytes of every file of the copy must equal the owner's working bytes.
function assertOwnerBytes(root, copy) {
  for (const rel of Object.keys(copy.files)) {
    assert.ok(read(path.join(copy.dir, rel)).equals(read(path.join(root, rel))), `bytes differ: ${rel}`);
  }
}

async function openOk(opts) {
  const r = await sc.openCopy(opts);
  assert.equal(r.ok, true, r.message);
  return r.copy;
}

// ---- A. owner's working state is the copy's base ----

test('A: copy of a dirty repo starts with a clean git status and empty listChanges', async () => {
  const root = mk('own');
  const data = mk('data');
  makeDirtyRepo(root);
  const copy = await openOk({ root, dataDir: data });
  assert.equal(git(copy.dir, ['status', '--porcelain']), '');
  const ch = await sc.listChanges(copy);
  assert.deepEqual(ch.added, []);
  assert.deepEqual(ch.modified, []);
  assert.deepEqual(ch.deleted, []);
  sc.closeCopy(copy);
});

test('A: checkout, reset --hard and stash in the copy keep the owner bytes', async () => {
  const root = mk('own');
  const data = mk('data');
  makeDirtyRepo(root);
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'a.txt'), 'junk\n');
  git(copy.dir, ['checkout', '--', '.']);
  assertOwnerBytes(root, copy);
  write(path.join(copy.dir, 'sub/b.txt'), 'junk2\n');
  git(copy.dir, ['reset', '--hard']);
  assertOwnerBytes(root, copy);
  write(path.join(copy.dir, 'staged.txt'), 'junk3\n');
  git(copy.dir, ['stash', 'push', '-q', '-m', 'x']);
  assertOwnerBytes(root, copy);
  sc.closeCopy(copy);
});

test('A: CRLF files with core.autocrlf keep their bytes in the copy', async () => {
  const root = mk('own');
  const data = mk('data');
  git(root, ['init', '-q']);
  git(root, ['config', 'core.autocrlf', 'true']);
  write(path.join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'init']);
  write(path.join(root, 'crlf.txt'), 'a\r\nb\r\n');
  write(path.join(root, 'lf.txt'), 'a\nb\n');
  write(path.join(root, 'mixed.txt'), 'a\r\nb\nc\r\n');
  const copy = await openOk({ root, dataDir: data });
  assertOwnerBytes(root, copy);
  for (const rel of ['crlf.txt', 'lf.txt', 'mixed.txt']) write(path.join(copy.dir, rel), 'changed\n');
  git(copy.dir, ['checkout', '--', '.']);
  assertOwnerBytes(root, copy);
  for (const rel of ['crlf.txt', 'lf.txt', 'mixed.txt']) write(path.join(copy.dir, rel), 'changed\n');
  git(copy.dir, ['stash', 'push', '-q', '-m', 'y']);
  assertOwnerBytes(root, copy);
  git(copy.dir, ['reset', '--hard']);
  assertOwnerBytes(root, copy);
  sc.closeCopy(copy);
});

test('A: owner .git is unchanged by openCopy and by checkout/stash in the copy', async () => {
  const root = mk('own');
  const data = mk('data');
  makeDirtyRepo(root);
  const before = hashTree(path.join(root, '.git'));
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'a.txt'), 'junk\n');
  git(copy.dir, ['checkout', '--', '.']);
  write(path.join(copy.dir, 'a.txt'), 'junk\n');
  git(copy.dir, ['stash', 'push', '-q', '-m', 'z']);
  git(copy.dir, ['reset', '--hard']);
  assert.deepEqual(hashTree(path.join(root, '.git')), before);
  sc.closeCopy(copy);
});

test('A: tracked .env is not copied', async () => {
  const root = mk('own');
  const data = mk('data');
  git(root, ['init', '-q']);
  write(path.join(root, '.env'), 'TOKEN=1\n');
  write(path.join(root, 'app.js'), 'x\n');
  git(root, ['add', '-f', '-A']);
  git(root, ['commit', '-q', '-m', 'init']);
  const copy = await openOk({ root, dataDir: data });
  assert.equal(copy.files['.env'], undefined);
  assert.equal(fs.existsSync(path.join(copy.dir, '.env')), false);
  assert.equal(copy.files['app.js'] !== undefined, true);
  sc.closeCopy(copy);
});

test('A: copy reports head (owner HEAD) and snapshot (new commit in the copy)', async () => {
  const root = mk('own');
  const data = mk('data');
  makeDirtyRepo(root);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const copy = await openOk({ root, dataDir: data });
  assert.equal(copy.head, head);
  assert.match(copy.snapshot, /^[0-9a-f]{40}$/);
  assert.notEqual(copy.snapshot, head);
  assert.equal(git(copy.dir, ['rev-parse', 'HEAD']).trim(), copy.snapshot);
  sc.closeCopy(copy);
});

test('A: folder without git gives head and snapshot null', async () => {
  const root = mk('own');
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'a\n');
  const copy = await openOk({ root, dataDir: data });
  assert.equal(copy.head, null);
  assert.equal(copy.snapshot, null);
  sc.closeCopy(copy);
});

// ---- B. busy files: pauses and retries ----

// Makes fn(...) throw a busy error for the given absolute path, `times` times (Infinity = always). Returns the restore.
function busyFor(mod, name, target, times, code = 'EPERM') {
  const orig = fs[name];
  let n = 0;
  fs[name] = function patched(...args) {
    const p = args[name === 'renameSync' ? 1 : 0];
    if (typeof p === 'string' && path.resolve(p) === target && n < times) {
      n += 1;
      const e = new Error(`${code}: busy`);
      e.code = code;
      throw e;
    }
    return orig.apply(this, args);
  };
  return () => {
    fs[name] = orig;
  };
}

function tmpLeftovers(root) {
  const out = [];
  const walk = (abs) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (/^\.hsc-tmp-/.test(e.name)) out.push(path.join(abs, e.name));
      if (e.isDirectory()) walk(path.join(abs, e.name));
    }
  };
  walk(root);
  return out;
}

test('B: rename of an owner file that is busy twice, then free, is written', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'old\n');
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'a.txt'), 'new\n');
  const restore = busyFor(fs, 'renameSync', path.join(root, 'a.txt'), 2);
  let res;
  try {
    res = await sc.applyChanges(copy, { lockWaitMs: 2000 });
  } finally {
    restore();
  }
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.written, ['a.txt']);
  assert.equal(res.locked, null);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'new\n');
  sc.closeCopy(copy);
});

test('B: a file busy for good: all three stay as they were, locked names it, no temp files', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'a old\n');
  write(path.join(root, 'b.txt'), 'b old\n');
  write(path.join(root, 'c.txt'), 'c old\n');
  const copy = await openOk({ root, dataDir: data });
  for (const f of ['a.txt', 'b.txt', 'c.txt']) write(path.join(copy.dir, f), `${f} new\n`);
  const restore = busyFor(fs, 'renameSync', path.join(root, 'b.txt'), Infinity);
  let res;
  try {
    res = await sc.applyChanges(copy, { lockWaitMs: 2000 });
  } finally {
    restore();
  }
  assert.equal(res.ok, false);
  assert.equal(res.locked, 'b.txt');
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a old\n');
  assert.equal(read(path.join(root, 'b.txt')).toString(), 'b old\n');
  assert.equal(read(path.join(root, 'c.txt')).toString(), 'c old\n');
  assert.deepEqual(tmpLeftovers(root), []);
  sc.closeCopy(copy);
});

test('B: owner file busy on read for good: nothing is written, locked names it, ok stays true', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'a old\n');
  write(path.join(root, 'b.txt'), 'b old\n');
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'a.txt'), 'a new\n');
  write(path.join(copy.dir, 'b.txt'), 'b new\n');
  const orig = fs.readFileSync;
  const target = path.join(root, 'b.txt');
  fs.readFileSync = function patched(p, ...rest) {
    if (typeof p === 'string' && path.resolve(p) === target) {
      const e = new Error('EBUSY: busy');
      e.code = 'EBUSY';
      throw e;
    }
    return orig.call(this, p, ...rest);
  };
  let res;
  try {
    res = await sc.applyChanges(copy, { lockWaitMs: 2000 });
  } finally {
    fs.readFileSync = orig;
  }
  assert.equal(res.ok, true);
  assert.equal(res.locked, 'b.txt');
  assert.deepEqual(res.written, []);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a old\n');
  assert.equal(read(path.join(root, 'b.txt')).toString(), 'b old\n');
  sc.closeCopy(copy);
});

test('B: delete of an owner file busy twice, then free, is deleted', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'del.txt'), 'gone\n');
  const copy = await openOk({ root, dataDir: data });
  fs.rmSync(path.join(copy.dir, 'del.txt'));
  const restore = busyFor(fs, 'unlinkSync', path.join(root, 'del.txt'), 2);
  let res;
  try {
    res = await sc.applyChanges(copy, { allowDeletes: true, lockWaitMs: 2000 });
  } finally {
    restore();
  }
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.deleted, ['del.txt']);
  assert.equal(fs.existsSync(path.join(root, 'del.txt')), false);
  sc.closeCopy(copy);
});

// ---- C. journal, lock, recovery ----

const LIB = path.resolve(__dirname, '../src/main/swarmcopy.js');
const keyOf = (realRoot) => crypto.createHash('sha1').update(realRoot).digest('hex').slice(0, 16);

test('C: selfStamp is a string here and holderAlive knows our own process and a dead pid', () => {
  assert.equal(typeof sc.selfStamp(), 'string');
  assert.equal(sc.holderAlive({ pid: process.pid, stamp: sc.selfStamp(), at: Date.now() }), true);
  assert.equal(sc.holderAlive({ pid: process.pid, stamp: 'другое' }), false);
  assert.equal(sc.holderAlive({ pid: deadPid() }), false);
  // written before the last boot
  assert.equal(sc.holderAlive({ pid: process.pid, at: Date.now() - (os.uptime() * 1000 + 60000) }), false);
});

test('C: lock of a live process with another start mark is stale: the apply goes through', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'old\n');
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'a.txt'), 'new\n');
  const lockDir = path.join(data, 'backup', keyOf(root));
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'lock'), JSON.stringify({ pid: process.ppid, token: 'x', stamp: 'другое', at: Date.now() }));
  const res = await sc.applyChanges(copy, { lockWaitMs: 300 });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.error, null);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'new\n');
  sc.closeCopy(copy);
});

test('C: lock of a live child process with its own start mark is kept: second apply says busy', async () => {
  const { spawn } = require('node:child_process');
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'old\n');
  const ready = path.join(mk('ready'), 'ready');
  const script = path.join(mk('child'), 'holder.js');
  write(script, `
const fs = require('fs');
const sc = require(${JSON.stringify(LIB)});
const keep = setInterval(() => {}, 1000); // the child stays alive while it holds the lock
(async () => {
  const r = await sc.openCopy({ root: ${JSON.stringify(root)}, dataDir: ${JSON.stringify(data)} });
  fs.writeFileSync(r.copy.dir + '/a.txt', 'child\\n');
  await sc.applyChanges(r.copy, {
    onBeforeWrite: () => { fs.writeFileSync(${JSON.stringify(ready)}, '1'); return new Promise(() => {}); },
  });
})();
`);
  const child = spawn(process.execPath, [script], { stdio: 'ignore' });
  try {
    const until = Date.now() + 20000;
    while (!fs.existsSync(ready)) {
      assert.ok(Date.now() < until, 'child did not reach the write');
      await new Promise((r) => setTimeout(r, 50));
    }
    const copy = await openOk({ root, dataDir: data });
    write(path.join(copy.dir, 'a.txt'), 'mine\n');
    const res = await sc.applyChanges(copy, { lockWaitMs: 300 });
    assert.equal(res.error, 'busy');
    assert.equal(read(path.join(root, 'a.txt')).toString(), 'old\n');
    sc.closeCopy(copy);
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await exited;
  }
});

// A journal of an apply that a process (given pid and stamp) left unfinished: a.txt is 'new', backup is 'old'.
function plantJournal(root, data, { pid, stamp, applyId }) {
  const bdir = path.join(data, 'backup', keyOf(root), applyId);
  write(path.join(bdir, 'f', '0'), 'old\n');
  const journal = {
    root, applyId, pid, stamp, createdAt: Date.now(), state: 'applying',
    ops: [{ rel: 'a.txt', before: sha(Buffer.from('old\n')), after: sha(Buffer.from('new\n')), file: 0 }],
    dirs: [],
  };
  write(path.join(bdir, 'journal.json'), JSON.stringify(journal, null, 1));
  return bdir;
}

test('C: journal of a live foreign process with another start mark is recovered, temp leftovers go', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'new\n');
  write(path.join(root, '.hsc-tmp-0a1b2c3d'), 'junk');
  plantJournal(root, data, { pid: process.ppid, stamp: 'другое', applyId: 'ap-1' });
  const out = await sc.recoverApplies({ dataDir: data });
  const r = out.find((x) => x.applyId === 'ap-1');
  assert.ok(r, 'journal was not recovered');
  assert.equal(r.ok, true);
  assert.deepEqual(r.restored, ['a.txt']);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'old\n');
  assert.equal(fs.existsSync(path.join(root, '.hsc-tmp-0a1b2c3d')), false);
});

test('C: empty journal is reported once as broken and renamed', async () => {
  const data = mk('data');
  const root = fs.realpathSync(mk('own'));
  write(path.join(root, 'a.txt'), 'a\n');
  const folder = path.join(data, 'backup', keyOf(root), 'ap-bad');
  write(path.join(folder, 'journal.json'), '');
  const first = await sc.recoverApplies({ dataDir: data });
  const broken = first.filter((x) => x.broken);
  assert.equal(broken.length, 1);
  assert.equal(broken[0].journal, folder);
  assert.equal(broken[0].applyId, 'ap-bad');
  assert.equal(broken[0].ok, false);
  assert.equal(fs.existsSync(path.join(folder, 'journal.broken')), true);
  assert.equal(fs.existsSync(path.join(folder, 'journal.json')), false);
  const second = await sc.recoverApplies({ dataDir: data });
  assert.equal(second.filter((x) => x.broken).length, 0);
});

test('C: undoLastApply by applyId names a broken journal', async () => {
  const data = mk('data');
  const root = fs.realpathSync(mk('own'));
  write(path.join(root, 'a.txt'), 'a\n');
  write(path.join(data, 'backup', keyOf(root), 'ap-x', 'journal.json'), '[1,2');
  const r = await sc.undoLastApply({ root, dataDir: data, applyId: 'ap-x' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'broken');
});

test('C: onApplyStart runs once after the journal, before the first write; a throw does not stop the apply', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'old\n');
  write(path.join(root, 'b.txt'), 'old\n');
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'a.txt'), 'new\n');
  write(path.join(copy.dir, 'b.txt'), 'new\n');
  const seen = [];
  const res = await sc.applyChanges(copy, {
    onApplyStart: (id) => {
      seen.push({ id, a: read(path.join(root, 'a.txt')).toString() });
      throw new Error('hook broke');
    },
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, res.applyId);
  assert.equal(seen[0].a, 'old\n');
  assert.equal(read(path.join(root, 'b.txt')).toString(), 'new\n');
  sc.closeCopy(copy);
});

// ---- review of A: owner's branch name, linked worktree ----

test('A: checkout of the owner branch name in the copy keeps the uncommitted work', async () => {
  const root = mk('own');
  const data = mk('data');
  makeDirtyRepo(root);
  const branch = git(root, ['symbolic-ref', '--short', 'HEAD']).trim();
  const copy = await openOk({ root, dataDir: data });
  git(copy.dir, ['checkout', '-q', branch]);
  assertOwnerBytes(root, copy);
  sc.closeCopy(copy);
});

test('A: info/exclude of a linked worktree project reaches the copy', async () => {
  const main = mk('main');
  const data = mk('data');
  git(main, ['init', '-q']);
  write(path.join(main, 'seed.txt'), 'seed\n');
  git(main, ['add', '-A']);
  git(main, ['commit', '-q', '-m', 'init']);
  const root = path.join(mk('wt'), 'w');
  git(main, ['worktree', 'add', '-q', '-b', 'side', root]);
  write(path.join(main, '.git/info/exclude'), '*.mine\n');
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'x.mine'), '1\n');
  assert.deepEqual((await sc.listChanges(copy)).added, []);
  sc.closeCopy(copy);
});

// ---- review of B: busy file after planning, journal write ----

function busyRead(target, decide) {
  const orig = fs.readFileSync;
  fs.readFileSync = function patched(p, ...rest) {
    if (typeof p === 'string' && path.resolve(p) === target && decide()) {
      const e = new Error('EBUSY: busy');
      e.code = 'EBUSY';
      throw e;
    }
    return orig.call(this, p, ...rest);
  };
  return () => {
    fs.readFileSync = orig;
  };
}

async function twoFiles() {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'a old\n');
  write(path.join(root, 'b.txt'), 'b old\n');
  const copy = await openOk({ root, dataDir: data });
  write(path.join(copy.dir, 'a.txt'), 'a new\n');
  write(path.join(copy.dir, 'b.txt'), 'b new\n');
  return { root, data, copy };
}
const text = (p) => read(p).toString();

test('B: a file that turns busy right before its write: all as before, locked names it', async () => {
  const { root, copy } = await twoFiles();
  let busy = false;
  const restore = busyRead(path.join(root, 'b.txt'), () => busy);
  let res;
  try {
    res = await sc.applyChanges(copy, { onBeforeWrite: (rel) => { if (rel === 'b.txt') busy = true; } });
  } finally {
    restore();
  }
  assert.equal(res.ok, false);
  assert.equal(res.locked, 'b.txt');
  assert.deepEqual(res.written, []);
  assert.equal(text(path.join(root, 'a.txt')), 'a old\n');
  assert.equal(text(path.join(root, 'b.txt')), 'b old\n');
});

test('B: a file that turns busy at backup time: nothing written, locked names it', async () => {
  const { root, copy } = await twoFiles();
  let reads = 0;
  const restore = busyRead(path.join(root, 'b.txt'), () => ++reads > 1);
  let res;
  try {
    res = await sc.applyChanges(copy);
  } finally {
    restore();
  }
  assert.equal(res.ok, false);
  assert.equal(res.locked, 'b.txt');
  assert.equal(text(path.join(root, 'a.txt')), 'a old\n');
});

test('B: rollback reads a briefly busy file again, nothing is stuck', async () => {
  const { root, copy } = await twoFiles();
  let left = 0;
  const r1 = busyRead(path.join(root, 'a.txt'), () => left-- > 0);
  const r2 = busyFor(fs, 'renameSync', path.join(root, 'b.txt'), Infinity);
  let res;
  try {
    res = await sc.applyChanges(copy, { onBeforeWrite: (rel) => { if (rel === 'b.txt') left = 2; } });
  } finally {
    r2();
    r1();
  }
  assert.deepEqual(res.stuck, []);
  assert.equal(text(path.join(root, 'a.txt')), 'a old\n');
});

// Fails the rename over journal.json from the second one on (the first is the 'applying' record).
function failLaterJournal(times) {
  const orig = fs.renameSync;
  let n = 0;
  fs.renameSync = function patched(a, b) {
    if (path.basename(String(b)) === 'journal.json' && ++n > 1 && n <= 1 + times) {
      const e = new Error('EPERM: journal held');
      e.code = 'EPERM';
      throw e;
    }
    return orig.call(this, a, b);
  };
  return () => {
    fs.renameSync = orig;
  };
}

test('B: the final journal write busy twice is retried', async () => {
  const { root, copy } = await twoFiles();
  const restore = failLaterJournal(2);
  let res;
  try {
    res = await sc.applyChanges(copy);
  } finally {
    restore();
  }
  assert.equal(res.ok, true, res.error);
  assert.equal(text(path.join(root, 'b.txt')), 'b new\n');
});

test('B: the final journal write that never succeeds rolls the project back without throwing', async () => {
  const { root, copy } = await twoFiles();
  const restore = failLaterJournal(Infinity);
  let res;
  try {
    res = await sc.applyChanges(copy);
  } finally {
    restore();
  }
  assert.equal(res.ok, false);
  assert.equal(res.locked, null);
  assert.equal(text(path.join(root, 'a.txt')), 'a old\n');
  assert.equal(text(path.join(root, 'b.txt')), 'b old\n');
});

test('B: undo reads a briefly busy file again', async () => {
  const { root, data, copy } = await twoFiles();
  assert.equal((await sc.applyChanges(copy)).ok, true);
  let left = 2;
  const restore = busyRead(path.join(root, 'a.txt'), () => left-- > 0);
  let res;
  try {
    res = await sc.undoLastApply({ root, dataDir: data });
  } finally {
    restore();
  }
  assert.equal(res.ok, true, JSON.stringify(res.conflicts));
  assert.equal(text(path.join(root, 'a.txt')), 'a old\n');
});

test('C: the project folder is synced after a carried write', async () => {
  const { root, copy } = await twoFiles();
  const orig = fs.openSync;
  let opened = 0;
  fs.openSync = function patched(p, ...rest) {
    if (p === root) opened += 1;
    return orig.call(this, p, ...rest);
  };
  try {
    await sc.applyChanges(copy);
  } finally {
    fs.openSync = orig;
  }
  assert.ok(opened > 0);
});

// ---- review of C: process mark, lock takeover, recovery ----

for (const platform of ['win32', 'darwin']) {
  test(`C: the process start mark is read on ${platform}`, () => {
    const script = `
      const cp = require('child_process');
      cp.execFileSync = () => '133000000000000000\\n';
      Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
      const sc = require(${JSON.stringify(LIB)});
      process.stdout.write(String(sc.selfStamp()));
    `;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(r.stdout, '133000000000000000', r.stderr);
  });
}

test('C: the same start mark means alive even when the wall clock jumped', () => {
  const old = Date.now() - (os.uptime() * 1000 + 3600000);
  assert.equal(sc.holderAlive({ pid: process.pid, stamp: sc.selfStamp(), at: old }), true);
});

test('C: a lock replaced by a live one while judged stale is not removed', async () => {
  const { root, data, copy } = await twoFiles();
  const lock = path.join(data, 'backup', keyOf(root), 'lock');
  write(lock, JSON.stringify({ pid: deadPid(), token: 'old' }));
  const live = JSON.stringify({ pid: process.pid, token: 'other', stamp: sc.selfStamp(), at: Date.now() });
  const orig = fs.readFileSync;
  let swapped = false;
  fs.readFileSync = function patched(p, ...rest) {
    const out = orig.call(this, p, ...rest);
    if (p === lock && !swapped) {
      swapped = true;
      fs.writeFileSync(lock, live);
    }
    return out;
  };
  let res;
  try {
    res = await sc.applyChanges(copy, { lockWaitMs: 300 });
  } finally {
    fs.readFileSync = orig;
  }
  assert.equal(res.error, 'busy');
  assert.equal(text(lock), live);
});

test('C: temp cleanup does not follow a folder that became a link outside the project', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  const outside = mk('outside');
  const junk = path.join(outside, '.hsc-tmp-0a1b2c3d');
  write(junk, 'not ours');
  dirLink(outside, path.join(root, 'sub'));
  const bdir = path.join(data, 'backup', keyOf(root), 'ap-l');
  write(path.join(bdir, 'journal.json'), JSON.stringify({
    root, applyId: 'ap-l', pid: deadPid(), createdAt: Date.now(), state: 'applying',
    ops: [{ rel: 'sub/a.txt', before: null, after: 'x', file: null }], dirs: [],
  }));
  await sc.recoverApplies({ dataDir: data });
  assert.equal(fs.existsSync(junk), true);
});

test('C: recovery that cannot take the lock leaves temp files alone', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'a.txt'), 'new\n');
  const junk = path.join(root, '.hsc-tmp-0a1b2c3d');
  write(junk, 'being written');
  plantJournal(root, data, { pid: deadPid(), applyId: 'ap-b' });
  write(path.join(data, 'backup', keyOf(root), 'lock'),
    JSON.stringify({ pid: process.pid, token: 't', stamp: sc.selfStamp(), at: Date.now() }));
  await sc.recoverApplies({ dataDir: data, lockWaitMs: 100 });
  assert.equal(fs.existsSync(junk), true);
});

test('C: a journal that is valid JSON but not a journal is reported as broken', async () => {
  const data = mk('data');
  write(path.join(data, 'backup', 'k', 'ap-e', 'journal.json'), '{}');
  const out = await sc.recoverApplies({ dataDir: data });
  assert.equal(out.filter((x) => x.broken).length, 1);
});

// ---- case-only renames on a case-insensitive file system ----

// Self-contained (also sent to child processes as text): paths under `bases` resolve ignoring case. Returns the restore.
function insensitive(fs, path, bases) {
  const names = ['lstatSync', 'statSync', 'existsSync', 'readFileSync', 'writeFileSync', 'openSync', 'unlinkSync',
    'rmdirSync', 'mkdirSync', 'renameSync', 'chmodSync', 'readdirSync'];
  const orig = {};
  for (const n of names) orig[n] = fs[n];
  const map = (p) => {
    if (typeof p !== 'string') return p;
    const base = bases.find((b) => p.startsWith(b + path.sep));
    if (!base) return p;
    let cur = base;
    for (const seg of p.slice(base.length + 1).split(path.sep)) {
      let list = [];
      try {
        list = orig.readdirSync(cur);
      } catch {
        // missing folder: the rest is kept as written
      }
      const hit = list.includes(seg) ? seg : list.find((x) => x.toLowerCase() === seg.toLowerCase());
      cur = path.join(cur, hit || seg);
    }
    return cur;
  };
  for (const n of names) {
    fs[n] = n === 'renameSync'
      ? (a, b) => orig[n](map(a), map(b))
      : (p, ...rest) => orig[n](map(p), ...rest);
  }
  return () => {
    for (const n of names) fs[n] = orig[n];
  };
}

const listing = (root) => Object.keys(hashTree(root)).sort();

// files: owner's files; renames: [from, to, newText?] done by the swarm in the copy (real, case-sensitive renames).
async function caseSetup(files, renames) {
  const root = fs.realpathSync(mk('own'));
  const data = fs.realpathSync(mk('data'));
  for (const [rel, t] of Object.entries(files)) write(path.join(root, rel), t);
  const copy = await openOk({ root, dataDir: data });
  // Order matters on a case-insensitive FS. First read every source, then unlink every source, then remove the folders
  // that became empty (bottom-up, up to copy.dir, not including it; a non-empty folder is left alone), and only then write
  // every target. Writing before the old folders are gone would put a new 'dir/sub/a.txt' into the old 'Dir/Sub' folder,
  // so the folder case change would be lost and fewer records would be made.
  const bufs = renames.map(([from]) => read(path.join(copy.dir, from)));
  for (const [from] of renames) fs.unlinkSync(path.join(copy.dir, from));
  const dirs = new Set();
  for (const [from] of renames) {
    let d = path.dirname(path.join(copy.dir, from));
    while (d.startsWith(copy.dir + path.sep)) {
      dirs.add(d);
      d = path.dirname(d);
    }
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(d);
    } catch {
      // not empty
    }
  }
  renames.forEach(([, to, t], i) => write(path.join(copy.dir, to), t === undefined ? bufs[i] : t));
  return { root, data, copy };
}

async function underInsensitive(bases, fn) {
  // On a real case-insensitive FS the names already resolve ignoring case: no fake layer, the real FS is the test.
  if (CASE_INSENSITIVE_FS) return await fn();
  const restore = insensitive(fs, path, bases);
  try {
    return await fn();
  } finally {
    restore();
  }
}

for (const [label, newText] of [['same text', undefined], ['changed text', 'new\n']]) {
  test(`D: Foo.txt -> foo.txt (${label}) is carried as a rename and undone`, async () => {
    const { root, data, copy } = await caseSetup({ 'Foo.txt': 'old\n' }, [['Foo.txt', 'foo.txt', newText]]);
    await underInsensitive([root, copy.dir], async () => {
      const ch = await sc.listChanges(copy);
      assert.deepEqual([ch.added, ch.deleted, ch.modified], [['foo.txt'], ['Foo.txt'], []]);
      const res = await sc.applyChanges(copy, { allowDeletes: true });
      assert.deepEqual(res.conflicts.map((c) => c.reason), []);
      assert.deepEqual(listing(root), ['foo.txt']);
      assert.equal(text(path.join(root, 'foo.txt')), newText || 'old\n');
      const j = JSON.parse(text(path.join(data, 'backup', keyOf(root), res.applyId, 'journal.json')));
      const n = j.ops.find((o) => o.rel === 'foo.txt');
      assert.deepEqual([n.before, n.file, n.caseNew], [null, null, true]);
      const u = await sc.undoLastApply({ root, dataDir: data });
      assert.equal(u.ok, true, JSON.stringify(u.conflicts));
      assert.deepEqual(listing(root), ['Foo.txt']);
      assert.equal(text(path.join(root, 'Foo.txt')), 'old\n');
    });
  });
}

test('D: a name whose case differs in the copy counts as deleted', async () => {
  const { copy } = await caseSetup({ 'Dir/a.txt': 'a\n' }, [['Dir/a.txt', 'dir/a.txt']]);
  await underInsensitive([copy.dir], async () => {
    const ch = await sc.listChanges(copy);
    assert.deepEqual([ch.added, ch.deleted, ch.modified], [['dir/a.txt'], ['Dir/a.txt'], []]);
  });
});

const DIR_FILES = { 'Dir/Sub/a.txt': 'a\n', 'Dir/Sub/b.txt': 'b\n', 'keep.txt': 'k\n' };
const DIR_RENAMES = [['Dir/Sub/a.txt', 'dir/sub/a.txt', 'a2\n'], ['Dir/Sub/b.txt', 'dir/sub/b.txt']];

test('D: folder case change is carried and undone', async () => {
  const { root, data, copy } = await caseSetup(DIR_FILES, DIR_RENAMES);
  await underInsensitive([root, copy.dir], async () => {
    const res = await sc.applyChanges(copy, { allowDeletes: true });
    assert.deepEqual(res.conflicts.map((c) => c.reason), []);
    assert.deepEqual(listing(root), ['dir/sub/a.txt', 'dir/sub/b.txt', 'keep.txt']);
    const u = await sc.undoLastApply({ root, dataDir: data });
    assert.equal(u.ok, true, JSON.stringify(u.conflicts));
    assert.deepEqual(listing(root), ['Dir/Sub/a.txt', 'Dir/Sub/b.txt', 'keep.txt']);
    assert.equal(text(path.join(root, 'Dir/Sub/a.txt')), 'a\n');
  });
});

test('D: a folder case change blocked by another file in the old folder loses nothing', async () => {
  const { root, copy } = await caseSetup({ 'Dir/a.txt': 'a\n' }, [['Dir/a.txt', 'dir/a.txt', 'a2\n']]);
  write(path.join(root, 'Dir/owner.txt'), 'mine\n');
  await underInsensitive([root, copy.dir], async () => {
    const res = await sc.applyChanges(copy, { allowDeletes: true });
    assert.deepEqual(res.written, []);
    assert.deepEqual(res.deleted, []);
    assert.deepEqual(res.conflicts.map((c) => c.reason), ['case', 'case']);
    assert.deepEqual(listing(root), ['Dir/a.txt', 'Dir/owner.txt']);
    assert.equal(text(path.join(root, 'Dir/a.txt')), 'a\n');
  });
});

// The hub dies before write number `at` of a case rename; recovery in this process puts the old names back.
for (const at of [0, 1, 2, 3]) {
  test(`D: hub killed before write ${at} of a folder case change: recovery gives the old names`, async () => {
    const { root, data, copy } = await caseSetup(DIR_FILES, DIR_RENAMES);
    const script = `
      const fs = require('fs');
      const path = require('path');
      ${insensitive.toString()}
      const sc = require(${JSON.stringify(LIB)});
      const copy = ${JSON.stringify(copy)};
      ${CASE_INSENSITIVE_FS ? '' : 'insensitive(fs, path, [copy.root, copy.dir]);'}
      sc.applyChanges(copy, { allowDeletes: true, onBeforeWrite: (rel, n) => { if (n === ${at}) process.exit(7); } });
    `;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(r.status, 7, r.stderr);
    await underInsensitive([root], async () => {
      const out = await sc.recoverApplies({ dataDir: data });
      assert.equal(out.length, 1);
      assert.equal(out[0].ok, true, JSON.stringify(out[0].conflicts));
      assert.deepEqual(listing(root), ['Dir/Sub/a.txt', 'Dir/Sub/b.txt', 'keep.txt']);
      assert.equal(text(path.join(root, 'Dir/Sub/a.txt')), 'a\n');
      assert.equal(text(path.join(root, 'Dir/Sub/b.txt')), 'b\n');
    });
  });
}

test('D: a failed write in the middle of a case rename rolls back to the old names', async () => {
  const { root, copy } = await caseSetup(DIR_FILES, DIR_RENAMES);
  await underInsensitive([root, copy.dir], async () => {
    const res = await sc.applyChanges(copy, {
      allowDeletes: true,
      onBeforeWrite: (rel) => { if (rel === 'dir/sub/b.txt') throw new Error('boom'); },
    });
    assert.equal(res.ok, false);
    assert.deepEqual(res.stuck, []);
    assert.deepEqual(listing(root), ['Dir/Sub/a.txt', 'Dir/Sub/b.txt', 'keep.txt']);
  });
});

test('D: the new name already taken by another file: the old file is not deleted', async () => {
  const { root, copy } = await caseSetup({ 'Foo.txt': 'old\n' }, [['Foo.txt', 'foo.txt', 'new\n']]);
  write(path.join(root, 'foo.txt'), 'owner\n');
  const res = await sc.applyChanges(copy, { allowDeletes: true });
  assert.deepEqual(res.deleted, []);
  if (CASE_INSENSITIVE_FS) {
    // 'foo.txt' is the owner's file here (same name ignoring case): nothing is deleted, nothing is written over it.
    assert.deepEqual(res.written, []);
    assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
    assert.equal(listing(root).length, 1);
  } else {
    assert.equal(text(path.join(root, 'Foo.txt')), 'old\n');
    assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
  }
});

test('D: the new name taken between the delete and the write: the old file comes back', async () => {
  const { root, data, copy } = await caseSetup({ 'Foo.txt': 'old\n' }, [['Foo.txt', 'foo.txt', 'new\n']]);
  const res = await sc.applyChanges(copy, {
    allowDeletes: true,
    onBeforeWrite: (rel) => { if (rel === 'foo.txt') write(path.join(root, 'foo.txt'), 'owner\n'); },
  });
  assert.deepEqual(res.deleted, []);
  assert.deepEqual(res.written, []);
  if (CASE_INSENSITIVE_FS) {
    // Same file as 'Foo.txt': the owner's text must survive the apply and the undo (u.ok is not checked here).
    assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
    await sc.undoLastApply({ root, dataDir: data });
    assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
    return;
  }
  assert.equal(text(path.join(root, 'Foo.txt')), 'old\n');
  assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
  const u = await sc.undoLastApply({ root, dataDir: data });
  assert.equal(u.ok, true, JSON.stringify(u.conflicts));
  assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
});

test('D: a case rename and its undo keep the executable bit', async () => {
  const root = fs.realpathSync(mk('own'));
  const data = mk('data');
  write(path.join(root, 'Run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(root, 'Run.sh'), 0o755);
  const copy = await openOk({ root, dataDir: data });
  // Two steps through a temp name: a direct Run.sh -> run.sh is a no-op on a case-insensitive FS.
  fs.renameSync(path.join(copy.dir, 'Run.sh'), path.join(copy.dir, 'tmp-run'));
  fs.renameSync(path.join(copy.dir, 'tmp-run'), path.join(copy.dir, 'run.sh'));
  assert.equal((await sc.applyChanges(copy, { allowDeletes: true })).ok, true);
  assert.deepEqual(listing(root), ['run.sh']);
  assert.equal(text(path.join(root, 'run.sh')), '#!/bin/sh\n');
  // NTFS has no executable bit, so the mode is checked only where it exists.
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'run.sh')).mode & 0o777, 0o755);
  assert.equal((await sc.undoLastApply({ root, dataDir: data })).ok, true);
  assert.deepEqual(listing(root), ['Run.sh']);
  assert.equal(text(path.join(root, 'Run.sh')), '#!/bin/sh\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'Run.sh')).mode & 0o777, 0o755);
});

test('C: a lock that cannot be read is not removed, however old', async () => {
  const { root, data, copy } = await twoFiles();
  const lock = path.join(data, 'backup', keyOf(root), 'lock');
  write(lock, JSON.stringify({ pid: process.pid, token: 'other', stamp: sc.selfStamp(), at: Date.now() }));
  const past = new Date(Date.now() - 3600000);
  fs.utimesSync(lock, past, past);
  const restore = busyRead(lock, () => true);
  let res;
  try {
    res = await sc.applyChanges(copy, { lockWaitMs: 300 });
  } finally {
    restore();
  }
  assert.equal(res.error, 'busy');
  assert.equal(fs.existsSync(lock), true);
});

test('C: a lock without "at" (old format) written before the last boot is stale; a fresh one of a live process is kept', async () => {
  const { root, data, copy } = await twoFiles();
  const lock = path.join(data, 'backup', keyOf(root), 'lock');
  write(lock, JSON.stringify({ pid: process.ppid, token: 'x' }));
  const busy = await sc.applyChanges(copy, { lockWaitMs: 200 });
  assert.equal(busy.error, 'busy');
  assert.equal(fs.existsSync(lock), true, 'the fresh lock stays');
  const before = new Date(Date.now() - os.uptime() * 1000 - 3600000);
  fs.utimesSync(lock, before, before);
  const res = await sc.applyChanges(copy, { lockWaitMs: 200 });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.existsSync(lock), false);
});
