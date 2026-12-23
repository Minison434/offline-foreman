const test = require('node:test');
const assert = require('node:assert/strict');
const card = require('../src/main/card');
const { estimateTokens } = require('../src/main/context');
const ck = require('../src/main/checker');

const NOW = new Date('2026-12-22T10:00:00.000Z');
const RAND = () => 0.5;

const makeCard = () => card.createCard({
  owner_words: 'Поправь скин и добавь второй пункт.',
  goal: 'Скин подтягивается из профиля.',
  kind: 'feature',
  items: [
    { text: 'скин подтягивается', quote: 'Поправь скин', check: { type: 'judge', value: 'подтянут ли скин' } },
    { text: 'второй пункт', quote: 'второй пункт', check: { type: 'judge', value: 'есть ли пункт' } },
  ],
}, { now: NOW, rand: RAND });

const CODE = [
  'function loadSkin(profile) {',
  '  return profile.skinUrl || defaultSkin();',
  '}',
].join('\n');

const reply = (items, broken = []) => JSON.stringify({ items, broken });

test('checkerInput: card first, budget always kept (diff 200 000 chars, budgets 2000 and 200)', () => {
  const c = makeCard();
  const big = 'x'.repeat(200000);
  const diffs = [{ path: 'src/a.js', before: '', after: big }];
  for (const budget of [2000, 200]) {
    const out = ck.checkerInput({ card: c, diffs, files: [], checks: [], budget });
    assert.ok(estimateTokens([{ content: out.text }]) <= budget, `budget ${budget}`);
    assert.equal(out.truncated, true);
    assert.ok(out.text.includes('ROLE: checker'));
  }
});

test('checkerInput: file marked whole when it fits, part of the file when cut', () => {
  const c = makeCard();
  const small = ck.checkerInput({ card: c, files: [{ path: 'src/skin.js', text: CODE }], budget: 5000 });
  assert.ok(small.text.includes('FILE src/skin.js (whole file):'));
  assert.ok(small.text.includes('2|   return profile.skinUrl'));
  assert.deepEqual(small.shown, [{ path: 'src/skin.js', text: CODE, whole: true }]);
  assert.equal(small.truncated, false);

  const long = Array.from({ length: 3000 }, (_, i) => `const value${i} = ${i};`).join('\n');
  const cut = ck.checkerInput({ card: c, files: [{ path: 'src/long.js', text: long }], budget: 1500 });
  assert.ok(cut.text.includes('(part of the file)'));
  assert.equal(cut.shown.length, 1);
  assert.equal(cut.shown[0].whole, false);
  assert.ok(estimateTokens([{ content: cut.text }]) <= 1500);
});

test('checkerInput: secret paths never go in, neither as diff nor as file', () => {
  const c = makeCard();
  const out = ck.checkerInput({
    card: c,
    diffs: [{ path: '.env', before: '', after: 'TOKEN=supersecretvalue' }],
    files: [{ path: 'config/id_rsa', text: 'PRIVATEKEYDATA' }, { path: 'src/ok.js', text: 'ok' }],
    budget: 5000,
  });
  assert.ok(!out.text.includes('supersecretvalue'));
  assert.ok(!out.text.includes('PRIVATEKEYDATA'));
  assert.deepEqual(out.shown.map((s) => s.path), ['src/ok.js']);
});

test('checkerInput: previous failures and changed list only when previous is given', () => {
  const c = makeCard();
  const prev = [{ n: 1, status: 'fail', file: 'src/skin.js', line: 2, quote: 'return profile.skinUrl', note: 'нет' }, { n: 2, status: 'pass' }];
  const out = ck.checkerInput({ card: c, previous: prev, changed: ['src/skin.js'], budget: 5000 });
  assert.ok(out.text.includes('Failed in the previous round'));
  assert.ok(out.text.includes('- src/skin.js'));
  const first = ck.checkerInput({ card: c, budget: 5000 });
  assert.ok(!first.text.includes('previous round'));
});

