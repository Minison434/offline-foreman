'use strict';
// Recovery of unfinished carries and undos. Real folders, real kills.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const sc = require('../src/main/swarmcopy');
const sw = require('../src/main/swarmwork');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const keyDir = (data, root) => path.join(data, 'backup', crypto.createHash('sha1').update(fs.realpathSync(root)).digest('hex').slice(0, 16));
const jfileOf = (data, root, id) => path.join(keyDir(data, root), id, 'journal.json');
const journalOf = (data, root, id) => JSON.parse(fs.readFileSync(jfileOf(data, root, id), 'utf8'));
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;
const stackText = (data) => {
  const d = path.join(data, 'swarm-last');
  return fs.existsSync(d) ? fs.readdirSync(d).map((n) => fs.readFileSync(path.join(d, n), 'utf8')).join('') : '';
};
const allNames = (root, rel = '') => fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? [`${rel}${e.name}/`, ...allNames(root, `${rel}${e.name}/`)] : [`${rel}${e.name}`])).sort();

function project(t, files) {
  const base = tmp('swarmrec-');
  const root = path.join(base, 'P');
  const data = path.join(base, 'D');
  fs.mkdirSync(root);
  fs.mkdirSync(data);
  for (const [k, v] of Object.entries(files)) put(root, k, v);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { root: fs.realpathSync(root), data };
}

async function copyOf(p) {
  const r = await sc.openCopy({ root: p.root, dataDir: p.data });
  assert.equal(r.ok, true, r.message);
  return r.copy;
}

async function carry(p, files, copy = null) {
  const c = copy || await copyOf(p);
  for (const [k, v] of Object.entries(files)) put(c.dir, k, v);
  const r = await sc.applyChanges(c);
  assert.equal(r.ok, true, r.error);
  return r;
}

// the journal of a carry becomes one that a dead process left unfinished
function cutOff(p, id) {
  const j = journalOf(p.data, p.root, id);
  fs.writeFileSync(jfileOf(p.data, p.root, id), JSON.stringify({ ...j, state: 'applying', pid: deadPid(), stamp: 'gone', createdAt: Date.now() }));
}

// ---- 1. recovery before the next carry or undo ----

test('(1a) a carry recovers the dead journal first: startup later does not undo the newer carry', async (t) => {
  const p = project(t, { 'a.js': 'old\n' });
  const later = await copyOf(p);
  const first = await carry(p, { 'a.js': 'new\n' });
  cutOff(p, first.applyId);
  const res = await carry(p, { 'a.js': 'new\n' }, later);
  assert.deepEqual(res.recovered.map((r) => [r.applyId, r.ok, r.restored, r.finishedUndo]), [[first.applyId, true, ['a.js'], false]]);
  assert.deepEqual(await sc.recoverApplies({ dataDir: p.data }), []);
  assert.equal(get(p.root, 'a.js'), 'new\n');
});

test('(1a) a journal of a live process is left alone', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'b.js': 'old\n' });
  const first = await carry(p, { 'a.js': 'new\n' });
  const j = journalOf(p.data, p.root, first.applyId);
  fs.writeFileSync(jfileOf(p.data, p.root, first.applyId), JSON.stringify({ ...j, state: 'applying' }));
  const res = await carry(p, { 'b.js': 'new\n' });
  assert.deepEqual(res.recovered, []);
  assert.equal(get(p.root, 'a.js'), 'new\n');
});

test('(1a) «undo» recovers the dead journal before it undoes', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'b.js': 'old\n' });
  const one = await carry(p, { 'b.js': 'new\n' });
  const two = await carry(p, { 'a.js': 'new\n' });
  cutOff(p, two.applyId);
  const r = await sc.undoLastApply({ root: p.root, dataDir: p.data, applyId: one.applyId });
  assert.deepEqual((r.recovered || []).map((x) => x.applyId), [two.applyId]);
  assert.equal(get(p.root, 'a.js'), 'old\n');
  assert.equal(get(p.root, 'b.js'), 'old\n');
});

test('(1c) a file carried again by a newer journal is not touched and is named', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'c.js': 'old\n' });
  const one = await carry(p, { 'a.js': 'new\n', 'c.js': 'new\n' });
  put(p.root, 'a.js', 'old\n');
  await carry(p, { 'a.js': 'new\n' });
  cutOff(p, one.applyId);
  const out = await sc.recoverApplies({ dataDir: p.data });
  assert.equal(get(p.root, 'a.js'), 'new\n');
  assert.equal(get(p.root, 'c.js'), 'old\n');
  assert.deepEqual(out.map((r) => [r.applyId, r.ok, r.restored, r.newer]), [[one.applyId, true, ['c.js'], ['a.js']]]);
  assert.deepEqual(await sc.recoverApplies({ dataDir: p.data }), []);
  const lines = await sw.startup(p.data);
  assert.deepEqual(lines, []);
});

