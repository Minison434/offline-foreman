const test = require('node:test');
const assert = require('node:assert/strict');
const card = require('../src/main/card');
const cc = require('../src/main/cardcheck');

const NOW = new Date('2026-12-22T10:00:00.000Z');
const RAND = () => 0.5;

const make = (fields) => card.createCard({ owner_words: 'Поправь скин.', goal: 'Скин подтягивается.', kind: 'fix', ...fields }, { now: NOW, rand: RAND });

// Deps with working defaults; override any of them.
const deps = (o = {}) => ({
  runTest: async () => ({ ok: true, output: 'all green' }),
  runCmd: async () => ({ ok: true, output: 'cmd output line' }),
  readFile: async () => 'file text',
  listChanged: async () => [],
  ...o,
});

const byN = (checks, n) => checks.filter((c) => c.n === n);

test('file check: present -> true, missing or blank -> false, unsafe path -> null and not read', async () => {
  const c = make({ items: [
    { text: 'a', quote: 'a file', check: { type: 'file', value: 'src/a.js' } },
    { text: 'b', quote: 'b file', check: { type: 'file', value: 'src/none.js' } },
    { text: 'c', quote: 'c file', check: { type: 'file', value: 'src/blank.js' } },
    { text: 'd', quote: 'd file', check: { type: 'file', value: '../outside.js' } },
  ] });
  const files = { 'src/a.js': 'code', 'src/blank.js': '   \n' };
  const reads = [];
  const r = await cc.runChecks(c, deps({ readFile: async (p) => { reads.push(p); return files[p] ?? null; } }));
  assert.equal(byN(r.checks, 1)[0].ok, true);
  assert.equal(byN(r.checks, 2)[0].ok, false);
  assert.equal(byN(r.checks, 3)[0].ok, false);
  assert.equal(byN(r.checks, 4)[0].ok, null);
  assert.equal(reads.includes('../outside.js'), false);
});

test('cmd check: ok -> true/false, denied, throw, missing dep -> null', async () => {
  const c = make({ items: [
    { text: 'a', quote: 'cmd a', check: { type: 'cmd', value: 'lint' } },
    { text: 'b', quote: 'cmd b', check: { type: 'cmd', value: 'build' } },
    { text: 'c', quote: 'cmd c', check: { type: 'cmd', value: 'deny' } },
    { text: 'd', quote: 'cmd d', check: { type: 'cmd', value: 'boom' } },
  ] });
  const r = await cc.runChecks(c, deps({ runCmd: async (cmd) => {
    if (cmd === 'lint') return { ok: true, output: 'fine' };
    if (cmd === 'build') return { ok: false, output: 'error TS2304' };
    if (cmd === 'deny') return { ok: false, denied: true, output: '' };
    throw new Error('spawn failed');
  } }));
  assert.equal(byN(r.checks, 1)[0].ok, true);
  assert.equal(byN(r.checks, 2)[0].ok, false);
  assert.equal(byN(r.checks, 2)[0].tail, 'error TS2304');
  assert.equal(byN(r.checks, 3)[0].ok, null);
  assert.equal(byN(r.checks, 4)[0].ok, null);
  const none = await cc.runChecks(make({ items: [{ text: 'a', quote: 'cmd a', check: { type: 'cmd', value: 'lint' } }] }), {});
  assert.equal(none.checks[0].ok, null);
});

test('grep check: present and absent, missing file gives false for present and null for absent', async () => {
  const c = make({ items: [
    { text: 'a', quote: 'grep a', check: { type: 'grep', value: { path: 'src/a.js', pattern: 'skinUrl', expect: 'present' } } },
    { text: 'b', quote: 'grep b', check: { type: 'grep', value: { path: 'src/a.js', pattern: 'oldSkin', expect: 'absent' } } },
    { text: 'c', quote: 'grep c', check: { type: 'grep', value: { path: 'src/none.js', pattern: 'x', expect: 'present' } } },
    { text: 'd', quote: 'grep d', check: { type: 'grep', value: { path: 'src/none.js', pattern: 'x', expect: 'absent' } } },
    { text: 'e', quote: 'grep e', check: { type: 'grep', value: { path: 'src/a.js', pattern: '([', expect: 'present' } } },
  ] });
  const r = await cc.runChecks(c, deps({ readFile: async (p) => (p === 'src/a.js' ? 'const skinUrl = 1;' : null) }));
  assert.equal(byN(r.checks, 1)[0].ok, true);
  assert.equal(byN(r.checks, 2)[0].ok, true);
  assert.equal(byN(r.checks, 3)[0].ok, false);
  assert.equal(byN(r.checks, 4)[0].ok, null);
  assert.equal(byN(r.checks, 5)[0].ok, null);
});

