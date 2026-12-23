'use strict';
// Tests for src/main/swarmcopy.js. Real folders and real git, all under fs.mkdtempSync(os.tmpdir()).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const sc = require('../src/main/swarmcopy');

const made = [];
function mk(name = 'hsc') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  made.push(d);
  return d;
}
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
const IS_WIN = process.platform === 'win32';
// A folder link. On Windows 'junction' needs no admin rights, a 'dir' symlink does; on other systems the type is ignored.
const linkDir = (target, link) => fs.symlinkSync(target, link, 'junction');
// Windows paths are compared without case; a path given as a short name (8.3) is compared by its realpath too.
const samePath = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
const isTarget = (target, p) => {
  const a = path.resolve(String(p));
  if (samePath(a, target)) return true;
  try {
    return samePath(fs.realpathSync(a), target);
  } catch {
    return false;
  }
};
// A file symlink on Windows needs admin rights or Developer Mode (EPERM otherwise). Probed once, lazily.
let fileLinkOk;
const canLinkFiles = () => {
  if (!IS_WIN) return true;
  if (fileLinkOk === undefined) {
    const d = mk('hsc-probe');
    write(path.join(d, 't.txt'), 't\n');
    try {
      fs.symlinkSync(path.join(d, 't.txt'), path.join(d, 'l.txt'));
      fileLinkOk = true;
    } catch {
      fileLinkOk = false;
    }
  }
  return fileLinkOk;
};

// Every file and link of the folder (lstat, links not followed), skipping .git/worktrees.
function snapshot(root) {
  const out = {};
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === '.git/worktrees') continue;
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

test('a) dirty git: copy matches the project, status shows changes, owner untouched (clone)', async () => {
  // a foreign worktree of the owner's repo must not be touched by the copy
  const root = mk('hsc-a-root');
  const data = mk('hsc-a-data');
  makeDirtyRepo(root);
  const other = mk('hsc-a-other');
  const otherWt = path.join(other, 'foreign');
  git(root, ['worktree', 'add', '--detach', otherWt, 'HEAD']);
  fs.rmSync(otherWt, { recursive: true, force: true });
  const before = snapshot(root);
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  assert.equal(c.git, 'clone');
  for (const rel of Object.keys(c.files)) assert.equal(sha(read(path.join(c.dir, rel))), c.files[rel], rel);
  assert.equal(read(path.join(c.dir, 'a.txt')).toString(), 'a3 unstaged\n');
  assert.equal(fs.existsSync(path.join(c.dir, 'del.txt')), false);
  assert.equal(fs.existsSync(path.join(c.dir, 'ignored.log')), false);
  assert.ok(c.missing.some((m) => m.path === 'ignored.log' && m.reason === 'ignored'));
  // A: the copy's base is the owner's working state, so its status is clean (was: a.txt, new.txt listed)
  assert.equal(git(c.dir, ['status', '--porcelain']), '');
  const ch = await sc.listChanges(c);
  assert.deepEqual(ch, { added: [], modified: [], deleted: [], skipped: [] });
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true);
  assert.equal(ap.applyId, null);
  assert.deepEqual(snapshot(root), before, 'owner project changed by open/apply/close');
  assert.equal(sc.closeCopy(c).ok, true);
  assert.deepEqual(snapshot(root), before, 'owner project changed after close');
  assert.deepEqual(fs.readdirSync(path.join(root, '.git/worktrees')), ['foreign'], 'copy touched the owner worktree records');

  // clone mode: no worktree record is made in the owner's repo
  const root2 = mk('hsc-a2-root');
  const data2 = mk('hsc-a2-data');
  makeDirtyRepo(root2);
  const before2 = snapshot(root2);
  const r2 = await sc.openCopy({ root: root2, dataDir: data2 });
  assert.equal(r2.ok, true, r2.message);
  const c2 = r2.copy;
  assert.equal(c2.git, 'clone');
  // A: the copy's base is the owner's working state, so its status is clean (was: a.txt listed)
  assert.equal(git(c2.dir, ['status', '--porcelain']), '');
  try {
    git(c2.dir, ['stash', 'drop']);
  } catch {
    // no stash in the clone: fine
  }
  git(c2.dir, ['branch', 'x']);
  assert.equal(sc.closeCopy(c2).ok, true);
  assert.deepEqual(snapshot(root2), before2, 'owner project changed in clone mode');
  assert.equal(fs.existsSync(path.join(root2, '.git/worktrees')), false, 'copy made a worktree record');
});

test('b) submodule files are copied and an edit comes back', async () => {
  const subSrc = mk('hsc-b-sub');
  git(subSrc, ['init', '-q']);
  write(path.join(subSrc, 'file.txt'), 'sub1\n');
  git(subSrc, ['add', '-A']);
  git(subSrc, ['commit', '-q', '-m', 's']);
  const root = mk('hsc-b-root');
  const data = mk('hsc-b-data');
  git(root, ['init', '-q']);
  write(path.join(root, 'top.txt'), 't\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'top']);
  git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'sub']);
  git(root, ['commit', '-q', '-m', 'sub']);
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  // core.autocrlf=true (the Windows default) writes CRLF into a checkout; the content is the same, only the line ends
  assert.equal(read(path.join(c.dir, 'sub/file.txt')).toString().replace(/\r\n/g, '\n'), 'sub1\n');
  write(path.join(c.dir, 'sub/file.txt'), 'sub2\n');
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true, ap.error);
  assert.deepEqual(ap.written, ['sub/file.txt']);
  assert.equal(read(path.join(root, 'sub/file.txt')).toString(), 'sub2\n');
  sc.closeCopy(c);
});