test('parseCheckerReply: JSON, text lines, garbage', () => {
  const j = ck.parseCheckerReply(reply([{ n: 1, status: 'FAIL', file: 'a.js', line: 3, quote: 'x', output: '', missing: false, note: '' }], [{ file: 'b.js', line: 1, quote: 'y', note: 'z' }]));
  assert.equal(j.items[0].status, 'fail');
  assert.equal(j.items[0].line, 3);
  assert.equal(j.broken.length, 1);
  const t = ck.parseCheckerReply('1. PASS - скин есть\n2. FAIL - пункта нет\n3. UNCLEAR - не видно');
  assert.deepEqual(t.items.map((x) => [x.n, x.status]), [[1, 'pass'], [2, 'fail'], [3, 'unclear']]);
  assert.equal(t.items[0].quote, '');
  assert.equal(ck.parseCheckerReply('совсем не ответ'), null);
  assert.equal(ck.parseCheckerReply('{ сломано'), null);
  assert.equal(ck.parseCheckerReply(null), null);
  assert.equal(ck.parseCheckerReply('{"items":"нет"}'), null);
});

test('verifyProof: quote found with prefix cut, line corrected; short quote is no proof', () => {
  const shown = [{ path: 'src/skin.js', text: CODE, whole: true }];
  const out = ck.verifyProof([
    { n: 1, status: 'pass', file: 'src/skin.js', line: 9, quote: '2: return profile.skinUrl || defaultSkin();', output: '', missing: false, note: '' },
    { n: 2, status: 'pass', file: 'src/skin.js', line: 1, quote: 'func', output: '', missing: false, note: '' },
  ], { shown });
  assert.equal(out[0].proven, true);
  assert.equal(out[0].line, 2);
  assert.ok(out[0].evidence.startsWith('src/skin.js:2 '));
  assert.equal(out[1].proven, false);
  assert.equal(out[1].status, 'pass');
});

test('verifyProof: fabricated quote is not proof; fail without quote, output or missing is unclear', () => {
  const shown = [{ path: 'src/skin.js', text: CODE, whole: true }];
  const out = ck.verifyProof([
    { n: 1, status: 'fail', file: 'src/skin.js', line: 1, quote: 'this line never existed in code', output: '', missing: false, note: 'плохо' },
    { n: 2, status: 'fail', file: 'src/skin.js', line: 1, quote: '', output: '', missing: false, note: 'мнение' },
  ], { shown });
  assert.equal(out[0].status, 'unclear');
  assert.equal(out[0].proven, false);
  assert.ok(out[0].note.includes('не доказано'));
  assert.equal(out[1].status, 'unclear');
  assert.equal(out[1].proven, false);
});

test('verifyProof: fail with an output line from a check is proof', () => {
  const out = ck.verifyProof([
    { n: 1, status: 'fail', file: '', line: 0, quote: '', output: 'AssertionError: skin is null', missing: false, note: '' },
  ], { shown: [], checks: [{ n: 1, type: 'test', ok: false, tail: 'not ok 1 - x\nAssertionError: skin is null\n' }] });
  assert.equal(out[0].status, 'fail');
  assert.equal(out[0].proven, true);
});

test('verifyProof: missing counts only for a file given WHOLE; part of file -> unclear', () => {
  const whole = ck.verifyProof([
    { n: 1, status: 'fail', file: 'src/skin.js', line: 0, quote: '', output: '', missing: true, note: 'нет функции' },
  ], { shown: [{ path: 'src/skin.js', text: CODE, whole: true }] });
  assert.equal(whole[0].status, 'fail');
  assert.equal(whole[0].proven, true);
  assert.equal(whole[0].evidence, 'missing in file');

  const part = ck.verifyProof([
    { n: 1, status: 'fail', file: 'src/skin.js', line: 0, quote: '', output: '', missing: true, note: 'нет функции' },
  ], { shown: [{ path: 'src/skin.js', text: CODE, whole: false }] });
  assert.equal(part[0].status, 'unclear');
  assert.equal(part[0].proven, false);
});