test('(1c) the startup line names the file left alone', async (t) => {
  const p = project(t, { 'a.js': 'old\n' });
  const one = await carry(p, { 'a.js': 'new\n' });
  put(p.root, 'a.js', 'old\n');
  await carry(p, { 'a.js': 'new\n' });
  cutOff(p, one.applyId);
  const lines = await sw.startup(p.data);
  assert.match(lines.join('\n'), /не тронул, после обрыва файл переносили заново: a\.js/);
});

const unverified = (files) => [{ n: 1, id: 'c1', title: 'Карточка', items: [], cls: 'unverified', files }];

test('(1b) «перенеси» says what it recovered and takes the undone carry off the undo stack', async (t) => {
  const p = project(t, { 'd.js': 'old\n', 'm.js': 'old\n' });
  const dead = await carry(p, { 'd.js': 'new\n' });
  sw.pushGroup({ dataDir: p.data, realRoot: p.root, ids: [dead.applyId] });
  cutOff(p, dead.applyId);
  const { work } = await sw.openWork({ dataDir: p.data, realRoot: p.root });
  put(work.dir, 'm.js', 'new\n');
  work.setRequest(unverified(['m.js']), 'p', 'partial');
  const lines = await work.carry({ all: true, ns: [] }, 'Russian');
  assert.match(lines.join('\n'), /Восстановил незавершённый перенос: проект [^\n]*вернул: d\.js/);
  assert.equal(stackText(p.data).includes(dead.applyId), false);
  assert.equal(get(p.root, 'd.js'), 'old\n');
});

test('(1b) the report of a request says what the carry of a card recovered', async (t) => {
  const p = project(t, { 'd.js': 'old\n', 'm.js': 'old\n' });
  const dead = await carry(p, { 'd.js': 'new\n' });
  cutOff(p, dead.applyId);
  const { work } = await sw.openWork({ dataDir: p.data, realRoot: p.root });
  put(work.dir, 'm.js', 'new\n');
  const card = { id: 'c1', status: 'accepted', items: [], result: { files_changed: ['m.js'] }, roll: { files: {} } };
  await work.transferCard(card, [card]);
  const lines = await work.report('Russian');
  assert.match(lines.join('\n'), /Восстановил незавершённый перенос: проект [^\n]*вернул: d\.js/);
});

test('(1b) «откати»: a dead carry of an older group is recovered, said and not put back on the stack', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'd.js': 'old\n' });
  const dead = await carry(p, { 'd.js': 'new\n' });
  const top = await carry(p, { 'a.js': 'new\n' });
  sw.pushGroup({ dataDir: p.data, realRoot: p.root, ids: [dead.applyId] });
  sw.pushGroup({ dataDir: p.data, realRoot: p.root, ids: [top.applyId] });
  cutOff(p, dead.applyId);
  const lines = await sw.undoRequest({ dataDir: p.data, realRoot: p.root, lang: 'Russian' });
  assert.match(lines.join('\n'), /вернул: a\.js/);
  assert.match(lines.join('\n'), /Восстановил незавершённый перенос: проект [^\n]*вернул: d\.js/);
  assert.equal(stackText(p.data), '');
});

test('(1b) «откати» of a dead carry names its files as put back', async (t) => {
  const p = project(t, { 'd.js': 'old\n' });
  const dead = await carry(p, { 'd.js': 'new\n' });
  sw.pushGroup({ dataDir: p.data, realRoot: p.root, ids: [dead.applyId] });
  cutOff(p, dead.applyId);
  const lines = await sw.undoRequest({ dataDir: p.data, realRoot: p.root, lang: 'Russian' });
  assert.match(lines.join('\n'), /вернул: d\.js/);
  assert.equal(get(p.root, 'd.js'), 'old\n');
  assert.equal(stackText(p.data), '');
});

// ---- 2. the cut-off line ----