test('c) no git: copied, .git/build/dist skipped, empty folders kept', async () => {
  // a repo without commits: git mode is off, the plain walk is used
  const root = mk('hsc-c-root');
  const data = mk('hsc-c-data');
  git(root, ['init', '-q']);
  write(path.join(root, 'src/a.js'), 'x\n');
  write(path.join(root, 'build/x.js'), 'b\n');
  write(path.join(root, 'dist/y.js'), 'd\n');
  fs.mkdirSync(path.join(root, 'empty'));
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  assert.equal(c.git, null);
  assert.ok('src/a.js' in c.files);
  assert.equal(fs.existsSync(path.join(c.dir, 'build')), false);
  assert.equal(fs.existsSync(path.join(c.dir, 'dist')), false);
  assert.equal(fs.existsSync(path.join(c.dir, '.git')), false);
  assert.equal(fs.statSync(path.join(c.dir, 'empty')).isDirectory(), true);
  sc.closeCopy(c);

  // a plain folder without .git
  const plain = mk('hsc-c2-plain');
  write(path.join(plain, 'p.txt'), 'p\n');
  const r2 = await sc.openCopy({ root: plain, dataDir: mk('hsc-c2-data') });
  assert.equal(r2.ok, true);
  assert.equal(r2.copy.git, null);
  assert.equal(read(path.join(r2.copy.dir, 'p.txt')).toString(), 'p\n');
  sc.closeCopy(r2.copy);
});

test('d) node_modules is linked to the mirror: writes do not reach the project, depsChanged sees the owner changes', async () => {
  const root = mk('hsc-d-root');
  const data = mk('hsc-d-data');
  write(path.join(root, 'index.js'), 'i\n');
  write(path.join(root, 'packages/pkg/index.js'), 'pkg\n');
  write(path.join(root, 'node_modules/lib/a.js'), 'a\n');
  write(path.join(root, 'node_modules/lib2/b.js'), 'b\n');
  linkDir('../packages/pkg', path.join(root, 'node_modules/pkg'));
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  assert.deepEqual(c.linked, ['node_modules']);
  assert.equal(fs.lstatSync(path.join(c.dir, 'node_modules')).isSymbolicLink(), true);
  assert.deepEqual(c.warnings, []);
  assert.deepEqual(sc.depsChanged(c), []);
  write(path.join(c.dir, 'node_modules/newpkg/index.js'), 'new\n');
  assert.equal(fs.existsSync(path.join(root, 'node_modules/newpkg')), false);
  assert.deepEqual(sc.depsChanged(c), []);
  write(path.join(root, 'node_modules/ownpkg/index.js'), 'own\n');
  assert.deepEqual(sc.depsChanged(c), ['node_modules']);
  assert.equal(sc.closeCopy(c).ok, true);
  assert.equal(read(path.join(root, 'node_modules/lib/a.js')).toString(), 'a\n');
  assert.equal(read(path.join(root, 'node_modules/lib2/b.js')).toString(), 'b\n');
  assert.equal(read(path.join(root, 'node_modules/ownpkg/index.js')).toString(), 'own\n');
});

test('d2) removeTree never enters links: external folder and project root stay', () => {
  const box = mk('hsc-d2-box');
  const external = mk('hsc-d2-ext');
  const projectRoot = mk('hsc-d2-proj');
  write(path.join(external, 'keep.txt'), 'ext\n');
  write(path.join(projectRoot, 'keep.txt'), 'proj\n');
  write(path.join(box, 'x/own.txt'), 'own\n');
  linkDir(external, path.join(box, 'x/ext-link'));
  linkDir(projectRoot, path.join(box, 'x/root-link'));
  sc.removeTree(path.join(box, 'x'), box);
  assert.equal(fs.existsSync(path.join(box, 'x')), false);
  assert.equal(read(path.join(external, 'keep.txt')).toString(), 'ext\n');
  assert.equal(read(path.join(projectRoot, 'keep.txt')).toString(), 'proj\n');
  assert.throws(() => sc.removeTree(box, box));
  assert.throws(() => sc.removeTree(external, box));
});

test('d3) cleanupCopies after a crash: linked node_modules survives the removal of a dead copy', async () => {
  const root = mk('hsc-d3-root');
  const data = mk('hsc-d3-data');
  write(path.join(root, 'index.js'), 'i\n');
  write(path.join(root, 'node_modules/lib/a.js'), 'a\n');
  const id = `hsc-${deadPid()}-0badc0de`;
  const slot = path.join(data, 'w', id);
  write(path.join(slot, 't/index.js'), 'i\n');
  linkDir(path.join(root, 'node_modules'), path.join(slot, 't/node_modules'));
  fs.writeFileSync(
    path.join(slot, '.hub-swarmcopy.json'),
    JSON.stringify({ id, pid: deadPid(), root, createdAt: Date.now() - 1e9, linked: ['node_modules'], git: null }),
  );
  const res = sc.cleanupCopies({ dataDir: data, maxAgeMs: 1000 });
  assert.equal(res.removed, 1);
  assert.equal(fs.existsSync(slot), false);
  assert.equal(read(path.join(root, 'node_modules/lib/a.js')).toString(), 'a\n');
  assert.equal(read(path.join(root, 'index.js')).toString(), 'i\n');
});

test('e) secrets are not copied and a secret created by the swarm is not carried back', async () => {
  const root = mk('hsc-e-root');
  const data = mk('hsc-e-data');
  write(path.join(root, '.env'), 'TOKEN=1\n');
  write(path.join(root, 'key.pem'), 'PEM\n');
  write(path.join(root, 'config.json'), '{}\n');
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  assert.equal(fs.existsSync(path.join(c.dir, '.env')), false);
  assert.equal(fs.existsSync(path.join(c.dir, 'key.pem')), false);
  assert.ok(c.missing.some((m) => m.path === '.env' && m.reason === 'secret'));
  assert.ok(c.missing.some((m) => m.path === 'key.pem' && m.reason === 'secret'));
  write(path.join(c.dir, '.env'), 'SWARM=1\n');
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true);
  assert.equal(ap.written.includes('.env'), false);
  assert.equal(fs.existsSync(path.join(root, '.env')), true);
  assert.equal(read(path.join(root, '.env')).toString(), 'TOKEN=1\n');
  sc.closeCopy(c);
});