test('diff check: only and untouched against the changed list, both or neither -> null', async () => {
  const changed = [{ path: 'src/main/skin.js', status: 'modified' }];
  const c = make({ items: [
    { text: 'a', quote: 'diff a', check: { type: 'diff', value: { only: ['src/main'] } } },
    { text: 'b', quote: 'diff b', check: { type: 'diff', value: { only: ['src/other.js'] } } },
    { text: 'c', quote: 'diff c', check: { type: 'diff', value: { untouched: ['src/main/skin.js'] } } },
    { text: 'd', quote: 'diff d', check: { type: 'diff', value: { untouched: ['src/x'] } } },
    { text: 'e', quote: 'diff e', check: { type: 'diff', value: { only: ['a'], untouched: ['b'] } } },
  ] });
  const r = await cc.runChecks(c, deps({ listChanged: async () => changed }));
  assert.equal(byN(r.checks, 1)[0].ok, true);
  assert.equal(byN(r.checks, 2)[0].ok, false);
  assert.equal(byN(r.checks, 3)[0].ok, false);
  assert.equal(byN(r.checks, 4)[0].ok, true);
  assert.equal(byN(r.checks, 5)[0].ok, null);
});

test('project tests run once and are reused by every test check and by the card test command', async () => {
  let calls = 0;
  const c = make({ test_command: 'npm test', items: [
    { text: 'a', quote: 'test a', check: { type: 'test', value: '' } },
    { text: 'b', quote: 'test b', check: { type: 'test', value: '' } },
    { text: 'c', quote: 'test c', check: { type: 'test' } },
  ] });
  const r = await cc.runChecks(c, deps({ runTest: async () => { calls += 1; return { ok: true, output: 'ok' }; } }));
  assert.equal(calls, 1);
  assert.equal(r.checks.filter((x) => x.n === 0 && x.type === 'test').length, 1);
  assert.equal(byN(r.checks, 2)[0].ok, true);
});

test('red project tests: n:0 test record with the failed names, and the card is not accepted', async () => {
  const c = make({ test_command: 'npm test', items: [{ text: 'skin', quote: 'Поправь скин', check: { type: 'test', value: '' } }] });
  const out = '# Subtest\nnot ok 1 - skin loads from profile\nnot ok 2 - other # TODO later\n';
  const r = await cc.runChecks(c, deps({ runTest: async () => ({ ok: false, output: out }) }));
  const rec = r.checks.find((x) => x.n === 0);
  assert.equal(rec.type, 'test');
  assert.equal(rec.ok, false);
  assert.equal(rec.name, 'skin loads from profile');
  const v = card.computeVerdict(card.applyResult(c, { checks: r.checks }));
  assert.equal(v.accepted, false);
  assert.ok(v.blockers.some((b) => b.includes('skin loads from profile')));
});

test('green test with its own proof and a changed file is accepted through computeVerdict', async () => {
  const c = make({ test_command: 'npm test', items: [
    { text: 'skin', quote: 'Поправь скин', check: { type: 'test', value: '' } },
  ] });
  const r = await cc.runChecks(c, deps({
    listChanged: async () => [{ path: 'src/skin.js', status: 'modified' }, { path: 'test/skin.test.js', status: 'added' }],
    runTestFile: async () => ({ ok: true, output: 'ok' }),
    runTestOnOrig: async () => ({ ok: false, output: 'not ok 1 - skin' }),
  }));
  const v = card.computeVerdict(card.applyResult(c, { files_changed: r.files_changed, checks: r.checks }));
  assert.equal(v.accepted, true);
  assert.deepEqual(v.items.map((x) => x.status), ['done']);
});

test('green test without a proof: not done, the file item without a checker proof is not done either', async () => {
  const c = make({ test_command: 'npm test', items: [
    { text: 'skin', quote: 'Поправь скин', check: { type: 'test', value: '' } },
    { text: 'file', quote: 'Скин подтягивается', check: { type: 'file', value: 'src/skin.js' } },
  ] });
  const r = await cc.runChecks(c, deps({ readFile: async () => 'skin code', listChanged: async () => [{ path: 'src/skin.js', status: 'modified' }] }));
  const v = card.computeVerdict(card.applyResult(c, { files_changed: r.files_changed, checks: r.checks }));
  assert.equal(v.accepted, false);
  assert.deepEqual(v.items.map((x) => x.status), ['unchecked', 'unchecked']);
  assert.equal(v.items[0].reason, 'no_proof');
});