test('judge: "not found in the given files" is unclear, not fail', () => {
  const c = makeCard();
  const out = ck.judge({
    reply: reply([{ n: 1, status: 'fail', file: 'src/skin.js', line: 0, quote: '', output: '', missing: false, note: 'в данных файлах не нашёл' }]),
    card: c,
    shown: [{ path: 'src/skin.js', text: CODE, whole: true }],
    checks: [],
    readFile: () => CODE,
  });
  assert.equal(out.error, null);
  assert.equal(out.items[0].status, 'unclear');
  assert.equal(out.items[0].proven, false);
  assert.equal(out.items[1].status, 'unclear');
});

test('judge: unreadable reply -> all items unclear, error unreadable', () => {
  const c = makeCard();
  const out = ck.judge({ reply: 'ой, не JSON и не список', card: c, shown: [], checks: [] });
  assert.equal(out.error, 'unreadable');
  assert.deepEqual(out.items.map((x) => [x.n, x.status, x.proven]), [[1, 'unclear', false], [2, 'unclear', false]]);
  assert.deepEqual(out.sideEffects, []);
});

test('judge: items not in the card are dropped; card items without an answer are unclear', () => {
  const c = makeCard();
  const out = ck.judge({
    reply: reply([{ n: 7, status: 'pass', quote: 'function loadSkin(profile)', file: 'src/skin.js' }]),
    card: c,
    shown: [{ path: 'src/skin.js', text: CODE, whole: true }],
    checks: [],
  });
  assert.deepEqual(out.items.map((x) => x.n), [1, 2]);
  assert.equal(out.items[0].status, 'unclear');
  assert.equal(out.items[1].status, 'unclear');
});

test('judge: broken only with a found quote, and only on a repeat for changed files', () => {
  const c = makeCard();
  const shown = [{ path: 'src/skin.js', text: CODE, whole: true }];
  const b = [
    { file: 'src/skin.js', line: 0, quote: 'return profile.skinUrl', note: 'скин ломается' },
    { file: 'src/skin.js', line: 0, quote: 'никогда не было такого текста', note: 'выдумка' },
  ];
  const first = ck.judge({ reply: reply([], b), card: c, shown, checks: [], readFile: () => CODE });
  assert.deepEqual(first.sideEffects, ['src/skin.js:2 скин ломается']);
  const repeatOther = ck.judge({ reply: reply([], b), card: c, shown, checks: [], readFile: () => CODE, previous: [], changed: ['src/other.js'] });
  assert.deepEqual(repeatOther.sideEffects, []);
});

test('judge repeat: prior fail takes the new answer; unchanged file does not open a new fail', () => {
  const c = makeCard();
  const shown = [{ path: 'src/skin.js', text: CODE, whole: true }];
  const previous = [
    { n: 1, status: 'fail', file: 'src/skin.js', proven: true, evidence: 'x' },
    { n: 2, status: 'pass', file: 'src/skin.js', proven: true, evidence: 'y' },
  ];
  const out = ck.judge({
    reply: reply([
      { n: 1, status: 'pass', file: 'src/skin.js', line: 0, quote: 'return profile.skinUrl || defaultSkin();', output: '', missing: false, note: '' },
      { n: 2, status: 'fail', file: 'src/skin.js', line: 0, quote: 'function loadSkin(profile)', output: '', missing: false, note: 'новое' },
    ]),
    card: c,
    shown,
    checks: [],
    readFile: () => CODE,
    previous,
    changed: [],
  });
  assert.equal(out.items[0].status, 'pass');
  assert.equal(out.items[0].proven, true);
  assert.equal(out.items[1].status, 'pass');
  assert.equal(out.items[1].evidence, 'y');
});

