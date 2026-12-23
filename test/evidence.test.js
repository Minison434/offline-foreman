const test = require('node:test');
const assert = require('node:assert');
const ev = require('../src/main/evidence');
const { createGate } = require('../src/main/gate');

const GREEN = async () => ({ ran: true, ok: true, tail: '' });

/** Files of a fake project: path -> text. readText gives '' for a missing file. */
function filesOf(map) {
  return (p) => (Object.prototype.hasOwnProperty.call(map, p) ? map[p] : '');
}

/**
 * Fake accept: reqs = [{id, quote, kind, failing}]. Behaviour/preserve with failing: true fail in runAll.
 * list() gives the same shape as the real acceptance module (status, strikes, reason).
 */
function fakeAccept(reqs) {
  const st = reqs.map((r) => ({ id: r.id, quote: r.quote, kind: r.kind, failing: !!r.failing, status: 'active', strikes: 0, reason: null }));
  const find = (id) => st.find((r) => r.id === id);
  return {
    runAll: async () => {
      const active = st.filter((r) => r.status === 'active' && (r.kind === 'behaviour' || r.kind === 'preserve'));
      const failed = active.filter((r) => r.failing).map((r) => ({ id: r.id, quote: r.quote, output: 'boom' }));
      return { total: active.length, pass: active.length - failed.length, failed, retired: [] };
    },
    strike: (id) => {
      const r = find(id);
      if (!r) return 0;
      r.strikes += 1;
      return r.strikes;
    },
    retire: (id, reason) => {
      const r = find(id);
      if (!r) return;
      r.status = 'retired';
      r.reason = reason;
    },
    list: () => st.map((r) => ({ id: r.id, quote: r.quote, kind: r.kind, status: r.status, strikes: r.strikes, reason: r.reason })),
    script: (id) => (find(id) ? `// test ${id}` : ''),
  };
}

test('asksLikeNeighbors: says yes for "like the neighbours" requests in Russian and English', () => {
  assert.strictEqual(ev.asksLikeNeighbors('сделай как соседние команды'), true);
  assert.strictEqual(ev.asksLikeNeighbors('Сделай в том же стиле, что остальные модули'), true);
  assert.strictEqual(ev.asksLikeNeighbors('оформи по образцу'), true);
  assert.strictEqual(ev.asksLikeNeighbors('добавь хендлер по аналогии'), true);
  assert.strictEqual(ev.asksLikeNeighbors('add the route like the other handlers'), true);
  assert.strictEqual(ev.asksLikeNeighbors('follow the existing style'), true);
  assert.strictEqual(ev.asksLikeNeighbors('write it in the same style as the rest'), true);
  assert.strictEqual(ev.asksLikeNeighbors('the same way the other sorters work'), true);
  assert.strictEqual(ev.asksLikeNeighbors('the same way other commands do it'), true);
  assert.strictEqual(ev.asksLikeNeighbors('the way the existing handlers work'), true);
  assert.strictEqual(ev.asksLikeNeighbors('in the same way the rest of the module does'), true);
});

test('asksLikeNeighbors: a plain task is not a neighbours request', () => {
  assert.strictEqual(ev.asksLikeNeighbors('добавь функцию parseDate, которая возвращает Date'), false);
  assert.strictEqual(ev.asksLikeNeighbors('add a function that returns the sum of two numbers'), false);
  assert.strictEqual(ev.asksLikeNeighbors('the same day the order arrives'), false);
  assert.strictEqual(ev.asksLikeNeighbors('find the way to the exit'), false);
  assert.strictEqual(ev.asksLikeNeighbors(''), false);
  assert.strictEqual(ev.asksLikeNeighbors(null), false);
});

