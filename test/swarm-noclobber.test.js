'use strict';
// Putting a file back (or carrying a new one) never writes over a file the code did not make itself.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const sc = require('../src/main/swarmcopy');
const sw = require('../src/main/swarmwork');

const made = [];
const mk = (name) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const write = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};
// CI: the disk ignores case (NTFS), so 'Foo.txt' and 'foo.txt' are one file. Checked on the disk, not by platform name.
const CI = (() => {
  const d = mk('ci');
  write(path.join(d, 'A'), 'x\n');
  return fs.existsSync(path.join(d, 'a'));
})();
const text = (p) => fs.readFileSync(p, 'utf8');
const names = (d) => fs.readdirSync(d).sort();
const ASIDE = 'Foo (прежняя версия).txt';
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

// files: the project; change(dir): what the swarm does in the copy
async function setup(files, change) {
  const root = mk('own');
  const data = mk('data');
  for (const [rel, body] of Object.entries(files)) write(path.join(root, rel), body);
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const copy = r.copy;
  change(copy.dir);
  return { root, data, copy };
}
const caseRename = (dir) => {
  fs.unlinkSync(path.join(dir, 'Foo.txt'));
  write(path.join(dir, 'foo.txt'), 'new\n');
};
const caseSetup = () => setup({ 'Foo.txt': 'old\n' }, caseRename);
const ownerTakesOldName = (root, body = 'owner\n') => (rel) => {
  if (rel === 'foo.txt') write(path.join(root, 'Foo.txt'), body);
};

// The owner makes `target` at the very moment the code is about to put a file there (after every check).
function raceAt(target, body) {
  const real = { linkSync: fs.linkSync, renameSync: fs.renameSync, copyFileSync: fs.copyFileSync };
  let fired = false;
  for (const name of Object.keys(real)) {
    fs[name] = (from, to, ...rest) => {
      if (!fired && path.resolve(String(to)) === target) {
        fired = true;
        fs.writeFileSync(target, body);
      }
      return real[name](from, to, ...rest);
    };
  }
  return () => {
    Object.assign(fs, real);
    return fired;
  };
}

test('case rename refused, the owner made the old name again: both texts stay, nothing is doubled', async () => {
  const { root, data, copy } = await caseSetup();
  const res = await sc.applyChanges(copy, { allowDeletes: true, onBeforeWrite: (rel) => {
    ownerTakesOldName(root)(rel);
    if (rel === 'foo.txt') write(path.join(root, 'foo.txt'), 'owner2\n');
  } });
  if (CI) {
    assert.equal(text(path.join(root, 'Foo.txt')), 'owner2\n');
    assert.equal(text(path.join(root, ASIDE)), 'old\n');
    assert.deepEqual(res.saved, [{ path: 'Foo.txt', as: ASIDE }]);
    assert.deepEqual(res.deleted, []);
    assert.deepEqual(res.written, []);
    for (let i = 0; i < 2; i++) await sc.undoLastApply({ root, dataDir: data });
    await sc.recoverApplies({ dataDir: data });
    assert.equal(text(path.join(root, 'Foo.txt')), 'owner2\n');
    assert.equal(text(path.join(root, ASIDE)), 'old\n');
    assert.deepEqual(names(root), [ASIDE, 'Foo.txt'].sort());
    return;
  }
  assert.equal(text(path.join(root, 'Foo.txt')), 'owner\n');
  assert.equal(text(path.join(root, 'foo.txt')), 'owner2\n');
  assert.equal(text(path.join(root, ASIDE)), 'old\n');
  assert.deepEqual(res.saved, [{ path: 'Foo.txt', as: ASIDE }]);
  assert.deepEqual(res.deleted, []);
  assert.deepEqual(res.written, []);
  for (let i = 0; i < 2; i++) await sc.undoLastApply({ root, dataDir: data });
  await sc.recoverApplies({ dataDir: data });
  assert.equal(text(path.join(root, 'Foo.txt')), 'owner\n');
  assert.deepEqual(names(root), [ASIDE, 'Foo.txt', 'foo.txt'].sort());
});

