'use strict';
// cleanup of <dataDir>/second-try and <dataDir>/backup, and a recovery whose cost does not grow with
// the number of finished journals. Real folders; the clock is passed in, reads are counted (no timing).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const sc = require('../src/main/swarmcopy');
const sw = require('../src/main/swarmwork');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const DAY = 24 * 3600 * 1000;
const NOW = Date.now();
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const keyOf = (root) => crypto.createHash('sha1').update(fs.realpathSync(root)).digest('hex').slice(0, 16);
const keyDir = (data, root) => path.join(data, 'backup', keyOf(root));
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;
const pendingDir = (data) => path.join(data, 'backup', 'pending');
const marks = (data) => (fs.existsSync(pendingDir(data)) ? fs.readdirSync(pendingDir(data)).filter((n) => n !== '.complete').sort() : []);

function project(t, files = { 'a.txt': 'old\n' }) {
  const base = tmp('hscclean-');
  const root = path.join(base, 'P');
  const data = path.join(base, 'D');
  fs.mkdirSync(root);
  fs.mkdirSync(data);
  for (const [k, v] of Object.entries(files)) put(root, k, v);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, root: fs.realpathSync(root), data };
}

/** A hand-made journal folder: a.txt 'old' -> 'new', ageDays old. */
function journal(p, id, { state = 'done', ageDays = 30, bytes = 0, root = p.root, extra = {} } = {}) {
  const dir = path.join(keyDir(p.data, root), id);
  fs.mkdirSync(path.join(dir, 'f'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'f', '0'), 'old\n');
  if (bytes) fs.writeFileSync(path.join(dir, 'f', 'big'), Buffer.alloc(bytes));
  const j = {
    root, applyId: id, pid: deadPid(), createdAt: NOW - ageDays * DAY, state,
    ops: [{ rel: 'a.txt', before: sha('old\n'), after: sha('new\n'), file: 0, mode: 0o644 }], dirs: [], ...extra,
  };
  fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify(j));
  return dir;
}

function kept(p, { ageDays = 30, bytes = 3, tail = 'abcdef' } = {}) {
  const dir = path.join(p.data, 'second-try', `${(NOW - ageDays * DAY).toString(36)}-${tail}`);
  put(dir, 'src/x.js', 'x'.repeat(bytes));
  return dir;
}

const left = (p, root = p.root) => fs.readdirSync(keyDir(p.data, root)).filter((n) => n !== 'lock').sort();

/** Counts the reads of journal files while fn runs. */
async function journalReads(fn) {
  const real = fs.readFileSync;
  const seen = [];
  fs.readFileSync = function read(file, ...rest) {
    if (String(file).endsWith('journal.json')) seen.push(String(file));
    return real.call(this, file, ...rest);
  };
  try {
    return { out: await fn(), seen };
  } finally {
    fs.readFileSync = real;
  }
}

test('cleanup by age: old finished go, the newest finished of each project stays', async (t) => {
  const p = project(t);
  const other = path.join(p.base, 'Q');
  fs.mkdirSync(other);
  journal(p, '001-old');
  journal(p, '002-old', { state: 'undone' });
  journal(p, '003-old', { state: 'partial' });
  journal(p, '004-newest', { state: 'done' });
  journal(p, '005-undone', { state: 'undone' }); // «undo» does not pick it
  journal(p, '001-q', { root: other });
  journal(p, '000-fresh', { ageDays: 1 });
  const oldKept = kept(p, { tail: '000001' });
  const freshKept = kept(p, { ageDays: 1, tail: '000002' });
  const foreign = path.join(p.data, 'second-try', 'notes');
  put(foreign, 'n.txt', 'mine');
  await sc.cleanupBackups({ dataDir: p.data, now: NOW });
  assert.deepEqual(left(p), ['000-fresh', '004-newest']);
  assert.deepEqual(left(p, other), ['001-q']);
  assert.equal(fs.existsSync(oldKept), false);
  assert.equal(fs.existsSync(freshKept), true);
  assert.equal(fs.existsSync(foreign), true);
});