test('verifyRules: a correct quote with a wrong line gets the real line', () => {
  const text = 'const a = 1;\n\nfunction alpha() {\n  return 1;\n}\n';
  const rules = [{ rule: 'alpha naming', quote: 'function alpha() {', file: 'src/a.js', line: 5 }];
  const res = ev.verifyRules(rules, filesOf({ 'src/a.js': text }));
  assert.strictEqual(res.rejected.length, 0);
  assert.strictEqual(res.confirmed.length, 1);
  assert.strictEqual(res.confirmed[0].line, 3);
  assert.strictEqual(res.confirmed[0].file, 'src/a.js');
});

test('verifyRules: a quote that is not in the file is rejected as quote', () => {
  const rules = [{ rule: 'made up', quote: 'this line is not in the file at all', file: 'src/a.js', line: 1 }];
  const res = ev.verifyRules(rules, filesOf({ 'src/a.js': 'const a = 1;\n' }));
  assert.strictEqual(res.confirmed.length, 0);
  assert.strictEqual(res.rejected[0].why, 'quote');
});

test('verifyRules: no file, a parent path and a .hub- path are rejected', () => {
  const rules = [
    { rule: 'r1', quote: 'function alpha() {', file: 'src/none.js', line: 1 },
    { rule: 'r2', quote: 'function alpha() {', file: '../x.js', line: 1 },
    { rule: 'r3', quote: 'function alpha() {', file: '.hub-orig/src/a.js', line: 1 },
  ];
  const res = ev.verifyRules(rules, filesOf({ 'src/a.js': 'function alpha() {\n' }));
  assert.deepStrictEqual(res.rejected.map((r) => r.why), ['file', 'path', 'path']);
});

test('verifyRules: a short quote, a duplicate rule and the cap', () => {
  const text = 'function alpha() {\nfunction beta() {\nfunction gamma() {\n';
  const rules = [
    { rule: 'one', quote: 'function alpha() {', file: 'a.js', line: 1 },
    { rule: 'One', quote: 'function beta() {', file: 'a.js', line: 2 },
    { rule: 'two', quote: 'short', file: 'a.js', line: 1 },
    { rule: 'three', quote: 'function gamma() {', file: 'a.js', line: 3 },
  ];
  const res = ev.verifyRules(rules, filesOf({ 'a.js': text }), { max: 1 });
  assert.strictEqual(res.confirmed.length, 1);
  assert.deepStrictEqual(res.rejected.map((r) => r.why), ['dup', 'quote', 'over']);
});

test('verifyRules: a quote may run over a line end', () => {
  const text = 'const x =\n  alpha(1);\n';
  const res = ev.verifyRules([{ rule: 'wrap', quote: 'const x = alpha(1);', file: 'a.js', line: 1 }], filesOf({ 'a.js': text }));
  assert.strictEqual(res.confirmed.length, 1);
  assert.strictEqual(res.confirmed[0].line, 1);
});

test('parseRules: garbage gives an empty list and never throws', () => {
  assert.deepStrictEqual(ev.parseRules('hello, no json here'), []);
  assert.deepStrictEqual(ev.parseRules(null), []);
  assert.deepStrictEqual(ev.parseRules('{"rules": 5}'), []);
  assert.deepStrictEqual(ev.parseRules('[1, "x", null]'), []);
});

test('parseRules: good items, a non-number line becomes 0, fenced text is read', () => {
  const text = '```json\n{"rules":[{"rule":"name  the\\nfile","quote":"function alpha() {","file":"src/a.js","line":2},{"rule":"x","quote":"y","file":"a.js","line":"3"},{"rule":"","quote":"q","file":"a.js","line":1}]}\n```';
  const out = ev.parseRules(text);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(out[0], { rule: 'name the file', quote: 'function alpha() {', file: 'src/a.js', line: 2 });
  assert.strictEqual(out[1].line, 0);
});

