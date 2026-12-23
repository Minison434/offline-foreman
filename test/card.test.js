const test = require('node:test');
const assert = require('node:assert/strict');
const card = require('../src/main/card');

const NOW = new Date('2026-12-22T10:00:00.000Z');
const RAND = () => 0.5;
const make = (fields, opts = {}) => card.createCard({
  owner_words: 'Поправь скин и проверь тестами.',
  goal: 'Скин подтягивается из профиля.',
  kind: 'fix',
  test_command: 'npm test',
  items: [{ text: 'скин', quote: 'Поправь скин', check: { type: 'test', value: '' } }],
  ...fields,
}, { now: NOW, rand: RAND, ...opts });

const fieldsOf = (r) => r.errors.map((e) => e.field);

test('createCard: defaults, id shape, kind fallback, role, judge extra test rule', () => {
  const c = make({});
  assert.match(c.id, /^c[0-9a-z]+[0-9a-z]{4}$/);
  assert.equal(c.round, 1);
  assert.equal(c.status, 'new');
  assert.equal(c.result, null);
  assert.equal(c.verdict, null);
  assert.equal(c.createdAt, NOW.toISOString());
  assert.equal(c.items[0].n, 1);
  assert.equal(c.items[0].status, 'open');
  assert.equal(c.items[0].evidence, '');
  assert.equal(c.role, 'general');
  assert.equal(make({ kind: 'nonsense' }).kind, 'feature');
  assert.equal(make({ kind: 'feature' }, { agentOn: true }).role, 'agent');
  assert.equal(make({ kind: 'research' }, { agentOn: true }).role, 'agent');
  assert.equal(make({ kind: 'text' }, { agentOn: true }).role, 'general');
  const judged = make({ items: [{ text: 't', quote: 'q', check: { type: 'judge', value: 'looks ok?' } }] });
  assert.deepEqual(judged.items[0].extra_checks, [{ type: 'test', value: '' }]);
  const noTests = make({ test_command: '', items: [{ text: 't', quote: 'q', check: { type: 'judge', value: 'x' } }] });
  assert.deepEqual(noTests.items[0].extra_checks, []);
});

test('createCard: owner_words kept byte for byte, arguments not mutated', () => {
  const words = 'Строка\twith  spaces\nи строка 2 ✓';
  const fields = { owner_words: words, items: [{ text: 't', quote: 'q', check: { type: 'file', value: 'a.txt' } }] };
  const snapshot = JSON.stringify(fields);
  const c = make(fields);
  assert.equal(c.owner_words, words);
  assert.equal(JSON.stringify(fields), snapshot);
  c.items[0].check.value = 'changed';
  assert.equal(fields.items[0].check.value, 'a.txt');
});

test('validateCard: a good card passes', () => {
  const r = card.validateCard(make({}));
  assert.deepEqual(r, { ok: true, errors: [] });
});

test('validateCard: bad card is rejected with field names', () => {
  const bad = make({});
  bad.id = 'x';
  bad.owner_words = '   ';
  bad.goal = 'none.';
  bad.kind = 'magic';
  bad.round = 9;
  bad.items[0].quote = '';
  const r = card.validateCard(bad);
  assert.equal(r.ok, false);
  const f = fieldsOf(r);
  for (const want of ['id', 'owner_words', 'goal', 'kind', 'round', 'items[0].quote']) assert.ok(f.includes(want), `missing ${want} in ${f}`);
});

test('validateCard: check values by type, with field paths', () => {
  const items = [
    { n: 1, text: 'a', quote: 'a', check: { type: 'grep', value: { path: 'x.js', pattern: 'y', expect: 'maybe' } } },
    { n: 2, text: 'b', quote: 'b', check: { type: 'diff', value: { only: [] } } },
    { n: 3, text: 'c', quote: 'c', check: { type: 'cmd', value: '' } },
    { n: 3, text: 'd', quote: 'd', check: { type: 'unknown', value: 'z' } },
  ];
  const r = card.validateCard(make({ items }));
  const f = fieldsOf(r);
  assert.ok(f.includes('items[0].check.value.expect'));
  assert.ok(f.includes('items[1].check.value.only'));
  assert.ok(f.includes('items[2].check.value'));
  assert.ok(f.includes('items[3].n'), 'duplicate n');
  assert.ok(f.includes('items[3].check.type'));
});