test('the other name is taken: (2) is used; the owner files are not touched', async () => {
  const { root, copy } = await caseSetup();
  write(path.join(root, ASIDE), 'mine\n');
  const res = await sc.applyChanges(copy, { allowDeletes: true, onBeforeWrite: (rel) => {
    ownerTakesOldName(root)(rel);
    if (rel === 'foo.txt') write(path.join(root, 'foo.txt'), 'owner2\n');
  } });
  assert.equal(text(path.join(root, ASIDE)), 'mine\n');
  assert.equal(res.saved[0].as, 'Foo (прежняя версия) (2).txt');
  assert.equal(text(path.join(root, res.saved[0].as)), 'old\n');
});

test('an equal earlier version is already there: no second one', async () => {
  const { root, copy } = await caseSetup();
  write(path.join(root, ASIDE), 'old\n');
  const res = await sc.applyChanges(copy, { allowDeletes: true, onBeforeWrite: (rel) => {
    ownerTakesOldName(root)(rel);
    if (rel === 'foo.txt') write(path.join(root, 'foo.txt'), 'owner2\n');
  } });
  if (CI) {
    assert.equal(text(path.join(root, 'Foo.txt')), 'owner2\n');
    assert.equal(text(path.join(root, ASIDE)), 'old\n');
    assert.deepEqual(res.saved, [{ path: 'Foo.txt', as: ASIDE }]);
    assert.deepEqual(names(root), [ASIDE, 'Foo.txt'].sort());
    return;
  }
  assert.deepEqual(res.saved, [{ path: 'Foo.txt', as: ASIDE }]);
  assert.deepEqual(names(root), [ASIDE, 'Foo.txt', 'foo.txt'].sort());
});

test('the old name holds exactly the earlier text: nothing to do', async () => {
  const { root, copy } = await caseSetup();
  const res = await sc.applyChanges(copy, { allowDeletes: true, onBeforeWrite: (rel) => {
    ownerTakesOldName(root, 'old\n')(rel);
    if (rel === 'foo.txt') write(path.join(root, 'foo.txt'), CI ? 'old\n' : 'owner2\n');
  } });
  if (CI) {
    assert.deepEqual(res.saved, []);
    assert.deepEqual(names(root), ['Foo.txt']);
    assert.equal(text(path.join(root, 'Foo.txt')), 'old\n');
    return;
  }
  assert.deepEqual(res.saved, []);
  assert.deepEqual(names(root), ['Foo.txt', 'foo.txt']);
});

test('new file of a case rename made by the owner: the old file comes back', async () => {
  const { root, copy } = await caseSetup();
  const stop = raceAt(path.join(root, 'foo.txt'), 'owner\n');
  let res;
  try {
    res = await sc.applyChanges(copy, { allowDeletes: true });
  } finally {
    assert.equal(stop(), true);
  }
  if (CI) {
    // the owner created the file after the old one moved aside: it keeps the owner's spelling
    assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
    assert.equal(text(path.join(root, ASIDE)), 'old\n');
    assert.deepEqual(res.saved, [{ path: 'Foo.txt', as: ASIDE }]);
    assert.deepEqual(res.written, []);
    assert.deepEqual(names(root), [ASIDE, 'foo.txt'].sort());
    return;
  }
  assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
  assert.equal(text(path.join(root, 'Foo.txt')), 'old\n');
  assert.deepEqual(res.written, []);
  assert.equal(res.conflicts.some((c) => c.path === 'foo.txt' && c.reason === 'exists'), true);
});