test('mergeRetry: puts the test into the requirement by n, without the reason', () => {
  const kept = [
    { quote: 'A', kind: 'other', test: '', limit: null, reason: 'empty' },
    { quote: 'B', kind: 'other', test: '', limit: null, reason: 'empty' },
    { quote: 'C', kind: 'behaviour', test: 'assert(1)', limit: null },
  ];
  const items = ev.needsTest(kept);
  assert.strictEqual(items.length, 2);
  const text = JSON.stringify({ tests: [
    { n: 1, kind: 'behaviour', test: 'assert.ok(true)' },
    { n: 1, kind: 'preserve', test: 'assert.ok(false)' },
    { n: 2, kind: 'preserve', test: '   ' },
    { n: 9, kind: 'behaviour', test: 'assert.ok(true)' },
  ] });
  const out = ev.mergeRetry(kept, items, text);
  assert.strictEqual(out[0].kind, 'behaviour');
  assert.strictEqual(out[0].test, 'assert.ok(true)');
  assert.ok(!('reason' in out[0]));
  assert.strictEqual(out[1].kind, 'other');
  assert.strictEqual(out[1].reason, 'empty');
  assert.strictEqual(out[2], kept[2]);
  assert.strictEqual(kept[0].kind, 'other', 'kept is not changed');
});

test('mergeRetry: never goes over max testable requirements', () => {
  const kept = [
    { quote: 'A', kind: 'other', test: '', limit: null, reason: 'empty' },
    { quote: 'B', kind: 'other', test: '', limit: null, reason: 'empty' },
    { quote: 'C', kind: 'behaviour', test: 'assert(1)', limit: null },
  ];
  const items = ev.needsTest(kept);
  const text = JSON.stringify({ tests: [
    { n: 1, kind: 'behaviour', test: 'assert.ok(true)' },
    { n: 2, kind: 'behaviour', test: 'assert.ok(true)' },
  ] });
  const out = ev.mergeRetry(kept, items, text, { max: 2 });
  assert.strictEqual(out[0].kind, 'behaviour');
  assert.strictEqual(out[1].kind, 'other');
});

test('mergeRetry: junk answers change nothing', () => {
  const kept = [{ quote: 'A', kind: 'other', test: '', limit: null, reason: 'empty' }];
  const items = ev.needsTest(kept);
  for (const junk of ['', 'not json', '{"tests": "x"}', '{"tests":[{"n":"1","kind":"behaviour","test":"x"}]}', null]) {
    assert.deepStrictEqual(ev.mergeRetry(kept, items, junk), kept);
  }
});

test('parseRules and mergeRetry accept the wrapped answer of the retry too', () => {
  assert.strictEqual(ev.RETRY_SCHEMA.required[0], 'tests');
  assert.strictEqual(ev.EVIDENCE_TOOL.function.name, 'ws_evidence');
  assert.deepStrictEqual(ev.EVIDENCE_TOOL.function.parameters.required, ['id', 'file', 'line']);
});

test('pickRuleFiles: named files, then docs, then by task words; no hidden, modules or lock files', () => {
  const all = ['node_modules/x.md', '.hub-orig/a.js', 'src/a.js', 'README.md', 'docs/guide.md', 'data/cfg.json', 'package-lock.json', 'src/parse_date.js', 'img.png', '.git/config.txt'];
  const got = ev.pickRuleFiles(['src/a.js'], all, 'add parse date helper');
  assert.deepStrictEqual(got, ['src/a.js', 'README.md', 'docs/guide.md', 'src/parse_date.js', 'data/cfg.json']);
});

test('rulesContext: header, numbered lines and the size limits', () => {
  const big = Array.from({ length: 2000 }, (_, i) => `line number ${i} with some text`).join('\n');
  const out = ev.rulesContext({ taskText: 'T', tree: 'a.js', files: [{ path: 'a.js', text: big }, { path: 'b.js', text: 'x\ny' }], maxChars: 12000 });
  assert.ok(out.startsWith('TASK:\nT\n\nPROJECT FILES:\na.js\n\nFILE CONTENTS:\n--- a.js\n1| line number 0'));
  assert.ok(out.includes('\n--- b.js\n1| x\n2| y'));
  const aBlock = out.slice(out.indexOf('--- a.js'), out.indexOf('--- b.js'));
  assert.ok(aBlock.length <= 8000 + 20, `a.js block ${aBlock.length}`);
  assert.ok(out.length <= 12000 + 200);
});