test('validateCard: good grep, diff and owner values pass; never throws on junk', () => {
  const items = [
    { n: 1, text: 'a', quote: 'a', check: { type: 'grep', value: { path: 'x.js', pattern: 'y', expect: 'absent' } } },
    { n: 2, text: 'b', quote: 'b', check: { type: 'diff', value: { untouched: ['a/'] } } },
    { n: 3, text: 'c', quote: 'c', check: { type: 'owner' } },
  ];
  assert.equal(card.validateCard(make({ items })).ok, true);
  for (const junk of [null, 5, 'str', undefined, [], {}]) {
    const r = card.validateCard(junk);
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.errors));
  }
});

test('render: same start for one role, byte-identical on repeat, checker hides excluded and budget', () => {
  // createCard starts every card at round 1; the loop moves it to round 2 on a return
  const a = { ...make({ excluded: ['old try'], budget: { minutes: 5, steps: 9 }, paths: ['src/a.js'] }), round: 2 };
  const b = make({ goal: 'Другая цель.', owner_words: 'Другие слова владельца.', excluded: ['x'] }, { now: new Date('2027-01-01T00:00:00Z'), rand: () => 0.1 });
  const ta = card.render(a, 'executor');
  const tb = card.render(b, 'executor');
  const header = ta.split('\n\n')[0];
  assert.equal(tb.split('\n\n')[0], header);
  assert.equal(card.render(a, 'executor'), ta);
  assert.ok(ta.includes('old try'));
  assert.ok(ta.includes('PREVIOUS ATTEMPT FAILED (round 1). Your earlier edits are still in the files. Fix exactly these:'));
  assert.ok(!ta.includes('excluded:'), 'the reasons are under their own title');
  assert.ok(!ta.includes('minutes'), 'no budget section');
  const checker = card.render(a, 'checker');
  assert.ok(!checker.includes('old try'));
  assert.ok(!checker.includes('minutes'));
  assert.notEqual(checker.split('\n\n')[0], header);
  assert.throws(() => card.render(a, 'boss'), /unknown role/);
});

test('render: sections keep fixed order and owner_words verbatim', () => {
  const words = 'Слова\n  владельца  как есть';
  const t = card.render(make({ owner_words: words, paths: ['p/q'], assumptions: ['решил так'] }), 'executor');
  const at = (s) => t.indexOf(s);
  assert.ok(at(words) > 0);
  assert.ok(at('owner_words:') < at('kind:'));
  assert.ok(at('kind:') < at('goal:'));
  assert.ok(at('goal:') < at('items:'));
  assert.ok(at('items:') < at('paths:'));
  assert.ok(at('paths:') < at('test_command:'));
  assert.ok(at('test_command:') < at('assumptions:'));
  assert.ok(!t.includes('excluded:'), 'empty section omitted');
});

test('applyResult: trims report, cleans checks, keeps null ok, no mutation', () => {
  const c = make({ role: 'agent' });
  const before = JSON.stringify(c);
  const next = card.applyResult(c, {
    report: 'r'.repeat(2500),
    files_changed: ['a.js', 'a.js', '', 'b.js'],
    checks: [
      { n: 1, type: 'test', ok: true, tail: 'x'.repeat(500) },
      { n: 2, type: 'cmd', ok: null, tail: '' },
      { n: 'bad', type: 'test', ok: true },
      { n: 3, type: 'evil', ok: true, tail: 'z' },
    ],
    seconds: 12,
    junk: 'drop me',
  });
  assert.equal(JSON.stringify(c), before);
  assert.equal(next.result.report.length, 2000);
  assert.deepEqual(next.result.files_changed, ['a.js', 'b.js']);
  assert.equal(next.result.checks.length, 2);
  assert.equal(next.result.checks[0].tail.length, 400);
  assert.equal(next.result.checks[1].ok, null);
  assert.equal(next.result.seconds, 12);
  assert.equal(next.result.junk, undefined);
});

test('computeVerdict: a failing check gives failed by code, with its tail', () => {
  const c = card.applyResult(make({}), { checks: [{ n: 1, type: 'test', ok: false, tail: 'boom' }] });
  const v = card.computeVerdict(c);
  assert.equal(v.items[0].status, 'failed');
  assert.equal(v.items[0].by, 'code');
  assert.equal(v.items[0].evidence, 'boom');
  assert.equal(v.accepted, false);
});