test('f) apply: modified, new and deleted; deletes pending without allowDeletes; only filter', async () => {
  const root = mk('hsc-f-root');
  const data = mk('hsc-f-data');
  write(path.join(root, 'a.txt'), 'a\n');
  write(path.join(root, 'b.txt'), 'b\n');
  write(path.join(root, 'c.txt'), 'c\n');
  const r = await sc.openCopy({ root, dataDir: data });
  const c = r.copy;
  write(path.join(c.dir, 'a.txt'), 'a new\n');
  write(path.join(c.dir, 'n.txt'), 'n\n');
  fs.rmSync(path.join(c.dir, 'c.txt'));
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true, ap.error);
  assert.deepEqual([...ap.written].sort(), ['a.txt', 'n.txt']);
  assert.deepEqual(ap.pendingDeletes, ['c.txt']);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a new\n');
  assert.equal(read(path.join(root, 'c.txt')).toString(), 'c\n');
  assert.ok(ap.applyId);
  sc.closeCopy(c);

  // allowDeletes and only
  const r2 = await sc.openCopy({ root, dataDir: data });
  const c2 = r2.copy;
  write(path.join(c2.dir, 'b.txt'), 'b two\n');
  write(path.join(c2.dir, 'a.txt'), 'a three\n');
  fs.rmSync(path.join(c2.dir, 'c.txt'));
  const ap2 = await sc.applyChanges(c2, { only: ['b.txt'], allowDeletes: true });
  assert.deepEqual(ap2.written, ['b.txt']);
  assert.deepEqual(ap2.deleted, []);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a new\n');
  const ap3 = await sc.applyChanges(c2, { allowDeletes: true });
  assert.deepEqual(ap3.written, ['a.txt']);
  assert.deepEqual(ap3.deleted, ['c.txt']);
  assert.equal(fs.existsSync(path.join(root, 'c.txt')), false);
  sc.closeCopy(c2);
});

test('g) owner edits: conflicts with both buffers, edit during apply, same new name by owner', async () => {
  const root = mk('hsc-g-root');
  const data = mk('hsc-g-data');
  write(path.join(root, 'a.txt'), 'a\n');
  write(path.join(root, 'b.txt'), 'b\n');
  const r = await sc.openCopy({ root, dataDir: data });
  const c = r.copy;
  write(path.join(c.dir, 'a.txt'), 'swarm a\n');
  write(path.join(root, 'a.txt'), 'owner a\n');
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true);
  assert.equal(ap.conflicts.length, 1);
  assert.equal(ap.conflicts[0].path, 'a.txt');
  assert.equal(ap.conflicts[0].reason, 'changed');
  assert.equal(ap.conflicts[0].owner.toString(), 'owner a\n');
  assert.equal(ap.conflicts[0].swarm.toString(), 'swarm a\n');
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'owner a\n');
  sc.closeCopy(c);

  // owner edits b.txt while the apply runs
  const r2 = await sc.openCopy({ root, dataDir: mk('hsc-g2-data') });
  const c2 = r2.copy;
  write(path.join(c2.dir, 'a.txt'), 'a2\n');
  write(path.join(c2.dir, 'b.txt'), 'b2\n');
  const ap2 = await sc.applyChanges(c2, {
    onBeforeWrite: (rel) => {
      if (rel === 'b.txt') write(path.join(root, 'b.txt'), 'owner b\n');
    },
  });
  assert.deepEqual(ap2.written, ['a.txt']);
  assert.equal(ap2.conflicts.length, 1);
  assert.equal(ap2.conflicts[0].path, 'b.txt');
  assert.equal(read(path.join(root, 'b.txt')).toString(), 'owner b\n');
  sc.closeCopy(c2);

  // owner creates the same new file with other content
  const r3 = await sc.openCopy({ root, dataDir: mk('hsc-g3-data') });
  const c3 = r3.copy;
  write(path.join(c3.dir, 'n.txt'), 'swarm n\n');
  write(path.join(root, 'n.txt'), 'owner n\n');
  const ap3 = await sc.applyChanges(c3);
  assert.equal(ap3.conflicts.length, 1);
  assert.equal(ap3.conflicts[0].reason, 'exists');
  assert.equal(ap3.conflicts[0].owner.toString(), 'owner n\n');
  assert.equal(ap3.conflicts[0].swarm.toString(), 'swarm n\n');
  sc.closeCopy(c3);
});

test('h) failure in the middle of apply: everything goes back to what it was', async () => {
  const root = mk('hsc-h-root');
  const data = mk('hsc-h-data');
  for (const f of ['f1', 'f2', 'f3', 'f4']) write(path.join(root, `${f}.txt`), `old ${f}\n`);
  const r = await sc.openCopy({ root, dataDir: data });
  const c = r.copy;
  for (const f of ['f1', 'f2', 'f3', 'f4']) write(path.join(c.dir, `${f}.txt`), `new ${f}\n`);
  const before = snapshot(root);
  const ap = await sc.applyChanges(c, {
    onBeforeWrite: (rel, n) => {
      if (n === 2) throw new Error('boom');
    },
  });
  assert.equal(ap.ok, false);
  assert.match(ap.error, /boom/);
  assert.equal(ap.restored.length, 2);
  assert.deepEqual(ap.stuck, []);
  assert.deepEqual(snapshot(root), before);
  assert.deepEqual(ap.written, []);
  assert.deepEqual(ap.deleted, []);
  sc.closeCopy(c);
});