test('a new file made by the owner between the check and the write: conflict, nothing written', async () => {
  const { root, data, copy } = await setup({ 'a.txt': 'a\n' }, (dir) => write(path.join(dir, 'new.txt'), 'swarm\n'));
  const stop = raceAt(path.join(root, 'new.txt'), 'owner\n');
  let res;
  try {
    res = await sc.applyChanges(copy, {});
  } finally {
    assert.equal(stop(), true);
  }
  assert.equal(text(path.join(root, 'new.txt')), 'owner\n');
  assert.deepEqual(res.written, []);
  assert.equal(res.conflicts[0].reason, 'exists');
  await sc.undoLastApply({ root, dataDir: data });
  assert.equal(text(path.join(root, 'new.txt')), 'owner\n');
  assert.deepEqual(names(root), ['a.txt', 'new.txt']);
});

test('roll back of a failed carry: the deleted name was taken at the last moment', async () => {
  const { root, data, copy } = await setup({ 'd/a.txt': 'a\n', 'z.txt': 'z\n' }, (dir) => {
    fs.unlinkSync(path.join(dir, 'd/a.txt'));
    fs.unlinkSync(path.join(dir, 'z.txt'));
  });
  let stop = null;
  let res;
  try {
    res = await sc.applyChanges(copy, { allowDeletes: true, onBeforeWrite: (rel) => {
      if (rel !== 'z.txt') return; // d/a.txt is removed first, then z.txt fails
      stop = raceAt(path.join(root, 'd/a.txt'), 'owner\n');
      throw new Error('boom');
    } });
  } finally {
    if (stop) assert.equal(stop(), true);
  }
  assert.ok(stop, 'the failure came');
  assert.equal(res.ok, false);
  assert.equal(text(path.join(root, 'd/a.txt')), 'owner\n');
  const as = 'd/a (прежняя версия).txt';
  assert.deepEqual(res.saved, [{ path: 'd/a.txt', as }]);
  assert.equal(text(path.join(root, as)), 'a\n');
  assert.deepEqual(res.stuck, []);
  assert.deepEqual(res.restored, []);
  await sc.recoverApplies({ dataDir: data });
  await sc.undoLastApply({ root, dataDir: data });
  assert.equal(text(path.join(root, 'd/a.txt')), 'owner\n');
  assert.deepEqual(names(path.join(root, 'd')), ['a (прежняя версия).txt', 'a.txt']);
});

async function deleted() {
  const s = await setup({ 'a.txt': 'a\n', 'k.txt': 'k\n' }, (dir) => fs.unlinkSync(path.join(dir, 'a.txt')));
  const res = await sc.applyChanges(s.copy, { allowDeletes: true });
  assert.deepEqual(res.deleted, ['a.txt']);
  return { ...s, applyId: res.applyId };
}
const A_ASIDE = 'a (прежняя версия).txt';

test('undo of a deletion: the name was taken after the check', async () => {
  const { root, data } = await deleted();
  const stop = raceAt(path.join(root, 'a.txt'), 'owner\n');
  let u;
  try {
    u = await sc.undoLastApply({ root, dataDir: data });
  } finally {
    assert.equal(stop(), true);
  }
  assert.equal(text(path.join(root, 'a.txt')), 'owner\n');
  assert.equal(text(path.join(root, A_ASIDE)), 'a\n');
  assert.deepEqual(u.saved, [{ path: 'a.txt', as: A_ASIDE }]);
  assert.deepEqual(u.restored, []);
  assert.equal(u.ok, true);
  const again = await sc.undoLastApply({ root, dataDir: data });
  assert.equal(again.reason, 'nothing');
  assert.deepEqual(names(root), [A_ASIDE, 'a.txt', 'k.txt']);
});

// the carry is made to look cut off by a kill
function cutOff(data, root, applyId) {
  const key = crypto.createHash('sha1').update(root).digest('hex').slice(0, 16);
  const file = path.join(data, 'backup', key, applyId, 'journal.json');
  const j = JSON.parse(text(file));
  j.state = 'applying';
  j.pid = deadPid();
  j.stamp = null;
  j.createdAt = 0;
  fs.writeFileSync(file, JSON.stringify(j));
}