test('computeVerdict: owner item is always unchecked, by none', () => {
  const c = make({ items: [{ text: 'глянь', quote: 'глянь', check: { type: 'owner', value: 'главная на телефоне' } }] });
  const v = card.computeVerdict(card.applyResult(c, { checks: [] }), [{ n: 1, status: 'pass', evidence: 'ok', proven: true }]);
  assert.deepEqual(v.items[0], { n: 1, status: 'unchecked', by: 'none', evidence: '' });
  assert.equal(v.accepted, true, 'all items owner: accepted by spec');
});

test('computeVerdict: checker FAIL without proof changes nothing; a test with its own proof and changed files is done', () => {
  const c = card.applyResult(make({}), { files_changed: ['src/a.js'], checks: [{ n: 1, type: 'test', ok: true, tail: 'ok', proof: true }] });
  const v = card.computeVerdict(c, [{ n: 1, status: 'fail', evidence: 'looks wrong', proven: false }]);
  assert.equal(v.items[0].status, 'done');
  assert.equal(v.items[0].by, 'code');
  assert.equal(v.accepted, true);
});

test('computeVerdict: a proven checker FAIL against green code checks is disputed: files stay, not accepted', () => {
  const c = card.applyResult(make({}), { checks: [{ n: 1, type: 'test', ok: true, tail: 'ok' }] });
  const v = card.computeVerdict(c, [{ n: 1, status: 'fail', evidence: 'skin not drawn', proven: true }]);
  assert.equal(v.items[0].status, 'disputed');
  assert.equal(v.items[0].by, 'checker');
  assert.equal(v.items[0].evidence, 'skin not drawn');
  assert.equal(v.accepted, false);
});

test('computeVerdict: red general test: the item is not done, not accepted, test name in blockers', () => {
  const c = card.applyResult(make({}), { files_changed: ['src/a.js'], checks: [
    { n: 1, type: 'test', ok: true, tail: 'ok', proof: true },
    { n: 0, type: 'test', ok: false, name: 'login.test.js', tail: 'AssertionError' },
  ] });
  const v = card.computeVerdict(c);
  assert.equal(v.items[0].status, 'unchecked'); // the tests are red: nothing is done
  assert.equal(v.accepted, false);
  assert.equal(v.blockers.length, 1);
  assert.ok(v.blockers[0].includes('login.test.js'));
});

test('computeVerdict: zero checks is not accepted', () => {
  const v = card.computeVerdict(card.applyResult(make({}), { checks: [] }));
  assert.equal(v.items[0].status, 'unchecked');
  assert.equal(v.accepted, false);
});

test('computeVerdict: judge with test extra needs the test to pass, with its proof', () => {
  const c = make({ items: [{ text: 't', quote: 'q', check: { type: 'judge', value: 'is it fine' } }] });
  const ok = card.computeVerdict(card.applyResult(c, { files_changed: ['src/a.js'], checks: [{ n: 1, type: 'test', ok: true, tail: 'ok', proof: true }] }));
  assert.equal(ok.items[0].status, 'done');
  assert.equal(ok.items[0].by, 'code');
  const red = card.computeVerdict(card.applyResult(c, { checks: [{ n: 1, type: 'test', ok: false, tail: 'bad' }] }));
  assert.equal(red.items[0].status, 'failed');
  assert.equal(red.items[0].by, 'code');
});

test('computeVerdict: judge-only item done by checker PASS with proof', () => {
  const c = make({ test_command: '', items: [{ text: 't', quote: 'q', check: { type: 'judge', value: 'is it fine' } }] });
  const v = card.computeVerdict(card.applyResult(c, {}), [{ n: 1, status: 'pass', evidence: 'seen in code', proven: true }]);
  assert.equal(v.items[0].status, 'done');
  assert.equal(v.items[0].by, 'checker');
  const unproven = card.computeVerdict(card.applyResult(c, {}), [{ n: 1, status: 'pass', evidence: 'trust me', proven: false }]);
  assert.equal(unproven.items[0].status, 'unchecked');
});

test('applyVerdict: stores verdict and item statuses, returns a new card', () => {
  const c = card.applyResult(make({}), { files_changed: ['src/a.js'], checks: [{ n: 1, type: 'test', ok: true, tail: 'ok', proof: true }] });
  const v = card.computeVerdict(c);
  const next = card.applyVerdict(c, v);
  assert.notEqual(next, c);
  assert.equal(c.items[0].status, 'open');
  assert.equal(next.items[0].status, 'done');
  assert.equal(next.items[0].evidence, 'ok');
  assert.deepEqual(next.verdict, v);
});