test('i) undoLastApply: restores changed and deleted, removes new files and their folders, conflicts on owner edits', async () => {
  const root = mk('hsc-i-root');
  const data = mk('hsc-i-data');
  write(path.join(root, 'a.txt'), 'a\n');
  write(path.join(root, 'b.txt'), 'b\n');
  write(path.join(root, 'c.txt'), 'c\n');
  const original = snapshot(root);
  const r = await sc.openCopy({ root, dataDir: data });
  const c = r.copy;
  write(path.join(c.dir, 'a.txt'), 'a new\n');
  fs.rmSync(path.join(c.dir, 'c.txt'));
  write(path.join(c.dir, 'newdir/x.txt'), 'x\n');
  const ap = await sc.applyChanges(c, { allowDeletes: true });
  assert.equal(ap.ok, true, ap.error);
  assert.ok(ap.applyId);
  const u = await sc.undoLastApply({ root, dataDir: data });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(snapshot(root), original);
  assert.equal(fs.existsSync(path.join(root, 'newdir')), false);
  const again = await sc.undoLastApply({ root, dataDir: data });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'nothing');
  sc.closeCopy(c);

  // owner edits after the apply: only that file is a conflict
  const r2 = await sc.openCopy({ root, dataDir: data });
  const c2 = r2.copy;
  write(path.join(c2.dir, 'a.txt'), 'a again\n');
  write(path.join(c2.dir, 'b.txt'), 'b again\n');
  const ap2 = await sc.applyChanges(c2);
  assert.equal(ap2.ok, true);
  write(path.join(root, 'a.txt'), 'owner after\n');
  const u2 = await sc.undoLastApply({ root, dataDir: data });
  assert.equal(u2.ok, false);
  assert.deepEqual(u2.restored, ['b.txt']);
  assert.equal(u2.conflicts.length, 1);
  assert.equal(u2.conflicts[0].path, 'a.txt');
  assert.equal(u2.conflicts[0].reason, 'changed');
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'owner after\n');
  assert.equal(read(path.join(root, 'b.txt')).toString(), 'b\n');
  sc.closeCopy(c2);
});

test('j) cleanupCopies removes only a dead, old copy with a valid mark', async () => {
  const root = mk('hsc-j-root');
  const data = mk('hsc-j-data');
  write(path.join(root, 'a.txt'), 'a\n');
  const wdir = path.join(data, 'w');
  const eightDays = 8 * 24 * 3600 * 1000;
  const mkCopy = (id, mark, extra = {}) => {
    const slot = path.join(wdir, id);
    write(path.join(slot, 't/a.txt'), 'a\n');
    if (mark) fs.writeFileSync(path.join(slot, '.hub-swarmcopy.json'), JSON.stringify(mark));
    return slot;
  };
  const dead = deadPid();
  const oldDead = mkCopy(`hsc-${dead}-aaaaaaaa`, { id: `hsc-${dead}-aaaaaaaa`, pid: dead, root, createdAt: Date.now() - eightDays, linked: [], git: null });
  const youngDead = mkCopy(`hsc-${dead}-bbbbbbbb`, { id: `hsc-${dead}-bbbbbbbb`, pid: dead, root, createdAt: Date.now(), linked: [], git: null });
  const noMark = mkCopy('hsc-1-cccccccc', null);
  const wrongId = mkCopy('hsc-1-dddddddd', { id: 'hsc-1-eeeeeeee', pid: dead, root, createdAt: Date.now() - eightDays, linked: [], git: null });
  const foreign = path.join(wdir, 'foreign-folder');
  write(path.join(foreign, 't/a.txt'), 'a\n');
  const linkName = path.join(wdir, 'hsc-1-ffffffff');
  linkDir(root, linkName);
  const live = await sc.openCopy({ root, dataDir: data });
  assert.equal(live.ok, true);
  const res = sc.cleanupCopies({ dataDir: data });
  assert.equal(res.removed, 1);
  assert.equal(fs.existsSync(oldDead), false);
  assert.equal(fs.existsSync(youngDead), true);
  assert.equal(fs.existsSync(noMark), true);
  assert.equal(fs.existsSync(wrongId), true);
  assert.equal(fs.existsSync(foreign), true);
  assert.equal(fs.lstatSync(linkName).isSymbolicLink(), true);
  assert.equal(fs.existsSync(live.copy.slot), true, 'live copy removed');
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a\n');
  // a new open is not disturbed by the young dead copy
  const again = await sc.openCopy({ root, dataDir: data });
  assert.equal(again.ok, true);
  sc.closeCopy(again.copy);
  sc.closeCopy(live.copy);
});

test('k) limits: too many files, too big, too slow; nothing left behind; no worktree record', async () => {
  const root = mk('hsc-k-root');
  git(root, ['init', '-q']);
  for (let i = 0; i < 5; i++) write(path.join(root, `f${i}.txt`), `file ${i} body\n`);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'five']);
  const data = mk('hsc-k-data');
  const r1 = await sc.openCopy({ root, dataDir: data, maxFiles: 2 });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'too_many_files');
  assert.match(r1.message, /2/);
  const r2 = await sc.openCopy({ root, dataDir: data, maxBytes: 10 });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'too_big');
  assert.match(r2.message, /10/);
  const r3 = await sc.openCopy({ root, dataDir: data, maxMs: 0 });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'too_slow');
  assert.deepEqual(fs.readdirSync(path.join(data, 'w')), []);
  assert.deepEqual(fs.existsSync(path.join(root, '.git/worktrees')) ? fs.readdirSync(path.join(root, '.git/worktrees')) : [], [], 'worktree record left');
});