test('cleanup never removes unfinished, broken or unreadable journals, by age or by size', async (t) => {
  const p = project(t);
  journal(p, '001-applying', { state: 'applying' });
  journal(p, '002-undoing', { state: 'undoing', extra: { undo: { pid: deadPid(), at: NOW - 30 * DAY, from: 'done' } } });
  journal(p, '003-live', { state: 'applying', extra: { pid: process.pid, createdAt: NOW } });
  put(journal(p, '004-broken'), 'journal.json', '{"state":');
  const renamed = journal(p, '005-renamed');
  fs.renameSync(path.join(renamed, 'journal.json'), path.join(renamed, 'journal.broken'));
  fs.unlinkSync(path.join(journal(p, '006-nojournal'), 'journal.json'));
  const dirJournal = journal(p, '007-unreadable');
  fs.unlinkSync(path.join(dirJournal, 'journal.json'));
  fs.mkdirSync(path.join(dirJournal, 'journal.json'));
  const before = left(p);
  await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 0 });
  assert.deepEqual(left(p), before);
});

test('cleanup keeps the finished journals newer than an unfinished one (recovery looks at them)', async (t) => {
  const p = project(t);
  journal(p, '001-older');
  journal(p, '002-applying', { state: 'applying' });
  journal(p, '003-newer');
  journal(p, '004-newest');
  await sc.cleanupBackups({ dataDir: p.data, now: NOW });
  assert.deepEqual(left(p), ['002-applying', '003-newer', '004-newest']);
});

test('cleanup by size: the oldest go first, both folders together', async (t) => {
  const p = project(t);
  journal(p, '001', { ageDays: 9, bytes: 4000 });
  const mid = kept(p, { ageDays: 8, bytes: 4000 });
  journal(p, '002', { ageDays: 7, bytes: 4000 });
  journal(p, '003', { ageDays: 6, bytes: 4000 });
  await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 9500 });
  assert.deepEqual(left(p), ['002', '003']);
  assert.equal(fs.existsSync(mid), false);
  await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 0 });
  assert.deepEqual(left(p), ['003']);
});

test('cleanup does not follow links', async (t) => {
  const p = project(t);
  const out = path.join(p.base, 'outside');
  put(out, 'precious.txt', 'x');
  const a = journal(p, '001');
  journal(p, '002');
  const s = kept(p);
  fs.symlinkSync(out, path.join(a, 'f', 'link'), 'junction');
  fs.symlinkSync(out, path.join(s, 'link'), 'junction');
  const top = path.join(p.data, 'second-try', `${(NOW - 30 * DAY).toString(36)}-0000ff`);
  fs.symlinkSync(out, top, 'junction');
  await sc.cleanupBackups({ dataDir: p.data, now: NOW });
  assert.equal(get(out, 'precious.txt'), 'x');
  assert.deepEqual(left(p), ['002']);
  assert.equal(fs.existsSync(s), false);
});

test('cleanup leaves a project alone while its lock is held', async (t) => {
  const p = project(t);
  journal(p, '001');
  journal(p, '002');
  fs.writeFileSync(path.join(keyDir(p.data, p.root), 'lock'), JSON.stringify({ pid: process.pid, token: 't', stamp: sc.selfStamp(), at: Date.now() }));
  await sc.cleanupBackups({ dataDir: p.data, now: NOW });
  assert.deepEqual(left(p), ['001', '002']);
});

async function carry(p, files) {
  const r = await sc.openCopy({ root: p.root, dataDir: p.data });
  assert.equal(r.ok, true, r.message);
  for (const [k, v] of Object.entries(files)) put(r.copy.dir, k, v);
  const res = await sc.applyChanges(r.copy);
  sc.closeCopy(r.copy);
  assert.equal(res.ok, true, res.error);
  return res.applyId;
}