test('proof: a new test red on the original and green now marks the item test check', async () => {
  const c = make({ test_command: 'npm test', items: [{ text: 'skin', quote: 'Поправь скин', check: { type: 'test', value: '' } }] });
  const r = await cc.runChecks(c, deps({
    listChanged: async () => [{ path: 'test/skin.test.js', status: 'added' }],
    runTestFile: async () => ({ ok: true, output: 'ok' }),
    runTestOnOrig: async () => ({ ok: false, output: 'not ok 1 - skin' }),
  }));
  assert.equal(byN(r.checks, 1)[0].proof, true);
});

test('do_not_touch: a changed file equal to the entry or inside it is a failure; phrases match nothing', async () => {
  const c = make({ do_not_touch: ['src/main/secret', 'не трогать тесты'], items: [
    { text: 'skin', quote: 'Поправь скин', check: { type: 'file', value: 'src/main/skin.js' } },
  ] });
  const r = await cc.runChecks(c, deps({ listChanged: async () => [
    { path: 'src/main/secret/key.js', status: 'modified' },
    { path: 'src/main/skin.js', status: 'modified' },
  ] }));
  const hits = r.checks.filter((x) => x.n === 0 && x.name === 'do_not_touch');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].ok, false);
  assert.equal(hits[0].type, 'diff');
  assert.equal(hits[0].tail, 'src/main/secret/key.js');
  const v = card.computeVerdict(card.applyResult(c, { checks: r.checks }));
  assert.equal(v.accepted, false);
});

test('do_not_touch also catches a deleted file', async () => {
  const c = make({ do_not_touch: ['src/keep.js'], items: [{ text: 'a', quote: 'вот так', check: { type: 'file', value: 'src/a.js' } }] });
  const r = await cc.runChecks(c, deps({ listChanged: async () => [{ path: 'src/keep.js', status: 'deleted' }] }));
  assert.ok(r.checks.some((x) => x.n === 0 && x.name === 'do_not_touch' && x.ok === false));
});

test('deleted test file: n:0 test record, name is the path, tail says it was deleted', async () => {
  const c = make({ items: [{ text: 'a', quote: 'вот так', check: { type: 'file', value: 'src/a.js' } }] });
  const r = await cc.runChecks(c, deps({ listChanged: async () => [{ path: 'test/old.test.js', status: 'deleted' }] }));
  const rec = r.checks.find((x) => x.n === 0);
  assert.deepEqual({ n: rec.n, type: rec.type, ok: rec.ok, name: rec.name, tail: rec.tail }, {
    n: 0, type: 'test', ok: false, name: 'test/old.test.js', tail: 'тест удалён',
  });
  assert.deepEqual(r.tests_added, []);
});

test('changed file that cannot be read gives n:0 file record', async () => {
  const c = make({ items: [{ text: 'a', quote: 'вот так', check: { type: 'file', value: 'src/a.js' } }] });
  const r = await cc.runChecks(c, deps({ listChanged: async () => [{ path: 'src/b.js', status: 'modified' }], readFile: async () => null }));
  const rec = r.checks.find((x) => x.n === 0);
  assert.equal(rec.type, 'file');
  assert.equal(rec.ok, false);
  assert.equal(rec.name, 'src/b.js');
});

test('new test file red on current code: n:0 false with the file and the failed names', async () => {
  const c = make({ items: [{ text: 'a', quote: 'вот так', check: { type: 'file', value: 'src/a.js' } }] });
  const r = await cc.runChecks(c, deps({
    listChanged: async () => [{ path: 'test/skin.test.js', status: 'added' }],
    runTestFile: async () => ({ ok: false, output: 'test one ... FAILED\n' }),
    runTestOnOrig: async () => ({ ok: false, output: 'fails there too' }),
  }));
  assert.deepEqual(r.tests_added, ['test/skin.test.js']);
  const rec = r.checks.find((x) => x.n === 0);
  assert.equal(rec.ok, false);
  assert.equal(rec.name, 'test/skin.test.js: one');
});

test('test that is green on the original copy proves nothing: item test check becomes null', async () => {
  const c = make({ test_command: 'npm test', items: [{ text: 'skin', quote: 'Поправь скин', check: { type: 'test', value: '' } }] });
  const r = await cc.runChecks(c, deps({
    listChanged: async () => [{ path: 'test/skin.test.js', status: 'added' }],
    runTestFile: async () => ({ ok: true, output: 'ok' }),
    runTestOnOrig: async () => ({ ok: true, output: 'ok' }),
  }));
  const rec = byN(r.checks, 1)[0];
  assert.equal(rec.ok, null);
  assert.equal(rec.tail, 'тест ничего не доказывает: test/skin.test.js');
  const v = card.computeVerdict(card.applyResult(c, { checks: r.checks }));
  assert.equal(v.accepted, false);
});