test('judge repeat: a new fail is accepted when its file changed', () => {
  const c = makeCard();
  const out = ck.judge({
    reply: reply([{ n: 2, status: 'fail', file: 'src/skin.js', line: 0, quote: 'function loadSkin(profile)', output: '', missing: false, note: 'нет' }]),
    card: c,
    shown: [{ path: 'src/skin.js', text: CODE, whole: true }],
    checks: [],
    readFile: () => CODE,
    previous: [{ n: 1, status: 'pass', file: 'src/skin.js' }, { n: 2, status: 'pass', file: 'src/skin.js' }],
    changed: ['src/skin.js'],
  });
  assert.equal(out.items[1].status, 'fail');
  assert.equal(out.items[1].proven, true);
});

test('computeVerdict: proven checker fail blocks the item; unproven fail does not', () => {
  const c = makeCard();
  const shown = [{ path: 'src/skin.js', text: CODE, whole: true }];
  const proven = ck.judge({
    reply: reply([{ n: 1, status: 'fail', file: 'src/skin.js', line: 0, quote: 'return profile.skinUrl || defaultSkin();', output: '', missing: false, note: 'не берёт скин' }]),
    card: c, shown, checks: [], readFile: () => CODE,
  });
  const v1 = card.computeVerdict(c, proven.items, { sideEffects: proven.sideEffects });
  assert.equal(v1.items[0].status, 'disputed'); // no code check of the item: a proven FAIL is disputed, not accepted
  assert.equal(v1.accepted, false);

  const unproven = ck.judge({
    reply: reply([{ n: 1, status: 'fail', file: 'src/skin.js', line: 0, quote: 'выдуманная строка кода', output: '', missing: false, note: 'плохо' }]),
    card: c, shown, checks: [], readFile: () => CODE,
  });
  const v2 = card.computeVerdict(c, unproven.items, { sideEffects: unproven.sideEffects });
  assert.notEqual(v2.items[0].status, 'failed');
});

test('judge: pass with proof and card-level verdict through computeVerdict', () => {
  const c = makeCard();
  const shown = [{ path: 'src/skin.js', text: CODE, whole: true }];
  const out = ck.judge({
    reply: reply([
      { n: 1, status: 'pass', file: 'src/skin.js', line: 0, quote: 'return profile.skinUrl || defaultSkin();', output: '', missing: false, note: '' },
      { n: 2, status: 'pass', file: 'src/skin.js', line: 0, quote: 'вот такой строки нет совсем', output: '', missing: false, note: '' },
    ]),
    card: c, shown, checks: [], readFile: () => CODE,
  });
  assert.equal(out.items[0].proven, true);
  assert.equal(out.items[1].proven, false);
  const v = card.computeVerdict(c, out.items);
  assert.equal(v.items[0].status, 'done');
  assert.equal(v.items[1].status, 'unchecked');
});

test('CHECKER_SYSTEM is English and names the reply form', () => {
  assert.ok(ck.CHECKER_SYSTEM.includes('"items"'));
  assert.ok(ck.CHECKER_SYSTEM.includes('"broken"'));
  assert.ok(ck.CHECKER_SYSTEM.startsWith('You are a checker'));
});

test('parseCheckerReply: fence and text around the JSON are cut (audit.parseItems)', () => {
  const r = ck.parseCheckerReply('Вот ответ:\n```json\n' + reply([{ n: 1, status: 'pass', file: 'src/skin.js', line: 0, quote: 'return profile.skinUrl || defaultSkin();' }]) + '\n```\nготово');
  assert.deepEqual(r.items.map((x) => [x.n, x.status]), [[1, 'pass']]);
  assert.equal(r.broken.length, 0);
});

test('parseCheckerReply: reply cut in the middle keeps the whole items', () => {
  const cut = '{"items":[{"n":1,"status":"pass","file":"src/skin.js","line":0,"quote":"function loadSkin(profile)"},{"n":2,"status":"fa';
  const r = ck.parseCheckerReply(cut);
  assert.deepEqual(r.items.map((x) => [x.n, x.status]), [[1, 'pass']]);
  assert.deepEqual(r.broken, []);
});

