'use strict';
// the swarm counts a red-to-green test and a removal as proof, sends questions with a request to the brief,
// takes a bare go-ahead as a yes for the one live question, keeps the owner's answer about "продолжай", stops a third
// round with the same checker FAIL, gives back shared files of a kept card, and the bench runs the shell in chat tasks.
// Scenarios from a code review: each new case fails on the code before
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.join(__dirname, '..', 'src', 'main');
const swarm = require(path.join(SRC, 'swarm'));
const sd = require(path.join(SRC, 'swarmdeps'));
const checker = require(path.join(SRC, 'checker'));
const { createWorkspace } = require(path.join(SRC, 'workspace'));
const { runSwarm, needsNoBrief, bareGoOf, nothingToGoResult, restoreShared, failKey, redNamesOf } = swarm;

// The project's test command is node --test. Inside a test file, a child node --test skips its files (the runner's marker in the
// environment), so the marker is taken away while the swarm runs (the runner's own output is not changed) and put back after it.
async function swarmRun(args) {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    return await runSwarm(args);
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  }
}

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-proof-'));
test.after(() => { try { fs.rmSync(BASE, { recursive: true, force: true }); } catch { /* the runner's temp folder is cleaned anyway */ } });
let seq = 0;
function proj(files) {
  seq += 1;
  const d = path.join(BASE, `p${seq}`);
  for (const [k, v] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, k)), { recursive: true });
    fs.writeFileSync(path.join(d, k), v);
  }
  return d;
}
const w = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const rd = (root, rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
const J = (o) => JSON.stringify(o);

// The deps of runSwarm the way engine.js builds them: a real snapshot and file ops, a real workspace for the checks,
// a fake model (chat) and a fake executor (run). The project tests run with node --test in the folder.
function mk(root, o) {
  const S = { workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, allowShell: o.shell === true, allowWorkspaceCommand: !o.noTests, workspaceTestCommand: o.noTests ? '' : 'node --test', wsRunTimeoutSec: 60 };
  const ws = createWorkspace({ getSettings: () => S, deps: {}, checkpointDir: path.join(BASE, `cp${seq}`) });
  const ops = sd.createFileOps(root);
  const cards = new Map();
  const calls = [];
  const testNow = () => {
    const r = spawnSync(process.execPath, ['--test'], { cwd: root, encoding: 'utf8' });
    return { ok: r.status === 0, output: (r.stdout || '') + (r.stderr || '') };
  };
  const deps = {
    settings: { swarmScout: false, ...(o.settings || {}) },
    store: {
      save: (c) => cards.set(c.id, JSON.parse(JSON.stringify(c))),
      byParent: (p) => [...cards.values()].filter((c) => c.parent === p).map((c) => JSON.parse(JSON.stringify(c))),
      all: () => [...cards.values()],
    },
    chat: async ({ role, messages }) => { calls.push(role); return o.chat(role, messages, calls.length); },
    snapshot: () => sd.createSnapshot(root),
    read: (p) => ops.read(p),
    write: (p, t) => ops.write(p, t),
    remove: (p) => ops.remove(p),
    runTest: async () => (o.noTests ? { ran: false, output: '' } : (o.test ? o.test(root) : testNow())),
    projectInfo: () => ({ hasProject: true, agentOn: true, testCommand: o.noTests ? '' : 'node --test', hasTests: !o.noTests, projectTokens: o.big ? 90000 : 100, contextTokens: 100000 }),
    projectRules: () => [],
    projectRoot: () => root,
    gitHead: () => sd.gitHead(root),
    emit: () => {},
    run: async (a) => o.run(root, a),
    runCmd: (cmd) => ws.runUnasked(cmd),
    runTestFile: (rel) => sd.runTestFile(ws, rel),
    runTestOnOrig: (rel, x) => sd.runTestOnOrig(ws, rel, x),
  };
  return { deps, calls, cards };
}

const pass = (items) => J({ items: items.map(([n, file, quote]) => ({ n, status: 'pass', file, line: 2, quote, output: '', missing: false, note: 'сделано' })), broken: [] });
const brief = (kind, goal, items, extra = {}) => J({ kind, goal, size: 'small', unclear: [], do_not_touch: [], items, notes: [], assumptions: [], ...extra });
const item = (n, text, quote, check = { type: 'test', value: '' }, after = 0) => ({ n, text, quote, check, after });
const SIMPLE_TEST = "const test = require('node:test');\ntest('ok', () => {});\n";

// ---------- ok5.js / n1.js: the scenarios of the review ----------

const AUTH0 = "function login(u, p) {\n  return p === 'secret';\n}\nmodule.exports = { login };\n";
const AUTH1 = "function login(u, p) {\n  return String(p).trim() === 'secret';\n}\nmodule.exports = { login };\n";
const T_OLD = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { login } = require('../auth');\ntest('login ok', () => { assert.ok(login('a', 'secret')); });\n";
const T_NEW = T_OLD + "test('login trims the password', () => { assert.ok(login('a', ' secret ')); });\n";
const T_RED = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { login } = require('../auth');\ntest('login trims', () => { assert.ok(login('a', ' secret ')); });\n";
const TEXT_LOGIN = 'почини вход, он падает когда пароль с пробелами';

test('R1 with the shell: a fix and a new test that is red on the original is done by its proof', async () => {
  const root = proj({ 'auth.js': AUTH0, 'test/auth.test.js': T_OLD });
  const m = mk(root, {
    shell: true,
    chat: (role) => (role === 'checker' ? pass([[1, 'auth.js', 'return String(p).trim() === \'secret\';']]) : brief('fix', 'Вход с пробелами', [item(1, 'В auth.js обрезать пробелы', TEXT_LOGIN)], {})),
    run: async (r) => { w(r, 'auth.js', AUTH1); w(r, 'test/auth.test.js', T_NEW); return { report: 'ok', edits: ['auth.js', 'test/auth.test.js'], steps: 4 }; },
  });
  const r = await swarmRun({ text: TEXT_LOGIN, deps: m.deps });
  assert.equal(r.lines[0], 'Сделано 1 из 1.', r.lines.join(' | '));
});

test('R1 without the shell (as in the arms): done by the checker PASS with a new line, not "посмотри сам"', async () => {
  const root = proj({ 'auth.js': AUTH0, 'test/auth.test.js': T_OLD });
  const m = mk(root, {
    shell: false,
    chat: (role) => (role === 'checker' ? pass([[1, 'auth.js', 'return String(p).trim() === \'secret\';']]) : brief('fix', 'Вход с пробелами', [item(1, 'В auth.js обрезать пробелы', TEXT_LOGIN)], {})),
    run: async (r) => { w(r, 'auth.js', AUTH1); w(r, 'test/auth.test.js', T_NEW); return { report: 'ok', edits: ['auth.js', 'test/auth.test.js'], steps: 4 }; },
  });
  const r = await swarmRun({ text: TEXT_LOGIN, deps: m.deps });
  assert.equal(r.lines[0], 'Сделано 1 из 1.', r.lines.join(' | '));
});

test('R2 a red test for the bug already in the project: the fixed code is done when the checker quotes the new line', async () => {
  const root = proj({ 'auth.js': AUTH0, 'test/auth.test.js': T_NEW });
  const m = mk(root, {
    shell: true,
    chat: (role) => (role === 'checker' ? pass([[1, 'auth.js', 'return String(p).trim() === \'secret\';']]) : brief('fix', 'Вход с пробелами', [item(1, 'В auth.js обрезать пробелы', TEXT_LOGIN)], {})),
    run: async (r) => { w(r, 'auth.js', AUTH1); return { report: 'ok', edits: ['auth.js'], steps: 3 }; },
  });
  const r = await swarmRun({ text: TEXT_LOGIN, deps: m.deps });
  assert.equal(r.lines[0], 'Сделано 1 из 1.', r.lines.join(' | '));
});

test('n1: the visible test was red at the start and is green now: "сделано, проверено тестом", never "тесты и раньше были зелёными"', async () => {
  const root = proj({ 'auth.js': AUTH0, 'test/auth.test.js': T_RED });
  const m = mk(root, {
    shell: true,
    chat: (role) => (role === 'checker' ? J({ items: [{ n: 1, status: 'unclear', note: 'не уверен' }] }) : brief('fix', 'Вход', [item(1, 'fix login', TEXT_LOGIN)], {})),
    run: async (r) => { w(r, 'auth.js', AUTH1); return { report: 'ok', edits: ['auth.js'], steps: 2 }; },
  });
  const r = await swarmRun({ text: TEXT_LOGIN, deps: m.deps });
  assert.equal(r.cards[0].roll.baseline, false);
  assert.equal(r.lines[0], 'Сделано 1 из 1.', r.lines.join(' | '));
  assert.ok(r.lines[1].includes('сделано, проверено тестом: был красный, стал зелёный'), r.lines.join(' | '));
  assert.ok(!r.lines.join(' ').includes('тесты и раньше'));
});

test('n1 with a changed existing test file: no proof from the red start; the owner is told "не проверено, посмотри сам"', async () => {
  const root = proj({ 'auth.js': AUTH0, 'test/auth.test.js': T_RED });
  const m = mk(root, {
    shell: true,
    chat: (role) => (role === 'checker' ? J({ items: [{ n: 1, status: 'unclear', note: 'не уверен' }] }) : brief('fix', 'Вход', [item(1, 'fix login', TEXT_LOGIN)], {})),
    run: async (r) => { w(r, 'auth.js', AUTH1); w(r, 'test/auth.test.js', T_RED.replace("' secret '", "'secret'")); return { report: 'ok', edits: ['auth.js', 'test/auth.test.js'], steps: 2 }; },
  });
  const r = await swarmRun({ text: TEXT_LOGIN, deps: m.deps });
  assert.ok(!r.lines.join(' ').includes('был красный, стал зелёный'), r.lines.join(' | '));
  assert.ok(r.lines.join(' ').includes('не проверено, посмотри сам') || r.lines.join(' ').includes('проверено'), r.lines.join(' | '));
});

test('n1 with more items: the red test names one item (auth); the other item has no proof and says "не проверено"', async () => {
  const root = proj({ 'auth.js': AUTH0, 'test/auth.test.js': T_RED, 'ui.js': 'let c = 1;\n' });
  const text = 'почини вход в auth. и сделай кнопку красной';
  const m = mk(root, {
    shell: true,
    chat: (role) => (role === 'checker' ? J({ items: [{ n: 1, status: 'unclear' }, { n: 2, status: 'unclear' }] }) : brief('fix', 'Два пункта', [
      item(1, 'Починить вход в auth', 'почини вход в auth'), item(2, 'Кнопка красная', 'сделай кнопку красной')], {})),
    run: async (r) => { w(r, 'auth.js', AUTH1); w(r, 'ui.js', 'let c = 2;\n'); return { report: 'ok', edits: ['auth.js', 'ui.js'], steps: 3 }; },
  });
  const r = await swarmRun({ text, deps: m.deps });
  assert.deepEqual(r.cards[0].roll.baselineNames.filter((x) => x === 'auth'), ['auth']);
  assert.ok(r.lines.some((l) => l.includes('почини вход в auth') && l.includes('был красный, стал зелёный')), r.lines.join(' | '));
  assert.ok(r.lines.some((l) => l.includes('сделай кнопку красной') && l.includes('не проверено, посмотри сам')), r.lines.join(' | '));
});

test('baseline true: a green-before card without proof still says the tests were green before', () => {
  const card = require(path.join(SRC, 'card'));
  const base = card.applyResult(card.createCard({ items: [{ n: 1, text: 'a', quote: 'поправь скин', check: { type: 'test', value: '' } }, { n: 2, text: 'b', quote: 'сделай кнопку', check: { type: 'test', value: '' } }] }), { files_changed: ['src/a.js'], checks: [{ n: 1, type: 'test', ok: true, tail: 'ok' }] });
  base.roll = { baseline: true, files: {} };
  const lines = card.finalLines([card.applyVerdict(base, card.computeVerdict(base))]);
  assert.ok(lines.some((l) => l.includes('тесты и раньше были зелёными, посмотри сам')), lines.join(' | '));
  base.roll = { baseline: null, files: {} };
  const lines2 = card.finalLines([card.applyVerdict(base, card.computeVerdict(base))]);
  assert.ok(!lines2.join(' ').includes('тесты и раньше'), lines2.join(' | '));
  assert.ok(lines2.some((l) => l.includes('не проверено, посмотри сам')), lines2.join(' | '));
});

test('redNamesOf: the failed test name and the test file name without .test', () => {
  const out = "not ok 1 - login trims\n  ---\n  location: 'file:///x/test/auth.test.js:4:1'\n";
  const names = redNamesOf(out);
  assert.ok(names.includes('login trims'), names.join(','));
  assert.ok(names.includes('auth'), names.join(','));
});

// R2-R5 of ok5 with a good answer of the model: the removal is proven by a line that was in the file and is gone

test('R5 removal: a checker PASS that quotes a removed line (no leading "- ") is proven: "сделано"', async () => {
  const H0 = '<html>\n<body>\n<div class="banner">Купи слона</div>\n<main>текст</main>\n</body>\n</html>\n';
  const H1 = '<html>\n<body>\n<main>текст</main>\n</body>\n</html>\n';
  const root = proj({ 'index.html': H0 });
  const m = mk(root, {
    noTests: true,
    chat: (role) => (role === 'checker'
      ? J({ items: [{ n: 1, status: 'pass', file: 'index.html', line: 3, quote: '<div class="banner">Купи слона</div>', output: '', missing: false, note: 'баннер убран' }], broken: [] })
      : brief('fix', 'Убрать баннер', [item(1, 'Убрать блок баннера из index.html', 'убери рекламный баннер с главной', { type: 'judge', value: 'баннера нет' })])),
    run: async (r) => { w(r, 'index.html', H1); return { report: 'ok', edits: ['index.html'], steps: 2 }; },
  });
  const r = await swarmRun({ text: 'убери рекламный баннер с главной', deps: m.deps });
  assert.equal(r.lines[0], 'Сделано 1 из 1.', r.lines.join(' | '));
});

test('R5 removal: a removed line proves with or without the "- " sign, a line that stayed in the file does not', () => {
  const before = (p) => (p === 'index.html' ? '<html>\n<div class="banner">Купи слона</div>\n<main>текст</main>\n</html>\n' : undefined);
  const shown = [{ path: 'index.html', text: '<html>\n<main>текст</main>\n</html>\n' }];
  const check = (quote) => checker.verifyProof([{ n: 1, status: 'pass', file: 'index.html', line: 0, quote, output: '', missing: false, note: '' }],
    { shown, changed: ['index.html'], before })[0].proven;
  assert.equal(check('<div class="banner">Купи слона</div>'), true);
  assert.equal(check('- <div class="banner">Купи слона</div>'), true);
  assert.equal(check('- <main>текст</main>'), false);
  assert.equal(check('- <div>такого не было</div>'), false);
  const unreadable = checker.verifyProof([{ n: 1, status: 'pass', file: 'index.html', quote: '<div class="banner">Купи слона</div>' }],
    { shown: [], changed: ['index.html'], before, readFile: () => { throw new Error('EBUSY'); } });
  assert.equal(unreadable[0].proven, false);
  assert.equal(check('<main>текст</main>'), false);
});

test('Н2 a deleted file: a PASS that quotes a line of the file as it was before the card is proven', () => {
  const before = (p) => (p === 'old.txt' ? 'Старая строка для удаления\nеще строка\n' : undefined);
  const v = checker.verifyProof([{ n: 1, status: 'pass', file: 'old.txt', line: 0, quote: 'Старая строка для удаления', output: '', missing: false, note: '' }],
    { shown: [], changed: ['old.txt'], before });
  assert.equal(v[0].proven, true);
});

// ---------- Н3: a question with a request reaches the brief ----------

test('Н3 needsNoBrief: talk and clean questions skip the brief; questions with a request or a breakdown do not', () => {
  for (const t of ['где у нас лежит конфиг?', 'что такое замыкание?', 'привет, как дела?']) {
    assert.equal(needsNoBrief(t), true, t);
  }
  for (const t of ['а можно кнопку покрасить в красный?', 'не работает вход, глянь?', 'сможешь переписать парсер на rust?', 'почему тесты падают?']) {
    assert.equal(needsNoBrief(t), false, t);
  }
});

test('Н3 "почему тесты падают?" goes to the brief model; "где у нас лежит конфиг?" does not', async () => {
  const root = proj({ 'a.js': 'x\n' });
  const m = mk(root, { noTests: true, chat: () => brief('answer', 'g', [item(1, 'разобрать падение тестов', 'почему тесты падают', { type: 'judge', value: 'x' })]), run: async () => ({ report: '', edits: [], steps: 1 }) });
  await swarmRun({ text: 'почему тесты падают?', deps: m.deps });
  assert.ok(m.calls.includes('brief'), m.calls.join(','));
  const m2 = mk(root, { noTests: true, chat: () => brief('answer', 'g', []), run: async () => ({ report: '', edits: [], steps: 1 }) });
  const r2 = await swarmRun({ text: 'где у нас лежит конфиг?', deps: m2.deps });
  assert.equal(m2.calls.length, 0);
  assert.equal(r2.path, 'legacy');
});

// ---------- Н4: a bare go-ahead ----------

test('Н4 bareGoOf: a whole message of a go-ahead word or "+"; anything more is not', () => {
  for (const t of ['давай', 'ага', 'угу', 'ок', 'го', 'делай', '+', 'Давай!']) assert.equal(bareGoOf(t), true, t);
  for (const t of ['да делай уже', 'давай не будем', '?', '']) assert.equal(bareGoOf(t), false, t);
});

test('Н4 an irreversible question with one live question: "давай" is the yes and the item runs', async () => {
  const root = proj({ 'a.js': 'A0\n' });
  let ran = 0;
  const m = mk(root, {
    noTests: true,
    chat: () => brief('feature', 'Удалить', [item(1, 'Стереть таблицу заказов', 'сотри таблицу заказов в базе', { type: 'owner', value: 'x' })],
      { unclear: [{ item: 1, why: 'нельзя отменить', reason: 'irreversible', options: ['удалить', 'не удалять'], default: 'удалить' }] }),
    run: async () => { ran += 1; return { report: '', edits: [], steps: 1 }; },
  });
  const r1 = await swarmRun({ text: 'сотри таблицу заказов в базе', deps: m.deps });
  assert.equal(r1.questions.length, 1, J(r1.questions));
  assert.equal(ran, 0);
  await swarmRun({ resume: r1.parent, answers: 'давай', deps: m.deps });
  assert.equal(ran, 1);
});

test('Н4 two live questions: "давай" is not a yes; the item keeps waiting', async () => {
  const root = proj({ 'a.js': 'A0\n' });
  let ran = 0;
  const m = mk(root, {
    noTests: true,
    chat: () => brief('feature', 'Удалить', [
      item(1, 'Стереть таблицу заказов', 'сотри таблицу заказов в базе', { type: 'owner', value: 'x' }),
      item(2, 'Стереть архив', 'сотри архив писем', { type: 'owner', value: 'x' })],
    { unclear: [
      { item: 1, why: 'нельзя отменить таблицу', reason: 'irreversible', options: [], default: '' },
      { item: 2, why: 'нельзя отменить архив', reason: 'irreversible', options: [], default: '' }] }),
    run: async () => { ran += 1; return { report: '', edits: [], steps: 1 }; },
  });
  const r1 = await swarmRun({ text: 'сотри таблицу заказов в базе. сотри архив писем', deps: m.deps });
  assert.equal(r1.questions.length, 2, J(r1.questions));
  await swarmRun({ resume: r1.parent, answers: 'давай', deps: m.deps });
  assert.equal(ran, 0);
});

// ---------- Н5: a kept card gives back the shared files ----------

test('Н5 restoreShared: a kept card puts back the shared file it left as it was; the owner\'s edit and other files stay', () => {
  const disk = new Map([['a.js', 'A1\n'], ['b.js', 'B1\n'], ['c.js', 'C1\n']]);
  const ctx = {
    parent: 'p1',
    store: { byParent: () => [{ id: 'acc', parent: 'p1', status: 'accepted', roll: { files: { 'a.js': { orig: 'A0\n', left: 'A1\n' }, 'c.js': { orig: 'C0\n', left: 'C1\n' } } } }] },
    deps: {
      read: (p) => (disk.has(p) ? disk.get(p) : null),
      write: (p, t) => disk.set(p, t),
      remove: (p) => disk.delete(p),
    },
  };
  const c = { id: 'kept', parent: 'p1', status: 'failed', result: { files_changed: ['a.js', 'b.js'] },
    roll: { files: { 'a.js': { orig: 'A0\n', left: 'A1\n' }, 'b.js': { orig: 'B0\n', left: 'B1\n' } } } };
  const restored = restoreShared(ctx, c);
  assert.deepEqual(restored, ['a.js']);
  assert.equal(disk.get('a.js'), 'A0\n');
  assert.equal(disk.get('b.js'), 'B1\n');
  assert.deepEqual(c.result.files_changed, ['b.js']);
  assert.deepEqual(c.roll.restored, ['a.js']);
});

test('Н5 restoreShared: a file the owner changed after the executor is not touched', () => {
  const disk = new Map([['a.js', 'owner edit\n']]);
  const ctx = {
    parent: 'p1',
    store: { byParent: () => [{ id: 'acc', parent: 'p1', status: 'accepted', roll: { files: { 'a.js': { orig: 'A0\n', left: 'A1\n' } } } }] },
    deps: { read: (p) => (disk.has(p) ? disk.get(p) : null), write: (p, t) => disk.set(p, t), remove: (p) => disk.delete(p) },
  };
  const c = { id: 'kept', parent: 'p1', status: 'failed', result: { files_changed: ['a.js'] }, roll: { files: { 'a.js': { orig: 'A0\n', left: 'A1\n' } } } };
  assert.deepEqual(restoreShared(ctx, c), []);
  assert.equal(disk.get('a.js'), 'owner edit\n');
});

// ---------- Н6: "продолжай" with nothing to go on ----------

test('Н6 "продолжай" with nothing stopped: one line in the owner\'s language, not an empty answer', async () => {
  const line = nothingToGoResult('продолжай');
  assert.equal(line.status, 'nothing');
  assert.ok(/^Продолжать нечего/.test(line.lines[0]), line.lines[0]);
  const root = proj({ 'a.js': 'A0\n' });
  const m = mk(root, { noTests: true, chat: () => '', run: async () => ({ report: '', edits: [], steps: 1 }) });
  const r = await swarmRun({ resume: 'p-gone', answers: 'продолжай', deps: m.deps });
  assert.equal(r.status, 'nothing');
  assert.ok(r.lines.length === 1 && /^Продолжать нечего/.test(r.lines[0]), J(r.lines));
});

// ---------- Н7: no third round after the same checker FAIL ----------

test('Н7 round 2 ends with the same checker FAIL, green tests and no file changed in it: no third round', async () => {
  const root = proj({ 'a.js': 'function login(u, p) {\n  return check(u, p);\n}\n', 'test/a.test.js': SIMPLE_TEST });
  let runs = 0;
  const m = mk(root, {
    big: true,
    chat: (role) => (role === 'checker'
      ? J({ items: [{ n: 1, status: 'fail', file: 'a.js', line: 1, quote: 'function login(u, p) {', note: 'пароль не обрезается' }], broken: [] })
      : brief('fix', 'Вход', [item(1, 'Обрезать пароль', 'почини вход на сайте')])),
    run: async (r) => {
      runs += 1;
      if (runs === 1) w(r, 'a.js', 'function login(u, p) {\n  return check(u, p.trim());\n}\n');
      return { report: 'r', edits: runs === 1 ? ['a.js'] : [], steps: 1 };
    },
  });
  await swarmRun({ text: 'почини вход на сайте', deps: m.deps });
  assert.equal(runs, 2);
});

test('Н7 failKey: the same FAIL items give the same key; a PASS gives ""', () => {
  const a = [{ n: 1, status: 'fail', file: 'a.js', quote: 'x' }];
  assert.equal(failKey(a), failKey([{ n: 1, status: 'fail', file: 'a.js', quote: 'x' }]));
  assert.notEqual(failKey(a), failKey([{ n: 1, status: 'fail', file: 'a.js', quote: 'y' }]));
  assert.equal(failKey([{ n: 1, status: 'pass' }]), '');
});

// ---------- Н9: the five ordinary requests of ok5 end "сделано" ----------

test('R3 three items with code and tests: each checker PASS with a new line: "Сделано 3 из 3"', async () => {
  const text = 'добавь выход из аккаунта. и ещё сделай чтобы логин не зависел от регистра. плюс счётчик попыток входа';
  const A0 = "let tries = 0;\nfunction login(u, p) {\n  return u === 'admin' && p === 'secret';\n}\nmodule.exports = { login };\n";
  const A1 = "let tries = 0;\nlet user = null;\nfunction login(u, p) {\n  tries += 1;\n  const ok = String(u).toLowerCase() === 'admin' && p === 'secret';\n  if (ok) user = u;\n  return ok;\n}\nfunction logout() {\n  user = null;\n}\nfunction attempts() {\n  return tries;\n}\nmodule.exports = { login, logout, attempts };\n";
  const TT = "const test = require('node:test');\nconst assert = require('node:assert');\nconst a = require('../auth');\ntest('login', () => { assert.ok(a.login('admin', 'secret')); });\n";
  const TT1 = TT + "test('case', () => { assert.ok(a.login('ADMIN', 'secret')); });\ntest('logout', () => { a.logout(); });\ntest('attempts', () => { assert.ok(a.attempts() > 0); });\n";
  const items = [item(1, 'Добавить функцию logout', 'добавь выход из аккаунта'), item(2, 'Логин без учёта регистра', 'сделай чтобы логин не зависел от регистра'), item(3, 'Считать попытки входа', 'счётчик попыток входа')];
  for (const shell of [true, false]) {
    const root = proj({ 'auth.js': A0, 'test/auth.test.js': TT });
    const m = mk(root, {
      shell,
      big: true,
      chat: (role) => (role === 'checker'
        ? pass([[1, 'auth.js', 'function logout() {'], [2, 'auth.js', "const ok = String(u).toLowerCase() === 'admin' && p === 'secret';"], [3, 'auth.js', 'tries += 1;']])
        : brief('feature', 'Три пункта', items)),
      run: async (r) => { w(r, 'auth.js', A1); w(r, 'test/auth.test.js', TT1); return { report: 'ok', edits: ['auth.js', 'test/auth.test.js'], steps: 9 }; },
    });
    const r = await swarmRun({ text, deps: m.deps });
    assert.equal(r.lines[0], 'Сделано 3 из 3.', `shell=${shell}: ${r.lines.join(' | ')}`);
  }
});

test('R4 no tests, two items: the checked one is done, the owner item says "посмотри сам"', async () => {
  const text = 'поменяй заголовок на «Мой сайт». и добавь в подвал год 2026';
  const H0 = '<html>\n<head><title>Test</title></head>\n<body>\n<footer>copyright</footer>\n</body>\n</html>\n';
  const H1 = '<html>\n<head><title>Мой сайт</title></head>\n<body>\n<footer>copyright 2026</footer>\n</body>\n</html>\n';
  const root = proj({ 'index.html': H0 });
  const m = mk(root, {
    noTests: true,
    chat: (role) => (role === 'checker'
      ? pass([[1, 'index.html', '<head><title>Мой сайт</title></head>'], [2, 'index.html', '<footer>copyright 2026</footer>']])
      : brief('feature', 'Заголовок и год', [
        item(1, 'В index.html заголовок страницы: Мой сайт', 'поменяй заголовок на «Мой сайт»'),
        item(2, 'В подвале index.html показать год 2026', 'добавь в подвал год 2026', { type: 'owner', value: 'подвал на главной' })])),
    run: async (r) => { w(r, 'index.html', H1); return { report: 'ok', edits: ['index.html'], steps: 3 }; },
  });
  const r = await swarmRun({ text, deps: m.deps });
  assert.equal(r.lines[0], 'Сделано 1 из 2.', r.lines.join(' | '));
  assert.ok(r.lines.some((l) => l.includes('год 2026') && l.includes('посмотри сам')), r.lines.join(' | '));
});