test('createEvidence: needed() has the other and retired requirements', () => {
  const list = () => [
    { id: 'R1', quote: 'q1', kind: 'behaviour', status: 'active' },
    { id: 'R2', quote: 'q2', kind: 'other', status: 'active' },
    { id: 'R3', quote: 'q3', kind: 'behaviour', status: 'retired' },
  ];
  const e = ev.createEvidence({ readText: filesOf({}), list });
  assert.deepStrictEqual(e.needed(), [{ id: 'R2', quote: 'q2' }, { id: 'R3', quote: 'q3' }]);
});

test('createEvidence: submit refuses a bad line, a missing file, a .hub- path and an id that needs no proof', () => {
  const files = { 'src/a.js': 'const a = 1;\n\nfunction f() {}\n' };
  const list = () => [
    { id: 'R1', quote: 'q1', kind: 'behaviour', status: 'active' },
    { id: 'R2', quote: 'q2', kind: 'other', status: 'active' },
  ];
  const e = ev.createEvidence({ readText: filesOf(files), list });
  assert.strictEqual(e.submit({ id: 'R1', file: 'src/a.js', line: 1 }).ok, false);
  assert.strictEqual(e.submit({ id: 'R2', file: 'src/a.js', line: 99 }).ok, false);
  assert.strictEqual(e.submit({ id: 'R2', file: 'src/a.js', line: 0 }).ok, false);
  assert.strictEqual(e.submit({ id: 'R2', file: 'src/a.js', line: 2 }).ok, false, 'empty line');
  assert.strictEqual(e.submit({ id: 'R2', file: 'src/none.js', line: 1 }).ok, false);
  assert.strictEqual(e.submit({ id: 'R2', file: '.hub-orig/src/a.js', line: 1 }).ok, false);
  assert.strictEqual(e.submit({ id: 'R2', file: '../a.js', line: 1 }).ok, false);
  assert.strictEqual(e.submit({ id: 'R2', file: '/etc/a.js', line: 1 }).ok, false);
  const ok = e.submit({ id: 'R2', file: 'src/a.js', line: 3 });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.result, 'R2: evidence accepted (src/a.js:3)');
  assert.deepStrictEqual(e.proofs(), [{ id: 'R2', file: 'src/a.js', line: 3 }]);
  assert.deepStrictEqual(e.open(), []);
});

test('createEvidence: a proof stops working when its line changes', () => {
  const files = { 'src/a.js': 'const a = 1;\n' };
  const list = () => [{ id: 'R2', quote: 'q2', kind: 'other', status: 'active' }];
  const e = ev.createEvidence({ readText: filesOf(files), list });
  assert.strictEqual(e.submit({ id: 'R2', file: 'src/a.js', line: 1 }).ok, true);
  assert.strictEqual(e.open().length, 0);
  files['src/a.js'] = 'const a = 2;\n';
  assert.deepStrictEqual(e.proofs(), []);
  assert.deepStrictEqual(e.open(), [{ id: 'R2', quote: 'q2' }]);
});