test('after the cleanup «undo» takes the newest carry back; a removed one answers «nothing»', async (t) => {
  const p = project(t);
  const first = await carry(p, { 'a.txt': 'one\n' });
  const second = await carry(p, { 'a.txt': 'two\n' });
  await sc.cleanupBackups({ dataDir: p.data, now: NOW + 30 * DAY });
  assert.deepEqual(left(p), [second]);
  assert.deepEqual(sc.readApplies({ dataDir: p.data, root: p.root, applyIds: [first] }), []);
  assert.equal((await sc.undoLastApply({ root: p.root, dataDir: p.data, applyId: first })).reason, 'nothing');
  assert.equal((await sc.undoLastApply({ root: p.root, dataDir: p.data })).ok, true);
  assert.equal(get(p.root, 'a.txt'), 'one\n');
});

test('recovery cost: hundreds of finished journals are not read again', async (t) => {
  const p = project(t);
  for (let i = 0; i < 300; i++) journal(p, `${1000 + i}`);
  assert.deepEqual(await sc.recoverApplies({ dataDir: p.data }), []); // the one full walk of an old install
  const { out, seen } = await journalReads(() => sc.recoverApplies({ dataDir: p.data }));
  assert.deepEqual(out, []);
  assert.deepEqual(seen, []);
});

test('old install: unfinished journals are found by the full walk, also a live one that dies later', async (t) => {
  const p = project(t, { 'a.txt': 'new\n' });
  journal(p, '001', { state: 'applying' });
  journal(p, '002', { state: 'applying', extra: { pid: process.pid, createdAt: NOW } });
  const out = await sc.recoverApplies({ dataDir: p.data });
  assert.deepEqual(out.map((r) => [r.applyId, r.ok]), [['001', true]]);
  assert.equal(get(p.root, 'a.txt'), 'old\n');
  assert.deepEqual(marks(p.data), [`${keyOf(p.root)}.002`]);
});

test('a carry before the first full walk does not hide the unfinished journal of another project', async (t) => {
  const p = project(t);
  const q = path.join(p.base, 'Q');
  put(q, 'a.txt', 'new\n');
  journal(p, '001', { state: 'applying', root: fs.realpathSync(q) });
  await carry(p, { 'a.txt': 'one\n' });
  const out = await sc.recoverApplies({ dataDir: p.data });
  assert.deepEqual(out.map((r) => [r.applyId, r.ok]), [['001', true]]);
  assert.equal(get(q, 'a.txt'), 'old\n');
});

// runs one carry or undo in a child process that is killed at the given point
function killed(p, { op, when }) {
  const code = `
    const fs = require('fs'); const path = require('path');
    const sc = require(${JSON.stringify(path.resolve(__dirname, '../src/main/swarmcopy'))});
    const die = () => process.kill(process.pid, 'SIGKILL');
    const [root, data] = ${JSON.stringify([p.root, p.data])};
    const rename = fs.renameSync; const unlink = fs.unlinkSync;
    let journals = 0;
    const arm = () => {
      fs.renameSync = (a, b) => {
        if (String(b).endsWith('journal.json')) {
          journals += 1;
          if (${JSON.stringify(when)} === 'before-first-journal') die();
        }
        return rename(a, b);
      };
      fs.unlinkSync = (f) => {
        if (${JSON.stringify(when)} === 'before-unmark' && path.basename(path.dirname(String(f))) === 'pending') die();
        return unlink(f);
      };
    };
    (async () => {
      if (${JSON.stringify(op)} === 'undo') {
        arm();
        await sc.undoLastApply({ root, dataDir: data, onBeforeWrite: die });
      } else {
        const r = await sc.openCopy({ root, dataDir: data });
        fs.writeFileSync(path.join(r.copy.dir, 'a.txt'), 'new\\n');
        arm();
        await sc.applyChanges(r.copy, ${JSON.stringify(when)} === 'writing' ? { onBeforeWrite: die } : {});
      }
    })();
  `;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  // Windows has no signals: the killed process ends with a non-zero code
  if (process.platform === 'win32') assert.ok(r.signal === null && r.status !== 0, `${r.status} ${r.stderr}`);
  else assert.equal(r.signal, 'SIGKILL', r.stderr);
}