test('k2) data folder inside the project or the project inside the data folder is refused', async () => {
  const root = mk('hsc-k2-root');
  write(path.join(root, 'a.txt'), 'a\n');
  const inside = await sc.openCopy({ root, dataDir: path.join(root, 'data') });
  assert.equal(inside.ok, false);
  assert.equal(inside.reason, 'data_inside_project');
  const data = mk('hsc-k2-data');
  const proj = path.join(data, 'proj');
  write(path.join(proj, 'a.txt'), 'a\n');
  const outside = await sc.openCopy({ root: proj, dataDir: data });
  assert.equal(outside.ok, false);
  assert.equal(outside.reason, 'data_inside_project');
  const none = await sc.openCopy({ root: path.join(data, 'missing'), dataDir: mk('hsc-k2-d2') });
  assert.equal(none.reason, 'no_root');
});

test('l) binary, cp1251, CRLF, spaces, Cyrillic and a path longer than 260 characters: byte for byte', async () => {
  const root = mk('hsc-l-root');
  const data = mk('hsc-l-data');
  const bin = crypto.randomBytes(300);
  bin[0] = 0;
  const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]); // "Privet" in cp1251
  const crlf = Buffer.from('line one\r\nline two\r\n');
  let deep = root;
  const segs = [];
  for (let i = 0; i < 6; i++) segs.push('d'.repeat(50));
  deep = path.join(root, ...segs);
  const files = {
    'bin.dat': bin,
    'cp.txt': cp1251,
    'crlf.txt': crlf,
    'пробел и кириллица/файл с пробелом.txt': Buffer.from('текст\n', 'utf8'),
  };
  for (const [rel, buf] of Object.entries(files)) write(path.join(root, rel), buf);
  write(path.join(deep, 'deep.txt'), 'deep\n');
  const longRel = path.relative(root, path.join(deep, 'deep.txt'));
  assert.ok(longRel.length > 260, `path is ${longRel.length} long`);
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  for (const [rel, buf] of Object.entries(files)) assert.ok(read(path.join(c.dir, rel)).equals(buf), rel);
  assert.ok(read(path.join(c.dir, longRel)).equals(Buffer.from('deep\n')));
  // change everything in the copy, carry it back
  const newBin = crypto.randomBytes(200);
  write(path.join(c.dir, 'bin.dat'), newBin);
  write(path.join(c.dir, 'cp.txt'), Buffer.from([0xd0, 0xf0, 0x0d, 0x0a]));
  write(path.join(c.dir, 'crlf.txt'), Buffer.from('x\r\n\r\n'));
  write(path.join(c.dir, 'пробел и кириллица/файл с пробелом.txt'), Buffer.from('новое\n', 'utf8'));
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true, ap.error);
  assert.equal(ap.written.length, 4, JSON.stringify(ap.written));
  assert.ok(read(path.join(root, 'bin.dat')).equals(newBin));
  assert.ok(read(path.join(root, 'cp.txt')).equals(Buffer.from([0xd0, 0xf0, 0x0d, 0x0a])));
  assert.ok(read(path.join(root, 'crlf.txt')).equals(Buffer.from('x\r\n\r\n')));
  assert.ok(read(path.join(root, 'пробел и кириллица/файл с пробелом.txt')).equals(Buffer.from('новое\n', 'utf8')));
  sc.closeCopy(c);
});

test('m) symlinks out of the project: not copied, reported, external untouched', async (t) => {
  const fileLinks = canLinkFiles();
  if (!fileLinks) t.diagnostic('file symlinks need admin rights or Developer Mode: that part is not checked');
  const root = mk('hsc-m-root');
  const data = mk('hsc-m-data');
  const outside = mk('hsc-m-out');
  write(path.join(outside, 'secret-target.txt'), 'outside\n');
  write(path.join(outside, 'dir/inner.txt'), 'inner\n');
  write(path.join(root, 'real.txt'), 'real\n');
  if (fileLinks) fs.symlinkSync(path.join(outside, 'secret-target.txt'), path.join(root, 'ext-file'));
  linkDir(path.join(outside, 'dir'), path.join(root, 'ext-dir'));
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  if (fileLinks) {
    assert.ok(c.missing.some((m) => m.path === 'ext-file' && m.reason === 'link'));
    assert.equal(fs.existsSync(path.join(c.dir, 'ext-file')), false);
  }
  assert.ok(c.missing.some((m) => m.path === 'ext-dir' && m.reason === 'link'));
  assert.equal(fs.existsSync(path.join(c.dir, 'ext-dir')), false);
  if (fileLinks) {
    // a symlink the swarm adds in the copy is refused
    fs.symlinkSync(path.join(outside, 'secret-target.txt'), path.join(c.dir, 'swarm-link'));
  }
  // a file the project had replaced by a symlink: a change to it is a conflict 'link'
  write(path.join(c.dir, 'real.txt'), 'swarm real\n');
  if (fileLinks) {
    fs.unlinkSync(path.join(root, 'real.txt'));
    fs.symlinkSync(path.join(outside, 'secret-target.txt'), path.join(root, 'real.txt'));
  }
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true);
  if (fileLinks) {
    assert.ok(ap.skipped.some((s) => s.path === 'swarm-link' && s.reason === 'link'));
    assert.equal(ap.conflicts.length, 1);
    assert.equal(ap.conflicts[0].reason, 'link');
    assert.equal(read(path.join(outside, 'secret-target.txt')).toString(), 'outside\n');
  }
  assert.equal(read(path.join(outside, 'dir/inner.txt')).toString(), 'inner\n');
  sc.closeCopy(c);
});