test('recovery after a cut: the name was taken after the check; the owner is told both names', async () => {
  const { root, data, applyId } = await deleted();
  cutOff(data, root, applyId);
  const stop = raceAt(path.join(root, 'a.txt'), 'owner\n');
  let lines;
  try {
    lines = await sw.startup(data);
  } finally {
    assert.equal(stop(), true);
  }
  assert.equal(text(path.join(root, 'a.txt')), 'owner\n');
  assert.equal(text(path.join(root, A_ASIDE)), 'a\n');
  assert.ok(lines.some((l) => l.includes('a.txt') && l.includes(A_ASIDE)), lines.join('\n'));
  assert.deepEqual(await sc.recoverApplies({ dataDir: data }), []);
  assert.deepEqual(names(root), [A_ASIDE, 'a.txt', 'k.txt']);
});

test('no hard links (FAT): the file still comes back and still replaces nothing', async () => {
  const real = fs.linkSync;
  fs.linkSync = () => {
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  };
  try {
    const one = await deleted();
    assert.equal((await sc.undoLastApply({ root: one.root, dataDir: one.data })).ok, true);
    assert.equal(text(path.join(one.root, 'a.txt')), 'a\n');
    assert.deepEqual(names(one.root), ['a.txt', 'k.txt']);
    const two = await deleted();
    const stop = raceAt(path.join(two.root, 'a.txt'), 'owner\n');
    try {
      await sc.undoLastApply({ root: two.root, dataDir: two.data });
    } finally {
      assert.equal(stop(), true);
    }
    assert.equal(text(path.join(two.root, 'a.txt')), 'owner\n');
    assert.equal(text(path.join(two.root, A_ASIDE)), 'a\n');
    assert.deepEqual(names(two.root), [A_ASIDE, 'a.txt', 'k.txt']);
  } finally {
    fs.linkSync = real;
  }
});

// A cheap imitation of NTFS under root: a path finds the name that differs from it only in case.
function ignoreCase(root) {
  const names1 = ['lstatSync', 'statSync', 'readFileSync', 'openSync', 'unlinkSync', 'existsSync'];
  const names2 = ['linkSync', 'renameSync', 'copyFileSync'];
  const real = Object.fromEntries([...names1, ...names2].map((n) => [n, fs[n]]));
  const readdir = fs.readdirSync;
  const fix = (p) => {
    const full = path.resolve(String(p));
    if (!full.startsWith(root + path.sep)) return p;
    const dir = path.dirname(full);
    const base = path.basename(full);
    let list;
    try {
      list = readdir(dir);
    } catch {
      return p;
    }
    if (list.includes(base)) return p;
    const hit = list.find((n) => n.toLowerCase() === base.toLowerCase());
    return hit ? path.join(dir, hit) : p;
  };
  for (const n of names1) fs[n] = (p, ...rest) => real[n](typeof p === 'number' ? p : fix(p), ...rest);
  for (const n of names2) fs[n] = (a, b, ...rest) => real[n](fix(a), fix(b), ...rest);
  return () => Object.assign(fs, real);
}

test('names ignore case (imitated): the owner file at the new name survives the carry and the undo', async () => {
  const { root, data, copy } = await caseSetup();
  const stop = ignoreCase(root);
  try {
    const res = await sc.applyChanges(copy, { allowDeletes: true, onBeforeWrite: (rel) => {
      if (rel === 'foo.txt') write(path.join(root, 'foo.txt'), 'owner\n');
    } });
    assert.deepEqual(res.deleted, []);
    assert.deepEqual(res.written, []);
    assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
    assert.deepEqual(res.saved, [{ path: 'Foo.txt', as: ASIDE }]);
    await sc.undoLastApply({ root, dataDir: data });
    assert.equal(text(path.join(root, 'foo.txt')), 'owner\n');
    assert.equal(text(path.join(root, ASIDE)), 'old\n');
  } finally {
    stop();
  }
});