for (const when of ['before-first-journal', 'writing', 'before-unmark']) {
  test(`a carry killed ${when}: nothing unfinished is lost from sight`, async (t) => {
    const p = project(t);
    await sc.recoverApplies({ dataDir: p.data });
    await carry(p, { 'b.txt': 'b\n' });
    await sc.recoverApplies({ dataDir: p.data }); // the walk is done: from here only the marks are read
    killed(p, { op: 'apply', when });
    const out = await sc.recoverApplies({ dataDir: p.data });
    if (when === 'writing') assert.deepEqual(out.map((r) => r.ok), [true]);
    else assert.deepEqual(out, []);
    assert.equal(get(p.root, 'a.txt'), when === 'before-unmark' ? 'new\n' : 'old\n');
    assert.deepEqual(marks(p.data), []);
  });
}

test('an undo killed in the middle turns a finished journal unfinished, and it is found', async (t) => {
  const p = project(t);
  await carry(p, { 'a.txt': 'new\n' });
  await sc.recoverApplies({ dataDir: p.data });
  assert.deepEqual(marks(p.data), []);
  killed(p, { op: 'undo', when: 'never' });
  assert.equal(marks(p.data).length, 1);
  const out = await sc.recoverApplies({ dataDir: p.data });
  assert.deepEqual(out.map((r) => [r.ok, r.finishedUndo]), [[true, true]]);
  assert.equal(get(p.root, 'a.txt'), 'old\n');
  assert.deepEqual(marks(p.data), []);
});

test('a broken marked journal is said once', async (t) => {
  const p = project(t);
  await sc.recoverApplies({ dataDir: p.data });
  const dir = journal(p, '001', { state: 'applying' });
  put(dir, 'journal.json', 'junk');
  const first = await sc.recoverApplies({ dataDir: p.data });
  assert.deepEqual(first.map((r) => [r.broken, r.applyId]), [[true, '001']]);
  assert.deepEqual(await sc.recoverApplies({ dataDir: p.data }), []);
});

test('daily cleanup: once a day, and it never throws', async (t) => {
  const p = project(t);
  journal(p, '001');
  journal(p, '002');
  await sc.cleanupBackupsDaily({ dataDir: p.data, now: NOW });
  assert.deepEqual(left(p), ['002']);
  journal(p, '000');
  await sc.cleanupBackupsDaily({ dataDir: p.data, now: NOW + DAY / 2 });
  assert.deepEqual(left(p), ['000', '002']);
  await sc.cleanupBackupsDaily({ dataDir: p.data, now: NOW + DAY + 1 });
  assert.deepEqual(left(p), ['002']);
  await sc.cleanupBackupsDaily({ dataDir: path.join(p.root, 'a.txt'), now: NOW }); // a file for a folder
});

// ---- the journals the «undo» stack names (<data>/swarm-last) ----

const stackFile = (p, root = p.root) => path.join(p.data, 'swarm-last', `p${keyOf(root)}.json`);

test('cleanup keeps every carry of the «undo» stack, by age and by size; «undo» takes the whole request back', async (t) => {
  const p = project(t, { 'a.txt': 'old\n', 'b.txt': 'old\n' });
  const free = await carry(p, { 'a.txt': 'zero\n' });
  const one = await carry(p, { 'a.txt': 'one\n' });
  const two = await carry(p, { 'b.txt': 'two\n' });
  const three = await carry(p, { 'a.txt': 'three\n' });
  sw.pushGroup({ dataDir: p.data, realRoot: p.root, ids: [one] }); // an earlier request
  sw.upsertGroup({ dataDir: p.data, realRoot: p.root, key: 'k', id: two });
  sw.upsertGroup({ dataDir: p.data, realRoot: p.root, key: 'k', id: three });
  const all = [one, two, three].sort();
  await sc.cleanupBackups({ dataDir: p.data, now: NOW + 30 * DAY });
  assert.deepEqual(left(p), all);
  assert.equal(sc.readApplies({ dataDir: p.data, root: p.root, applyIds: [free] }).length, 0);
  await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 0 });
  assert.deepEqual(left(p), all);
  await sw.undoRequest({ dataDir: p.data, realRoot: p.root, lang: 'English' });
  assert.equal(get(p.root, 'a.txt'), 'one\n');
  assert.equal(get(p.root, 'b.txt'), 'old\n');
  await sw.undoRequest({ dataDir: p.data, realRoot: p.root, lang: 'English' });
  assert.equal(get(p.root, 'a.txt'), 'zero\n');
});