test('n) case-only rename: conflict without allowDeletes, moved with allowDeletes, undo brings it back', async () => {
  const root = mk('hsc-n-root');
  const data = mk('hsc-n-data');
  write(path.join(root, 'Readme.txt'), 'readme\n');
  const r = await sc.openCopy({ root, dataDir: data });
  const c = r.copy;
  fs.renameSync(path.join(c.dir, 'Readme.txt'), path.join(c.dir, 'readme.txt'));
  const ap = await sc.applyChanges(c);
  assert.equal(ap.conflicts.length, 2);
  assert.ok(ap.conflicts.every((x) => x.reason === 'case'));
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.toLowerCase() === 'readme.txt'), ['Readme.txt']);
  const ap2 = await sc.applyChanges(c, { allowDeletes: true });
  assert.equal(ap2.ok, true, ap2.error);
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.toLowerCase() === 'readme.txt'), ['readme.txt']);
  assert.equal(read(path.join(root, 'readme.txt')).toString(), 'readme\n');
  const u = await sc.undoLastApply({ root, dataDir: data });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.toLowerCase() === 'readme.txt'), ['Readme.txt']);
  assert.equal(read(path.join(root, 'Readme.txt')).toString(), 'readme\n');
  sc.closeCopy(c);
});

test('o) 3000 small files with git: opens inside the default limits', async (t) => {
  const root = mk('hsc-o-root');
  const data = mk('hsc-o-data');
  git(root, ['init', '-q']);
  for (let d = 0; d < 30; d++) {
    for (let f = 0; f < 100; f++) write(path.join(root, `d${d}`, `f${f}.txt`), `file ${d} ${f}\n`);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'many']);
  // A timer must fire while openCopy runs: the event loop is not blocked for the whole copy.
  let ticks = 0;
  const tick = setInterval(() => { ticks += 1; }, 1);
  let r;
  try {
    r = await sc.openCopy({ root, dataDir: data });
  } finally {
    clearInterval(tick);
  }
  assert.equal(r.ok, true, r.message);
  assert.equal(Object.keys(r.copy.files).length, 3000);
  assert.ok(ticks > 0, `event loop was blocked during openCopy (ticks=${ticks})`);
  assert.ok(r.copy.ms < 20000, `openCopy 3000 files took ${r.copy.ms} ms, limit 20000`);
  t.diagnostic(`3000 files: ${r.copy.ms} ms, timer ticks during openCopy: ${ticks}`);
  sc.closeCopy(r.copy);
});

// ---- unreadable owner files, unlink guards, cleanup, listChanges walk ----

const busyError = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

test('p1a) owner file busy (EBUSY), modified: conflict unreadable, file untouched', async (t) => {
  const root = mk('hsc-p1a-root');
  const data = mk('hsc-p1a-data');
  write(path.join(root, 'm.txt'), 'm1\n');
  const realRead = fs.readFileSync;
  const target = path.join(fs.realpathSync(root), 'm.txt');
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  write(path.join(r.copy.dir, 'm.txt'), 'm2\n');
  t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    if (isTarget(target, p)) throw busyError();
    return realRead.call(fs, p, ...rest);
  });
  const res = await sc.applyChanges(r.copy);
  assert.equal(res.ok, true, res.error);
  assert.ok(res.conflicts.some((c) => c.path === 'm.txt' && c.reason === 'unreadable'), JSON.stringify(res.conflicts));
  assert.deepEqual(res.written, []);
  assert.equal(realRead.call(fs, target).toString(), 'm1\n');
  sc.closeCopy(r.copy);
});

test('p1b) owner file busy (EBUSY), added: conflict unreadable, owner file untouched', async (t) => {
  const root = mk('hsc-p1b-root');
  const data = mk('hsc-p1b-data');
  write(path.join(root, 'keep.txt'), 'k\n');
  const realRead = fs.readFileSync;
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  write(path.join(r.copy.dir, 'new.txt'), 'swarm new\n');
  write(path.join(root, 'new.txt'), 'owner new\n');
  const target = path.join(fs.realpathSync(root), 'new.txt');
  t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    if (isTarget(target, p)) throw busyError();
    return realRead.call(fs, p, ...rest);
  });
  const res = await sc.applyChanges(r.copy);
  assert.ok(res.conflicts.some((c) => c.path === 'new.txt' && c.reason === 'unreadable'), JSON.stringify(res.conflicts));
  assert.deepEqual(res.written, []);
  assert.equal(realRead.call(fs, target).toString(), 'owner new\n');
  sc.closeCopy(r.copy);
});

test('p1c) undo: owner file busy after an apply is a conflict, not deleted or rewritten', async (t) => {
  const root = mk('hsc-p1c-root');
  const data = mk('hsc-p1c-data');
  write(path.join(root, 'a.txt'), 'a1\n');
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  write(path.join(r.copy.dir, 'a.txt'), 'a2\n');
  const applied = await sc.applyChanges(r.copy);
  assert.deepEqual(applied.written, ['a.txt']);
  const realRead = fs.readFileSync;
  const target = path.join(fs.realpathSync(root), 'a.txt');
  t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    if (isTarget(target, p)) throw busyError();
    return realRead.call(fs, p, ...rest);
  });
  const u = await sc.undoLastApply({ root, dataDir: data });
  assert.equal(u.ok, false);
  assert.deepEqual(u.restored, []);
  assert.ok(u.conflicts.some((c) => c.path === 'a.txt'));
  assert.equal(realRead.call(fs, target).toString(), 'a2\n');
  sc.closeCopy(r.copy);
});