test('gate with unproven: a requirement without a test is not accepted, rounds ask for evidence', async () => {
  const accept = fakeAccept([
    { id: 'R1', quote: 'q1', kind: 'behaviour' },
    { id: 'R2', quote: 'q2', kind: 'other' },
    { id: 'R3', quote: 'q3', kind: 'other' },
    { id: 'R4', quote: 'q4', kind: 'other' },
    { id: 'R5', quote: 'q5', kind: 'other' },
  ]);
  const evidence = ev.createEvidence({ readText: filesOf({}), list: accept.list });
  const gate = createGate({
    s: { agentGateRounds: 4 }, task: { goal: 'add a feature' }, accept,
    limitsOf: () => [], metricsOf: () => null, runVisible: GREEN, ownTests: () => [],
    hideFiles: async () => async () => [], behaviourDiffs: async () => [],
    arbiter: async () => ({ verdict: 'code_wrong', reason: 'x' }), emit: () => {},
    unproven: () => evidence.open(),
  });
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, false);
  for (const id of ['R2', 'R3', 'R4', 'R5']) assert.ok(r.text.includes(id), `text has ${id}`);
  assert.ok(!r.text.includes('R1 "'), 'R1 has a passing test');
});

test('gate with unproven: after the rounds the report goes through with "not proven" problems', async () => {
  const accept = fakeAccept([
    { id: 'R1', quote: 'q1', kind: 'behaviour' },
    { id: 'R2', quote: 'q2', kind: 'other' },
    { id: 'R3', quote: 'q3', kind: 'other' },
    { id: 'R4', quote: 'q4', kind: 'other' },
    { id: 'R5', quote: 'q5', kind: 'other' },
  ]);
  const evidence = ev.createEvidence({ readText: filesOf({}), list: accept.list });
  const gate = createGate({
    s: { agentGateRounds: 1 }, task: { goal: 'add a feature' }, accept,
    limitsOf: () => [], metricsOf: () => null, runVisible: GREEN, ownTests: () => [],
    hideFiles: async () => async () => [], behaviourDiffs: async () => [],
    arbiter: async () => ({ verdict: 'code_wrong', reason: 'x' }), emit: () => {},
    unproven: () => evidence.open(),
  });
  await gate.beforeReport();
  const last = await gate.beforeReport();
  assert.strictEqual(last.accept, true);
  assert.strictEqual(last.evaluation.ok, false);
  assert.ok(last.problems.some((p) => p.includes('not proven')), last.problems.join(' | '));
});

test('gate with unproven: a proven requirement drops out of the missing list', async () => {
  const accept = fakeAccept([
    { id: 'R1', quote: 'q1', kind: 'behaviour' },
    { id: 'R2', quote: 'q2', kind: 'other' },
  ]);
  const files = { 'src/a.js': 'function f() {}\n' };
  const evidence = ev.createEvidence({ readText: filesOf(files), list: accept.list });
  assert.strictEqual(evidence.submit({ id: 'R2', file: 'src/a.js', line: 1 }).ok, true);
  const gate = createGate({
    s: {}, task: { goal: 'add a feature' }, accept,
    limitsOf: () => [], metricsOf: () => null, runVisible: GREEN, ownTests: () => [],
    hideFiles: async () => async () => [], behaviourDiffs: async () => [],
    arbiter: async () => ({ verdict: 'code_wrong', reason: 'x' }), emit: () => {},
    unproven: () => evidence.open(),
  });
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, true);
  assert.deepStrictEqual(r.evaluation.evidence, { missing: [] });
});

test('gate without unproven: no evidence field, plain accept', async () => {
  const accept = fakeAccept([
    { id: 'R1', quote: 'q1', kind: 'behaviour' },
    { id: 'R2', quote: 'q2', kind: 'other' },
  ]);
  const events = [];
  const gate = createGate({
    s: {}, task: { goal: 'add a feature' }, accept,
    limitsOf: () => [], metricsOf: () => null, runVisible: GREEN, ownTests: () => [],
    hideFiles: async () => async () => [], behaviourDiffs: async () => [],
    arbiter: async () => ({ verdict: 'code_wrong', reason: 'x' }), emit: (e) => events.push(e),
  });
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, true);
  assert.ok(!('evidence' in r.evaluation));
  assert.ok(!('evidence' in events[0]));
  assert.strictEqual(gate.scoreLine(r.evaluation).includes('not proven'), false);
});