// A child that does one thing and is killed (SIGKILL) at a chosen write.
// Windows has no SIGKILL: the child dies with status 1 and no signal. The marker says the child reached the kill point.
function killed(code, p) {
  const dir = tmp('swarmkill-');
  const marker = path.join(dir, 'died');
  const head = `const fs = require('fs'); const path = require('path'); const [root, data, marker] = process.argv.slice(1);
    const mark = fs.writeFileSync.bind(fs);
    const sc = require(${JSON.stringify(require.resolve('../src/main/swarmcopy'))});
    const sw = require(${JSON.stringify(require.resolve('../src/main/swarmwork'))});
    const die = () => { mark(marker, 'died'); process.kill(process.pid, 'SIGKILL'); };\n`;
  try {
    const r = spawnSync(process.execPath, ['-e', `${head}(async () => {${code}\n})().catch((e) => { console.error(e); process.exit(3); });`, p.root, p.data, marker], { encoding: 'utf8' });
    assert.equal(fs.existsSync(marker), true, `the child did not reach the kill point: ${r.status} ${r.stderr}`);
    if (process.platform === 'win32') assert.equal(r.status === 1 && r.signal === null, true, `${r.status} ${r.signal} ${r.stderr}`);
    else assert.equal(r.signal, 'SIGKILL', `${r.status} ${r.stderr}`);
    assert.equal(r.stderr, '', r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// killed after the journal says 'done', before the state gets the list of the carried files
const CUT_AFTER_DONE = `
  const { work } = await sw.openWork({ dataDir: data, realRoot: root });
  work.setLabel('запрос один');
  fs.writeFileSync(path.join(work.dir, 'm.js'), 'new\\n');
  let done = false;
  const real = fs.renameSync;
  fs.renameSync = (a, b) => {
    if (done && String(b).includes('swarm-pending')) die();
    if (String(b).endsWith('journal.json') && fs.readFileSync(a, 'utf8').includes('"done"')) done = true;
    return real(a, b);
  };
  const card = { id: 'c1', status: 'accepted', items: [], result: { files_changed: ['m.js'] }, roll: { files: {} } };
  await work.transferCard(card, [card]);`;

test('(2) killed after the carry was done: the cut-off line names the carried file and offers «откати»', async (t) => {
  const p = project(t, { 'm.js': 'old\n' });
  killed(CUT_AFTER_DONE, p);
  assert.equal(get(p.root, 'm.js'), 'new\n');
  const lines = (await sw.startup(p.data)).join('\n');
  assert.match(lines, /Уже перенесено в проект: m\.js \(отменить: «откати»\)/, lines);
});

test('(2) no «откати» hint when the group of the request is not on top of the undo stack', async (t) => {
  const p = project(t, { 'm.js': 'old\n' });
  killed(CUT_AFTER_DONE, p);
  sw.pushGroup({ dataDir: p.data, realRoot: p.root, ids: ['other'] });
  const lines = (await sw.startup(p.data)).join('\n');
  assert.match(lines, /Уже перенесено в проект: m\.js\. /, lines);
  assert.equal(lines.includes('«откати»'), false, lines);
});

// ---- 4. a cut «откати» ----

test('(4a) the journal says undoing, with the process, before the first write', async (t) => {
  const p = project(t, { 'a.js': 'old\n' });
  const one = await carry(p, { 'a.js': 'new\n' });
  let seen = null;
  await sc.undoLastApply({ root: p.root, dataDir: p.data, applyId: one.applyId, onBeforeWrite: () => { seen = journalOf(p.data, p.root, one.applyId); } });
  assert.equal(seen.state, 'undoing');
  assert.equal(seen.undo.pid, process.pid);
  assert.equal(journalOf(p.data, p.root, one.applyId).state, 'undone');
});

test('(4a) a killed undo is finished by recovery, temp files and made folders go', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'b.js': 'old\n' });
  const one = await carry(p, { 'a.js': 'new\n', 'b.js': 'new\n', 'newdir/deep/n.js': 'new\n' });
  killed(`
    const real = fs.renameSync;
    let n = 0;
    fs.renameSync = (a, b) => { if (String(b).startsWith(root + path.sep) && ++n === 2) die(); return real(a, b); };
    await sc.undoLastApply({ root, dataDir: data, applyId: ${JSON.stringify(one.applyId)} });`, p);
  assert.ok(allNames(p.root).some((n) => n.includes('.hsc-tmp-')), 'the kill leaves a temp file');
  const out = await sc.recoverApplies({ dataDir: p.data });
  assert.deepEqual(out.map((r) => [r.applyId, r.ok, r.finishedUndo]), [[one.applyId, true, true]]);
  assert.deepEqual(allNames(p.root), ['a.js', 'b.js']);
  assert.equal(get(p.root, 'a.js'), 'old\n');
  assert.equal(get(p.root, 'b.js'), 'old\n');
});