test('p3) unlink of copy links: a parent turned into an outside link, or a ".." rel, is not followed', () => {
  const data = mk('hsc-p3-data');
  const outside = mk('hsc-p3-out');
  write(path.join(outside, 'node_modules/keep.txt'), 'k\n');
  const evil = path.join(data, 'evil');
  linkDir(outside, evil);
  const id = `hsc-${deadPid()}-0badc0de`;
  const slot = path.join(data, 'w', id);
  const t = path.join(slot, 't');
  fs.mkdirSync(t, { recursive: true });
  linkDir(outside, path.join(t, 'sub'));
  fs.writeFileSync(
    path.join(slot, '.hub-swarmcopy.json'),
    JSON.stringify({ id, pid: deadPid(), root: outside, createdAt: Date.now() - 1e9, linked: ['sub/node_modules', '../../../evil'], git: null }),
  );
  const res = sc.cleanupCopies({ dataDir: data, maxAgeMs: 1000 });
  assert.equal(res.removed, 1);
  assert.equal(fs.existsSync(slot), false);
  assert.equal(read(path.join(outside, 'node_modules/keep.txt')).toString(), 'k\n');
  assert.equal(fs.lstatSync(evil).isSymbolicLink(), true);
});

test('p5) copy walk: SKIP folders listed only when nothing copied is under them; .hub- root names and __pycache__ silent', async () => {
  const root = mk('hsc-p5-root');
  const data = mk('hsc-p5-data');
  git(root, ['init', '-q']);
  write(path.join(root, 'build/out.txt'), 'o\n');
  write(path.join(root, 'a.txt'), 'a\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'x']);
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  assert.ok(r.copy.files['build/out.txt']);
  write(path.join(r.copy.dir, 'build/new.txt'), 'n\n');
  write(path.join(r.copy.dir, '__pycache__/x.pyc'), 'x');
  write(path.join(r.copy.dir, 'dist/y.js'), 'y');
  write(path.join(r.copy.dir, '.hub-engine.log'), 'log');
  write(path.join(r.copy.dir, '.hub-hidden/z.txt'), 'z');
  write(path.join(r.copy.dir, 'node_modules/new/pkg.js'), 'p');
  write(path.join(r.copy.dir, 'src.txt'), 's');
  const ch = await sc.listChanges(r.copy);
  assert.deepEqual(ch.added, ['build/new.txt', 'src.txt']);
  assert.ok(ch.skipped.some((s) => s.path === 'dist/' && s.reason === 'skip_dir'), JSON.stringify(ch.skipped));
  assert.ok(ch.skipped.some((s) => s.path === 'node_modules/' && s.reason === 'skip_dir'), JSON.stringify(ch.skipped));
  assert.equal(ch.skipped.some((s) => /pycache|hub-/.test(s.path)), false, JSON.stringify(ch.skipped));
  sc.closeCopy(r.copy);
});

// ---- include, applyId, project lock, recovery ----

const keyDirOf = (dataDir, root) =>
  path.join(dataDir, 'backup', crypto.createHash('sha1').update(fs.realpathSync(root)).digest('hex').slice(0, 16));

test('include: an ignored file is copied and leaves missing; a missing file is skipped; a dependency folder path is not copied', async () => {
  const root = mk('hsc-inc-root');
  const data = mk('hsc-inc-data');
  makeDirtyRepo(root);
  write(path.join(root, 'node_modules/pkg/i.js'), 'x\n');
  const r = await sc.openCopy({ root, dataDir: data, include: ['ignored.log', 'nope.txt', 'node_modules/pkg/i.js'] });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  assert.equal(c.files['ignored.log'], sha(read(path.join(root, 'ignored.log'))));
  assert.equal(read(path.join(c.dir, 'ignored.log')).toString(), 'log\n');
  assert.equal(c.missing.some((m) => m.path === 'ignored.log'), false, 'still in missing');
  assert.equal(Object.prototype.hasOwnProperty.call(c.files, 'nope.txt'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(c.files, 'node_modules/pkg/i.js'), false);
  assert.deepEqual(c.linked, ['node_modules']);
  assert.equal(sc.closeCopy(c).ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'node_modules/pkg/i.js'), 'utf8'), 'x\n', 'owner dependency folder touched');
});

test('applyId: undoLastApply with applyId puts back that apply only; an unknown or undone id gives reason nothing', async () => {
  const root = mk('hsc-aid-root');
  const data = mk('hsc-aid-data');
  write(path.join(root, 'a.txt'), 'a0\n');
  write(path.join(root, 'b.txt'), 'b0\n');
  const c = (await sc.openCopy({ root, dataDir: data })).copy;
  write(path.join(c.dir, 'a.txt'), 'a1\n');
  const ap1 = await sc.applyChanges(c);
  assert.equal(ap1.ok, true);
  write(path.join(c.dir, 'b.txt'), 'b1\n');
  const ap2 = await sc.applyChanges(c);
  assert.equal(ap2.ok, true);
  assert.notEqual(ap1.applyId, ap2.applyId);
  const u1 = await sc.undoLastApply({ root, dataDir: data, applyId: ap1.applyId });
  assert.equal(u1.ok, true, JSON.stringify(u1));
  assert.deepEqual(u1.restored, ['a.txt']);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a0\n');
  assert.equal(read(path.join(root, 'b.txt')).toString(), 'b1\n', 'the other apply was touched');
  assert.equal((await sc.undoLastApply({ root, dataDir: data, applyId: ap1.applyId })).reason, 'nothing');
  assert.equal((await sc.undoLastApply({ root, dataDir: data, applyId: 'no-such-id' })).reason, 'nothing');
  assert.equal(sc.closeCopy(c).ok, true);
});