test('gate with unproven: a requirement test the arbiter withdraws is not passed silently', async () => {
  const accept = fakeAccept([
    { id: 'R1', quote: 'q1', kind: 'behaviour', failing: true },
    { id: 'R2', quote: 'q2', kind: 'other' },
  ]);
  const evidence = ev.createEvidence({ readText: filesOf({}), list: accept.list });
  const gate = createGate({
    s: {}, task: { goal: 'add a feature' }, accept,
    limitsOf: () => [], metricsOf: () => null, runVisible: GREEN, ownTests: () => [],
    hideFiles: async () => async () => [], behaviourDiffs: async () => [],
    arbiter: async () => ({ verdict: 'test_wrong', reason: 'the test is wrong' }), emit: () => {},
    unproven: () => evidence.open(),
  });
  const first = await gate.beforeReport();
  assert.strictEqual(first.accept, false);
  const second = await gate.beforeReport();
  assert.strictEqual(second.accept, false, 'the withdrawn test now needs evidence too');
  assert.ok(second.text.includes('R1'));
  assert.ok(second.text.includes('R2'));
});

// ---- docs-based rules, facts, no-checks flag ----

const { SPEC_SCHEMA, parseSpec } = require('../src/main/spec');
const { soundsRequired } = ev;

test('refersToDocs: yes for a docs reference in English and Russian, no for a plain task', () => {
  assert.strictEqual(ev.refersToDocs('keep it as in docs/api.md'), true);
  assert.strictEqual(ev.refersToDocs('check the README first'), true);
  assert.strictEqual(ev.refersToDocs('follow the documented format'), true);
  assert.strictEqual(ev.refersToDocs('see the specification'), true);
  assert.strictEqual(ev.refersToDocs('по документации поправь вывод'), true);
  assert.strictEqual(ev.refersToDocs('сделай по докам'), true);
  assert.strictEqual(ev.refersToDocs('add a function that sums two numbers'), false);
  assert.strictEqual(ev.refersToDocs('the docker image must start'), false);
  assert.strictEqual(ev.refersToDocs(''), false);
});

test('isDocPath: documentation files yes, requirements, licence, node_modules and hidden copies no', () => {
  for (const p of ['README.md', 'docs/guide.md', 'docs/api/index.rst', 'notes/x.adoc', 'CHANGELOG.txt', 'doc/a.js']) {
    assert.strictEqual(ev.isDocPath(p), true, p);
  }
  for (const p of ['requirements.txt', 'LICENSE', 'LICENSE.txt', 'src/a.js', 'node_modules/x/README.md', '.hub-orig/docs/a.md', 'docs/logo.png']) {
    assert.strictEqual(ev.isDocPath(p), false, p);
  }
});

test('pickRuleFiles: the document that relates to the task goes before the unrelated one', () => {
  const all = ['docs/billing.md', 'docs/cooking.md', 'src/cart.js', 'src/calendar.js'];
  const text = { 'docs/billing.md': 'Billing rules: the cart total is shown to the user.', 'docs/cooking.md': 'Recipes for soup.' };
  const got = ev.pickRuleFiles([], all, 'add a discount to the cart total', (p) => text[p] || '');
  assert.deepStrictEqual(got, ['docs/billing.md', 'docs/cooking.md', 'src/cart.js', 'src/calendar.js']);
});

test('pickRuleFiles: a document named in the task is the first of the documents', () => {
  const all = ['docs/billing.md', 'docs/cooking.md', 'src/cart.js', 'src/calendar.js'];
  const got = ev.pickRuleFiles([], all, 'update docs/cooking.md with the cart total');
  assert.deepStrictEqual(got, ['docs/cooking.md', 'docs/billing.md', 'src/cart.js', 'src/calendar.js']);
});