test('finalLines: no done wording without a code or checker proof', () => {
  const c = make({ items: [
    { text: 'a', quote: 'Поправь скин', check: { type: 'test', value: '' } },
    { text: 'b', quote: 'Сделай кнопку', check: { type: 'judge', value: 'x' } },
  ] });
  const withStatus = { ...c, status: 'new', items: c.items.map((it) => ({ ...it, status: 'done' })) };
  const lines = card.finalLines([withStatus]);
  assert.equal(lines[0], 'Сделано 0 из 2.');
  for (const l of lines.slice(1, 3)) assert.ok(!l.includes('сделано'), l);
});

test('finalLines: test-proven item gets test wording, failed and owner lines', () => {
  const base = card.applyResult(make({ items: [
    { text: 'a', quote: 'Поправь скин', check: { type: 'test', value: '' } },
    { text: 'b', quote: 'Сделай кнопку', check: { type: 'test', value: '' } },
    { text: 'c', quote: 'Глянь шапку', check: { type: 'owner', value: 'главная на телефоне' } },
  ] }), { files_changed: ['src/a.js'], checks: [
    { n: 1, type: 'test', ok: true, tail: 'ok', proof: true },
    { n: 2, type: 'test', ok: false, tail: 'fail here' },
  ] });
  // the tests were green at the start of the card: only then the "green before too" wording is right
  base.roll = { ...(base.roll || {}), baseline: true };
  const c = card.applyVerdict(base, card.computeVerdict(base));
  const lines = card.finalLines([c]);
  // three items: a test proves an item only with a card of one item, so item 1 is not done by its test
  assert.equal(lines[0], 'Сделано 0 из 3.');
  assert.ok(lines[1].includes('тесты и раньше были зелёными, посмотри сам'), lines[1]);
  assert.ok(lines[2].includes('не сделал: fail here'));
  assert.ok(lines[3].includes('не проверено, посмотри сам: главная на телефоне'));
  assert.ok(lines.some((l) => l.startsWith('Не принято:')) === false);
});

test('finalLines: a proven item next to a failed one keeps its wording; the failed one says why', () => {
  const base = card.applyResult(make({ items: [
    { text: 'a', quote: 'Поправь скин', check: { type: 'test', value: '' } },
    { text: 'b', quote: 'Сделай кнопку', check: { type: 'test', value: '' } },
  ] }), { files_changed: ['src/a.js'], checks: [
    { n: 1, type: 'test', ok: true, tail: 'ok', proof: true },
    { n: 2, type: 'test', ok: false, tail: 'red' },
  ] });
  // item 1 is proven by the checker (its line is in the changed a.js); item 2 failed by its test
  const c = card.applyVerdict(base, card.computeVerdict(base, [{ n: 1, status: 'pass', file: 'src/a.js', evidence: 'src/a.js:1 x', proven: true }]));
  const lines = card.finalLines([c]);
  assert.ok(lines[1].includes('проверено чтением'), lines[1]);
  assert.ok(lines[2].includes('не сделал: red'));
  assert.equal(lines.some((l) => l.startsWith('Не принято:')), false);
});

test('finalLines: assumptions and changed files lines, quote cut to 120', () => {
  const long = 'q'.repeat(300);
  const base = card.applyResult(make({ assumptions: ['шапка = сайт', 'без вопроса'], items: [{ text: 'a', quote: long, check: { type: 'file', value: 'a.txt' } }] }), { files_changed: ['site/a.js'], checks: [{ n: 1, type: 'file', ok: true, tail: '' }] });
  const c = card.applyVerdict(base, card.computeVerdict(base));
  const lines = card.finalLines([c]);
  assert.ok(lines[1].startsWith('1. ' + 'q'.repeat(120) + ': '));
  assert.ok(lines.includes('Решил сам: шапка = сайт; без вопроса'));
  assert.ok(lines.includes('Что менял: site/a.js'));
});

test('finalLines: three languages, other names fall back to English', () => {
  const c = make({});
  assert.match(card.finalLines([c], { language: 'Russian' })[0], /^Сделано 0 из 1\.$/);
  assert.match(card.finalLines([c], { language: 'Ukrainian' })[0], /^Зроблено 0 з 1\.$/);
  assert.match(card.finalLines([c], { language: 'English' })[0], /^Done 0 of 1\.$/);
  assert.match(card.finalLines([c], { language: 'Klingon' })[0], /^Done 0 of 1\.$/);
  assert.match(card.finalLines([c])[0], /^Сделано/);
  assert.equal(card.finalLines([c], { language: 'English' })[1], '1. Поправь скин: not started');
});