test('orig run not possible for anyone: item test check keeps its result', async () => {
  const c = make({ items: [{ text: 'skin', quote: 'Поправь скин', check: { type: 'test', value: '' } }] });
  const r = await cc.runChecks(c, deps({
    listChanged: async () => [{ path: 'test/skin.test.js', status: 'added' }],
    runTestFile: async () => ({ ok: true, output: 'ok' }),
    runTestOnOrig: async () => ({ ok: true, ran: false, output: '' }),
  }));
  assert.equal(byN(r.checks, 1)[0].ok, true);
});

test('a throwing runTest is a null test check, never a false one', async () => {
  const c = make({ items: [{ text: 'skin', quote: 'Поправь скин', check: { type: 'test', value: '' } }] });
  const r = await cc.runChecks(c, deps({ runTest: async () => { throw new Error('no runner'); } }));
  assert.equal(byN(r.checks, 1)[0].ok, null);
  assert.equal(r.checks.some((x) => x.n === 0 && x.ok === false), false);
});

test('judge and owner checks are not run and give no record', async () => {
  const c = make({ items: [
    { text: 'a', quote: 'вот так', check: { type: 'judge', value: 'вопрос' } },
    { text: 'b', quote: 'вот так', check: { type: 'owner', value: 'посмотри' } },
  ] });
  const r = await cc.runChecks(c, deps());
  assert.deepEqual(r.checks, []);
});

test('card and its arguments are not changed', async () => {
  const c = make({ test_command: 'npm test', do_not_touch: ['src/x'], items: [{ text: 'skin', quote: 'Поправь скин', check: { type: 'file', value: 'src/a.js' } }] });
  const before = JSON.stringify(c);
  const d = deps({ listChanged: async () => [{ path: 'src/x/a.js', status: 'added' }] });
  await cc.runChecks(c, d);
  assert.equal(JSON.stringify(c), before);
});

test('failedTestNames: TAP, check marks, pytest, rust; TODO and SKIP skipped; at most 5', () => {
  assert.deepEqual(cc.failedTestNames('ok 1 - a\nnot ok 2 - b\nnot ok 3 - c # TODO\nnot ok 4 - d # SKIP x'), ['b']);
  assert.deepEqual(cc.failedTestNames('✖ first (3ms)\n✕ second'), ['first', 'second']);
  assert.deepEqual(cc.failedTestNames('FAILED tests/test_a.py::test_one - AssertionError'), ['tests/test_a.py::test_one']);
  assert.deepEqual(cc.failedTestNames('test parse::works ... FAILED'), ['parse::works']);
  assert.deepEqual(cc.failedTestNames('nothing here'), []);
  const many = Array.from({ length: 8 }, (_, i) => `not ok ${i + 1} - t${i}`).join('\n');
  assert.equal(cc.failedTestNames(many).length, 5);
});

test('normPath and isSafePath', () => {
  assert.equal(cc.normPath('.\\src\\a.js'), 'src/a.js');
  assert.equal(cc.normPath('./src/'), 'src');
  assert.equal(cc.isSafePath('src/a.js'), true);
  assert.equal(cc.isSafePath('../a.js'), false);
  assert.equal(cc.isSafePath('/etc/passwd'), false);
  assert.equal(cc.isSafePath('C:/x'), false);
});

test('ownEdits: a do_not_touch change the executor did not make goes to outside, not a check; its own is still a failure', async () => {
  const c = make({ do_not_touch: ['src/main/secret'], items: [
    { text: 'skin', quote: 'Поправь скин', check: { type: 'file', value: 'src/main/skin.js' } },
  ] });
  const changed = [
    { path: 'src/main/secret/owner.js', status: 'modified' },
    { path: 'src/main/secret/mine.js', status: 'modified' },
  ];
  const r = await cc.runChecks(c, deps({ listChanged: async () => changed, ownEdits: () => ['src/main/secret/mine.js'] }));
  const hits = r.checks.filter((x) => x.n === 0 && x.name === 'do_not_touch');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].tail, 'src/main/secret/mine.js');
  assert.deepEqual(r.outside, ['src/main/secret/owner.js']);
  const quiet = await cc.runChecks(c, deps({ listChanged: async () => changed, ownEdits: () => ['./src/main/secret/owner.js', 'src/main/secret/mine.js'] }));
  assert.deepEqual(quiet.outside, []);
  const none = await cc.runChecks(c, deps({ listChanged: async () => changed }));
  assert.equal(none.checks.filter((x) => x.name === 'do_not_touch').length, 2);
  assert.deepEqual(none.outside, []);
});