test('rulesContextInfo: included, truncated and omitted files', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n');
  const info = ev.rulesContextInfo({
    taskText: 'T',
    tree: 'a.js',
    files: [{ path: 'a.js', text: lines }, { path: 'b.js', text: 'x' }, { path: 'empty.md', text: '' }, { path: 'c.md', text: 'ok' }],
    maxChars: 60,
  });
  assert.deepStrictEqual(info.truncated, ['a.js']);
  assert.deepStrictEqual(info.omitted, ['b.js', 'empty.md', 'c.md']);
  assert.deepStrictEqual(info.included, []);
  assert.strictEqual(info.content, ev.rulesContext({ taskText: 'T', tree: 'a.js', files: [{ path: 'a.js', text: lines }, { path: 'b.js', text: 'x' }, { path: 'empty.md', text: '' }, { path: 'c.md', text: 'ok' }], maxChars: 60 }));
  const small = ev.rulesContextInfo({ files: [{ path: 'x.md', text: 'a' }] });
  assert.deepStrictEqual(small.included, ['x.md']);
  assert.deepStrictEqual(small.truncated, []);
});

test('rulesContextInfo: a documentation file may take 16000 characters, other files 8000', () => {
  const text = Array.from({ length: 300 }, (_, i) => `${i} ${'w'.repeat(90)}`).join('\n');
  const info = ev.rulesContextInfo({ taskText: 'T', tree: '', files: [{ path: 'docs/a.md', text }, { path: 'src/a.js', text }], maxChars: 30000 });
  const docBlock = info.content.slice(info.content.indexOf('--- docs/a.md'), info.content.indexOf('--- src/a.js'));
  const jsBlock = info.content.slice(info.content.indexOf('--- src/a.js'));
  assert.ok(docBlock.length > 8000 && docBlock.length <= 16000 + 20, `doc block ${docBlock.length}`);
  assert.ok(jsBlock.length <= 8000 + 20, `js block ${jsBlock.length}`);
});

test('withFacts: adds fact to the kind enum on a copy and the sentence to the system text', () => {
  const before = JSON.stringify(SPEC_SCHEMA);
  const r = ev.withFacts('SYSTEM', SPEC_SCHEMA);
  assert.strictEqual(JSON.stringify(SPEC_SCHEMA), before, 'input schema not changed');
  assert.notStrictEqual(r.schema, SPEC_SCHEMA);
  assert.ok(r.schema.properties.requirements.items.properties.kind.enum.includes('fact'));
  assert.ok(!SPEC_SCHEMA.properties.requirements.items.properties.kind.enum.includes('fact'));
  assert.ok(r.system.startsWith('SYSTEM Some sentences of the statement only describe the current situation'));
  assert.ok(r.system.includes('kind "fact"'));
});

test('soundsRequired: request words in English and Russian, none in a plain description', () => {
  assert.strictEqual(soundsRequired('The total must include tax'), true);
  assert.strictEqual(soundsRequired('нужно считать налог'), true);
  assert.strictEqual(soundsRequired('The cart shows 3 items today'), false);
});

test('splitFacts: a fact without a request word is a fact; "must" and "нужно" stay requirements', () => {
  const kept = [
    { quote: 'The cart shows 3 items today', kind: 'fact', test: '', limit: null },
    { quote: 'The total must include tax', kind: 'fact', test: '', limit: null },
    { quote: 'нужно считать налог', kind: 'fact', test: '', limit: null },
    { quote: 'Add a discount', kind: 'behaviour', test: 'x', limit: null },
  ];
  const snapshot = JSON.stringify(kept);
  const r = ev.splitFacts(kept);
  assert.deepStrictEqual(r.facts, [{ quote: 'The cart shows 3 items today' }]);
  assert.deepStrictEqual(r.requirements, [
    { quote: 'The total must include tax', kind: 'other', test: '', limit: null, reason: 'empty' },
    { quote: 'нужно считать налог', kind: 'other', test: '', limit: null, reason: 'empty' },
    { quote: 'Add a discount', kind: 'behaviour', test: 'x', limit: null },
  ]);
  assert.strictEqual(JSON.stringify(kept), snapshot, 'input not changed');
});