test('parseCheckerReply: bare array of items is read', () => {
  const r = ck.parseCheckerReply('[{"n":1,"status":"fail","file":"src/skin.js","quote":"function loadSkin(profile)"}]');
  assert.deepEqual(r.items.map((x) => [x.n, x.status]), [[1, 'fail']]);
});

test('parseCheckerReply: broken cut in the middle keeps the whole entries', () => {
  const cut = '{"items":[{"n":1,"status":"pass"}],"broken":[{"file":"b.js","line":1,"quote":"y z","note":"n"},{"file":"c.js","li';
  const r = ck.parseCheckerReply(cut);
  assert.equal(r.items.length, 1);
  assert.deepEqual(r.broken.map((b) => [b.file, b.line, b.quote]), [['b.js', 1, 'y z']]);
});

const SKIN_FAIL = { n: 1, status: 'fail', file: 'src/skin.js', proven: true, evidence: 'src/skin.js:2 return profile.skinUrl || defaultSkin();' };
const SKIN_PASS_FAKE = { n: 1, status: 'pass', file: 'src/skin.js', line: 0, quote: 'вот такой строки нет совсем', output: '', missing: false, note: '' };

const repeatRun = (answer, changed) => ck.judge({
  reply: reply(answer ? [answer] : []),
  card: makeCard(),
  shown: [{ path: 'src/skin.js', text: CODE, whole: true }],
  checks: [],
  readFile: () => CODE,
  previous: [SKIN_FAIL],
  changed,
});

test('judge repeat: unchanged file, silent checker -> proven fail stays, card not accepted', () => {
  const out = repeatRun(null, []);
  assert.equal(out.items[0].status, 'fail');
  assert.equal(out.items[0].proven, true);
  const v = card.computeVerdict(makeCard(), out.items, { sideEffects: out.sideEffects });
  assert.equal(v.items[0].status, 'disputed');
  assert.equal(v.accepted, false);
});

test('judge repeat: unchanged file, proven pass beats the old fail', () => {
  const out = repeatRun({ n: 1, status: 'pass', file: 'src/skin.js', line: 0, quote: 'return profile.skinUrl || defaultSkin();', output: '', missing: false, note: '' }, []);
  assert.equal(out.items[0].status, 'pass');
  assert.equal(out.items[0].proven, true);
});

test('judge repeat: unchanged file, unproven pass or unclear does not clear the old fail', () => {
  const unprovenPass = repeatRun(SKIN_PASS_FAKE, []);
  assert.deepEqual([unprovenPass.items[0].status, unprovenPass.items[0].proven], ['fail', true]);
  const unclear = repeatRun({ n: 1, status: 'unclear', file: 'src/skin.js', note: 'не видно' }, []);
  assert.deepEqual([unclear.items[0].status, unclear.items[0].proven], ['fail', true]);
  const v = card.computeVerdict(makeCard(), unclear.items, { sideEffects: unclear.sideEffects });
  assert.equal(v.accepted, false);
});

test('judge repeat: changed file, silent checker -> unclear, card not accepted', () => {
  const out = repeatRun(null, ['src/skin.js']);
  assert.equal(out.items[0].status, 'unclear');
  assert.equal(out.items[0].proven, false);
  const v = card.computeVerdict(makeCard(), out.items, { sideEffects: out.sideEffects });
  assert.equal(v.accepted, false);
});

test('judge repeat: changed file takes the new answer, pass or fail', () => {
  const passed = repeatRun({ n: 1, status: 'pass', file: 'src/skin.js', line: 0, quote: 'return profile.skinUrl || defaultSkin();', output: '', missing: false, note: '' }, ['src/skin.js']);
  assert.equal(passed.items[0].status, 'pass');
  assert.equal(passed.items[0].proven, true);
  const failed = repeatRun({ n: 1, status: 'fail', file: 'src/skin.js', line: 0, quote: 'function loadSkin(profile)', output: '', missing: false, note: 'нет' }, ['src/skin.js']);
  assert.equal(failed.items[0].status, 'fail');
  assert.equal(failed.items[0].proven, true);
});