test('(4c) a carry killed between the folders and the file leaves no empty folders', async (t) => {
  const p = project(t, { 'a.js': 'old\n' });
  const one = await carry(p, { 'newdir/deep/n.js': 'new\n' });
  cutOff(p, one.applyId);
  fs.unlinkSync(path.join(p.root, 'newdir/deep/n.js'));
  put(p.root, 'newdir/deep/.hsc-tmp-0a1b2c3d', 'half');
  await sc.recoverApplies({ dataDir: p.data });
  assert.deepEqual(allNames(p.root), ['a.js']);
});

// a request of two carries (one group) with a saved state
async function twoCarries(p) {
  const { work } = await sw.openWork({ dataDir: p.data, realRoot: p.root });
  work.setLabel('запрос один');
  for (const [id, f] of [['c1', 'a.js'], ['c2', 'b.js']]) {
    put(work.dir, f, 'new\n');
    const card = { id, status: 'accepted', items: [], result: { files_changed: [f] }, roll: { files: {} } };
    await work.transferCard(card, [card]);
  }
  work.flushGroup();
  work.setRequest(unverified(['x.js']), 'p', 'partial');
  work.persist();
  return work;
}
const savedFiles = (p) => {
  const d = path.join(p.data, 'swarm-pending');
  return JSON.parse(fs.readFileSync(path.join(d, fs.readdirSync(d).find((n) => n.endsWith('.json'))), 'utf8')).copy.files;
};
// killed when the undo of the group comes to its second carry (a.js, the first one carried)
const CUT_UNDO = `
  const real = fs.renameSync;
  fs.renameSync = (a, b) => { if (String(b) === path.join(root, 'a.js')) die(); return real(a, b); };
  await sw.undoRequest({ dataDir: data, realRoot: root, lang: 'Russian' });`;

test('(4b) startup finishes the undo of the whole group and puts copy.files back', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'b.js': 'old\n' });
  await twoCarries(p);
  assert.equal(savedFiles(p)['a.js'], sha('new\n'));
  killed(CUT_UNDO, p);
  assert.equal(get(p.root, 'b.js'), 'old\n');
  assert.equal(get(p.root, 'a.js'), 'new\n');
  const lines = await sw.startup(p.data);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /^Довёл прерванную отмену запроса «запрос один»: вернул: /);
  assert.match(lines[0], /a\.js/);
  assert.match(lines[0], /b\.js/);
  assert.equal(get(p.root, 'a.js'), 'old\n');
  assert.deepEqual(allNames(p.root), ['a.js', 'b.js']);
  assert.equal(stackText(p.data), '');
  assert.equal(savedFiles(p)['a.js'], sha('old\n'));
  assert.equal(savedFiles(p)['b.js'], sha('old\n'));
  assert.deepEqual(await sw.startup(p.data), []);
});

test('(4b) killed between the two carries of the group: startup undoes the second one too', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'b.js': 'old\n' });
  await twoCarries(p);
  killed(`
    const real = sc.undoLastApply;
    let n = 0;
    sc.undoLastApply = (o) => { if (++n === 2) die(); return real(o); };
    delete require.cache[require.resolve(${JSON.stringify(require.resolve('../src/main/swarmwork'))})];
    await require(${JSON.stringify(require.resolve('../src/main/swarmwork'))}).undoRequest({ dataDir: data, realRoot: root, lang: 'Russian' });`, p);
  assert.equal(get(p.root, 'a.js'), 'new\n');
  const lines = await sw.startup(p.data);
  assert.match(lines.join('\n'), /Довёл прерванную отмену запроса «запрос один»/);
  assert.equal(get(p.root, 'a.js'), 'old\n');
  assert.equal(get(p.root, 'b.js'), 'old\n');
});

test('(4b) the project is held: startup says it could not finish and to repeat «откати»; the group stays', async (t) => {
  const p = project(t, { 'a.js': 'old\n', 'b.js': 'old\n' });
  await twoCarries(p);
  killed(CUT_UNDO, p);
  put(keyDir(p.data, p.root), 'lock', JSON.stringify({ pid: process.pid, token: 'x', stamp: sc.selfStamp(), at: Date.now() }));
  const lines = (await sw.startup(p.data)).join('\n');
  assert.match(lines, /Не смог довести прерванную отмену запроса «запрос один»[^\n]*«откати»/, lines);
  assert.notEqual(stackText(p.data), '');
  fs.unlinkSync(path.join(keyDir(p.data, p.root), 'lock'));
  await sw.undoRequest({ dataDir: p.data, realRoot: p.root, lang: 'Russian' });
  assert.equal(get(p.root, 'a.js'), 'old\n');
});