test('cleanup keeps the carry «undo further» postponed (its place in the stack stays)', async (t) => {
  const p = project(t);
  journal(p, '001');
  journal(p, '002');
  journal(p, '003');
  sw.pushGroup({ dataDir: p.data, realRoot: p.root, ids: ['001'] });
  sw.skipGroup(p.data, p.root, sw.readStack(p.data, p.root)[0]);
  assert.equal(sw.readStack(p.data, p.root)[0].skipped, true);
  await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 0 });
  assert.deepEqual(left(p), ['001', '003']);
});

test('cleanup keeps the carries of an old-format stack', async (t) => {
  const p = project(t);
  journal(p, '001');
  journal(p, '002');
  journal(p, '003');
  put(path.dirname(stackFile(p)), path.basename(stackFile(p)), JSON.stringify({ applyIds: ['001'] }));
  await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 0 });
  assert.deepEqual(left(p), ['001', '003']);
});

const BROKEN = {
  'not JSON': (f) => fs.writeFileSync(f, '{"groups":'),
  'an unknown shape': (f) => fs.writeFileSync(f, '{"other":1}'),
  'a group that is no list': (f) => fs.writeFileSync(f, '{"groups":["001"]}'),
  unreadable: (f) => fs.mkdirSync(f),
};

for (const [what, spoil] of Object.entries(BROKEN)) {
  test(`a stack file that is ${what}: nothing of that project is removed, the rest is cleaned`, async (t) => {
    const p = project(t);
    const other = path.join(p.base, 'Q');
    fs.mkdirSync(other);
    for (const root of [p.root, other]) {
      journal(p, '001', { root });
      journal(p, '002', { root });
    }
    const old = kept(p);
    fs.mkdirSync(path.dirname(stackFile(p)), { recursive: true });
    spoil(stackFile(p));
    await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 0 });
    assert.deepEqual(left(p), ['001', '002']);
    assert.deepEqual(left(p, other), ['002']);
    assert.equal(fs.existsSync(old), false);
  });
}

const NO_PROJECT = {
  'a broken stack file of no known project': (p) => put(p.data, 'swarm-last/junk.json', 'junk'),
  'a swarm-last that cannot be listed': (p) => put(p.data, 'swarm-last', 'a file for a folder'),
};

for (const [what, spoil] of Object.entries(NO_PROJECT)) {
  test(`${what}: nothing in backup/ is removed`, async (t) => {
    const p = project(t);
    journal(p, '001');
    journal(p, '002');
    spoil(p);
    await sc.cleanupBackups({ dataDir: p.data, now: NOW, maxBytes: 0 });
    assert.deepEqual(left(p), ['001', '002']);
  });
}

async function agentRun(p) {
  const cfg = { ...defaults(), workspaceFolder: p.root, allowFileRead: true };
  const eng = createEngine({
    workspace: createWorkspace({ getSettings: () => cfg, checkpointDir: path.join(p.data, 'checkpoints'), deps: {} }),
    getSettings: () => cfg,
    dataDir: p.data,
    chat: async () => ({ content: 'fine', toolCalls: [] }),
  });
  const events = [];
  const task = { title: 'Look', role: 'agent', goal: 'Look at a.txt.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  await eng.run(task, (e) => events.push(e), undefined, { readOnly: true });
  return events;
}

test('engine: a task of the agent runs the cleanup, a failing cleanup does not hurt the task', async (t) => {
  const p = project(t);
  const old = kept(p); // no backup folder at all
  assert.ok((await agentRun(p)).some((e) => e.type === 'done'));
  assert.equal(fs.existsSync(old), false);

  const q = project(t);
  kept(q);
  fs.mkdirSync(path.join(q.data, 'cleanup.stamp')); // the stamp cannot be written
  assert.ok((await agentRun(q)).some((e) => e.type === 'done'));
});