test('parseSpec: fact is dropped without extraKinds and kept with extraKinds', () => {
  const text = JSON.stringify({
    requirements: [
      { quote: 'Cart shows 3 items', kind: 'fact' },
      { quote: 'Add a discount', kind: 'behaviour', test: 'x' },
    ],
  });
  assert.strictEqual(parseSpec(text).requirements.length, 1);
  const withFact = parseSpec(text, { extraKinds: ['fact'] }).requirements;
  assert.strictEqual(withFact.length, 2);
  assert.strictEqual(withFact[0].kind, 'fact');
});

function gateWith(accept, extra = {}) {
  const events = [];
  const gate = createGate({
    s: {}, task: { goal: 'add a feature' }, accept,
    limitsOf: () => [], metricsOf: () => null, runVisible: GREEN, ownTests: () => [],
    hideFiles: async () => async () => [], behaviourDiffs: async () => [],
    arbiter: async () => ({ verdict: 'code_wrong', reason: 'x' }), emit: (e) => events.push(e), ...extra,
  });
  return { gate, events };
}

test('gate checksMissing: no requirement checks -> noChecks, event ok false, report still accepted', async () => {
  const { gate, events } = gateWith(fakeAccept([]), { checksMissing: () => null });
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, true);
  assert.strictEqual(r.evaluation.noChecks, true);
  assert.strictEqual(r.evaluation.noChecksReason, 'no executable check of any requirement');
  assert.strictEqual(events[0].ok, false);
  assert.strictEqual(events[0].noChecks, true);
  assert.strictEqual(events[0].noChecksReason, 'no executable check of any requirement');
  assert.ok(gate.scoreLine(r.evaluation).endsWith(' | requirement checks: none'));
});

test('gate checksMissing: a reason string is used as the reason', async () => {
  const { gate, events } = gateWith(fakeAccept([{ id: 'R1', quote: 'q1', kind: 'behaviour' }]), { checksMissing: () => 'no tests file found' });
  await gate.evaluate('check');
  assert.strictEqual(events[0].noChecksReason, 'no tests file found');
  assert.strictEqual(events[0].ok, false);
});

test('gate checksMissing: with checks there is no noChecks', async () => {
  const { gate, events } = gateWith(fakeAccept([{ id: 'R1', quote: 'q1', kind: 'behaviour' }]), { checksMissing: () => null });
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, true);
  assert.ok(!('noChecks' in r.evaluation));
  assert.ok(!('noChecks' in events[0]));
  assert.strictEqual(gate.scoreLine(r.evaluation).includes('requirement checks'), false);
});

test('gate without checksMissing: no noChecks fields at all', async () => {
  const { gate, events } = gateWith(fakeAccept([]));
  const r = await gate.beforeReport();
  assert.ok(!('noChecks' in r.evaluation));
  assert.ok(!('noChecksReason' in events[0]));
  assert.strictEqual(events[0].ok, true);
});

test('gate checksMissing: the arbiter withdraws the only requirement test -> noChecks after the report', async () => {
  const accept = fakeAccept([{ id: 'R1', quote: 'q1', kind: 'behaviour', failing: true }]);
  const { gate } = gateWith(accept, {
    checksMissing: () => null,
    arbiter: async () => ({ verdict: 'test_wrong', reason: 'the test is wrong' }),
  });
  const first = await gate.beforeReport();
  assert.strictEqual(first.accept, false);
  const second = await gate.beforeReport();
  assert.strictEqual(second.accept, true);
  assert.strictEqual(second.evaluation.noChecks, true);
  assert.strictEqual(second.evaluation.accept.failed.length, 0);
});