test('lock: a live holder makes applyChanges and undoLastApply busy; nothing is written and the lock stays', async () => {
  const root = mk('hsc-lock-root');
  const data = mk('hsc-lock-data');
  write(path.join(root, 'a.txt'), 'a0\n');
  const c = (await sc.openCopy({ root, dataDir: data })).copy;
  write(path.join(c.dir, 'a.txt'), 'a1\n');
  const ap0 = await sc.applyChanges(c);
  assert.equal(ap0.ok, true);
  write(path.join(c.dir, 'a.txt'), 'a2\n');
  const lockFile = path.join(keyDirOf(data, root), 'lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'other' }));
  const ap = await sc.applyChanges(c, { lockWaitMs: 200 });
  assert.equal(ap.ok, false);
  assert.equal(ap.error, 'busy');
  assert.equal(ap.applyId, null);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a1\n', 'written while busy');
  const u = await sc.undoLastApply({ root, dataDir: data, lockWaitMs: 200 });
  assert.equal(u.reason, 'busy');
  assert.equal(u.ok, false);
  assert.equal(fs.existsSync(lockFile), true, 'a foreign lock was removed');
  fs.rmSync(lockFile);
  assert.equal(sc.closeCopy(c).ok, true);
});

test('lock: a dead holder is removed; the apply goes on and the lock is gone after it', async () => {
  const root = mk('hsc-dlock-root');
  const data = mk('hsc-dlock-data');
  write(path.join(root, 'a.txt'), 'a0\n');
  const c = (await sc.openCopy({ root, dataDir: data })).copy;
  write(path.join(c.dir, 'a.txt'), 'a1\n');
  const lockFile = path.join(keyDirOf(data, root), 'lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid(), token: 'old' }));
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true, ap.error);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'a1\n');
  assert.equal(fs.existsSync(lockFile), false, 'lock left behind');
  assert.equal(sc.closeCopy(c).ok, true);
});

// Makes one apply, then turns its journal into a crash leftover of a dead process.
async function crashedApply(root, data) {
  write(path.join(root, 'a.txt'), 'old\n');
  const c = (await sc.openCopy({ root, dataDir: data })).copy;
  write(path.join(c.dir, 'a.txt'), 'new\n');
  const ap = await sc.applyChanges(c);
  assert.equal(ap.ok, true);
  const jf = path.join(keyDirOf(data, root), ap.applyId, 'journal.json');
  const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
  j.state = 'applying';
  j.pid = deadPid();
  fs.writeFileSync(jf, JSON.stringify(j));
  assert.equal(sc.closeCopy(c).ok, true);
  return ap.applyId;
}

test('recovery: a dead process journal is undone; the owner edit that came after is kept as a conflict', async () => {
  const root = mk('hsc-rec-root');
  const data = mk('hsc-rec-data');
  const id = await crashedApply(root, data);
  write(path.join(root, 'a.txt'), 'owner\n');
  const out = await sc.recoverApplies({ dataDir: data });
  assert.equal(out.length, 1);
  assert.equal(out[0].applyId, id);
  assert.equal(out[0].ok, false);
  assert.ok(out[0].conflicts.some((x) => x.path === 'a.txt'));
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'owner\n', 'owner edit overwritten');
});

test('recovery: without an owner edit the old text comes back; a live process journal is not touched', async () => {
  const root = mk('hsc-rec2-root');
  const data = mk('hsc-rec2-data');
  const id = await crashedApply(root, data);
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'new\n');
  const out = await sc.recoverApplies({ dataDir: data });
  assert.equal(out.length, 1);
  assert.equal(out[0].ok, true, JSON.stringify(out[0]));
  assert.equal(read(path.join(root, 'a.txt')).toString(), 'old\n');
  const jf = path.join(keyDirOf(data, root), id, 'journal.json');
  assert.equal(JSON.parse(fs.readFileSync(jf, 'utf8')).state, 'undone');
  // a journal of this process in state applying is never recovered
  const live = path.join(keyDirOf(data, root), 'live-apply');
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, 'journal.json'), JSON.stringify({ root: fs.realpathSync(root), applyId: 'live-apply', pid: process.pid, state: 'applying', ops: [], dirs: [] }));
  assert.deepEqual(await sc.recoverApplies({ dataDir: data }), []);
});

test('recovery: no backup folder gives an empty list', async () => {
  assert.deepEqual(await sc.recoverApplies({ dataDir: mk('hsc-rec3-data') }), []);
});

for (const [what, method] of [['read', 'readFileSync'], ['lstat', 'lstatSync']]) {
  test(`p1c) a file of the copy stays busy on ${what}: listChanges names it, applyChanges gives a conflict, the owner file is untouched`, async (t) => {
    const root = mk('hsc-p1c-root');
    const data = mk('hsc-p1c-data');
    write(path.join(root, 'm.txt'), 'm1\n');
    const r = await sc.openCopy({ root, dataDir: data });
    assert.equal(r.ok, true, r.message);
    write(path.join(r.copy.dir, 'm.txt'), 'm2\n');
    const target = path.join(r.copy.dir, 'm.txt');
    const real = fs[method];
    t.mock.method(fs, method, (p, ...rest) => {
      if (isTarget(target, p)) throw busyError();
      return real.call(fs, p, ...rest);
    });
    await assert.rejects(sc.listChanges(r.copy), (e) => e.code === 'EBUSY' && e.rel === 'm.txt' && /cannot read m\.txt .*another program holds it/.test(e.message));
    const res = await sc.applyChanges(r.copy);
    assert.equal(res.ok, false);
    assert.match(res.error, /m\.txt/);
    assert.ok(res.conflicts.some((c) => c.path === 'm.txt' && c.reason === 'unreadable'), JSON.stringify(res.conflicts));
    assert.deepEqual(res.written, []);
    assert.equal(fs.readFileSync(path.join(root, 'm.txt'), 'utf8'), 'm1\n');
    t.mock.restoreAll();
    sc.closeCopy(r.copy);
  });
}
