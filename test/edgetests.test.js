const test = require('node:test');
const assert = require('node:assert');
const { EDGE_TESTS_SCHEMA, edgeTestsMessages, parseEdgeTests, findOracleCode, preservesBehaviour, edgeFixPrompt } = require('../src/main/edgetests');
const { pickCandidate, edgeNonDiscriminating } = require('../src/main/codermatrix');

const TASK = {
  title: 'add', goal: 'add two numbers', language: 'javascript',
  constraints: ['no globals'], acceptance: ['add(1,2) is 3'], inputs: [], source: '',
};

// ---- schema and messages ----

test('EDGE_TESTS_SCHEMA: object with an array of strings named tests, required', () => {
  assert.strictEqual(EDGE_TESTS_SCHEMA.type, 'object');
  assert.deepStrictEqual(EDGE_TESTS_SCHEMA.properties.tests, { type: 'array', items: { type: 'string' } });
  assert.deepStrictEqual(EDGE_TESTS_SCHEMA.required, ['tests']);
});

test('edgeTestsMessages: system and user roles; user has TASK, VISIBLE TESTS, the max and the EDGE CHECKLIST', () => {
  const msgs = edgeTestsMessages(TASK, "require('./solution')", 10);
  assert.strictEqual(msgs.length, 2);
  assert.strictEqual(msgs[0].role, 'system');
  assert.strictEqual(msgs[1].role, 'user');
  const u = msgs[1].content;
  assert.ok(u.includes('TASK: add'));
  assert.ok(u.includes('LANGUAGE: javascript'));
  assert.ok(u.includes('VISIBLE TESTS (already pass, do not repeat them):'));
  assert.ok(u.includes('EDGE CHECKLIST'));
  assert.ok(u.includes('from 6 to 10'));
});

test('edgeTestsMessages: visible tests are cut to 6000 characters', () => {
  const big = 'x'.repeat(9000);
  const u = edgeTestsMessages(TASK, big, 8)[1].content;
  assert.ok(u.includes('x'.repeat(6000)));
  assert.ok(!u.includes('x'.repeat(6001)));
});

test('edgeTestsMessages: the system prompt tells to list the required errors first and test each with assert.throws and its class', () => {
  const sys = edgeTestsMessages(TASK, '', 8)[0].content;
  assert.ok(sys.includes('STEP 1'));
  assert.ok(sys.includes('every error, exception or refusal it REQUIRES'));
  assert.ok(sys.includes('separate test with assert.throws and the concrete error class'));
  assert.ok(sys.includes('assert.throws(() => s.f(x), RangeError)'));
  assert.ok(sys.includes('do not invent errors'));
  assert.ok(sys.indexOf('STEP 1') < sys.indexOf('Reply with JSON only'));
});

// ---- edgeNonDiscriminating ----

test('edgeNonDiscriminating: true when 2+ candidates with code all pass every edge test', () => {
  assert.strictEqual(edgeNonDiscriminating([{ code: 'a', edgePassed: 3 }, { code: 'b', edgePassed: 3 }], 3), true);
});

test('edgeNonDiscriminating: false when one candidate misses a test, when there are no edge tests, or with fewer than 2 candidates with code', () => {
  assert.strictEqual(edgeNonDiscriminating([{ code: 'a', edgePassed: 3 }, { code: 'b', edgePassed: 2 }], 3), false);
  assert.strictEqual(edgeNonDiscriminating([{ code: 'a', edgePassed: 0 }, { code: 'b', edgePassed: 0 }], 0), false);
  assert.strictEqual(edgeNonDiscriminating([{ code: 'a', edgePassed: 3 }, { code: null, edgePassed: 0 }], 3), false);
  assert.strictEqual(edgeNonDiscriminating([{ code: 'a', edgePassed: 3 }], 3), false);
  assert.strictEqual(edgeNonDiscriminating([], 3), false);
  assert.strictEqual(edgeNonDiscriminating(null, 3), false);
});

// ---- parseEdgeTests ----

test('parseEdgeTests: a normal answer gives the strings in order', () => {
  assert.deepStrictEqual(parseEdgeTests('{"tests":["a","b"]}', 8), ['a', 'b']);
});

test('parseEdgeTests: garbage and a missing tests array give []', () => {
  assert.deepStrictEqual(parseEdgeTests('{"tests":"nope"}'), []);
  assert.deepStrictEqual(parseEdgeTests('{"other":["a"]}'), []);
  assert.deepStrictEqual(parseEdgeTests('null'), []);
});

test('parseEdgeTests: text that is not JSON gives [] and never throws', () => {
  assert.deepStrictEqual(parseEdgeTests('here are my tests: require(...)'), []);
  assert.deepStrictEqual(parseEdgeTests(undefined), []);
});

test('parseEdgeTests: empty and non-string items are dropped, spaces are trimmed', () => {
  assert.deepStrictEqual(parseEdgeTests('{"tests":["", "   ", 5, null, "  ok  "]}'), ['ok']);
});

test('parseEdgeTests: duplicates are removed', () => {
  assert.deepStrictEqual(parseEdgeTests('{"tests":["a","b","a"," a "]}'), ['a', 'b']);
});

test('parseEdgeTests: a ``` wrapper inside a string is stripped', () => {
  const out = parseEdgeTests('{"tests":["```javascript\\nassert.ok(1);\\n```"]}');
  assert.deepStrictEqual(out, ['assert.ok(1);']);
});

test('parseEdgeTests: at most max items, default 8', () => {
  const list = Array.from({ length: 12 }, (_, i) => `t${i}`);
  const text = JSON.stringify({ tests: list });
  assert.strictEqual(parseEdgeTests(text, 3).length, 3);
  assert.strictEqual(parseEdgeTests(text).length, 8);
});

test('parseEdgeTests: an item longer than 6000 characters is dropped', () => {
  const text = JSON.stringify({ tests: ['y'.repeat(6001), 'short'] });
  assert.deepStrictEqual(parseEdgeTests(text), ['short']);
});

// ---- findOracleCode ----

test('findOracleCode: takes the code of the fenced block from task.inputs', () => {
  const task = { inputs: ['text', '```javascript\nexports.f = 1;\n```'], source: '' };
  assert.strictEqual(findOracleCode(task, 'javascript'), 'exports.f = 1;\n');
});

test('findOracleCode: falls back to task.source when the inputs have no block', () => {
  const task = { inputs: ['no code here'], source: 'intro\n```python\nx = 1\n```\n' };
  assert.strictEqual(findOracleCode(task, 'python'), 'x = 1\n');
});

test('findOracleCode: js and javascript are both aliases of javascript, py of python', () => {
  assert.strictEqual(findOracleCode({ inputs: ['```js\nA\n```'] }, 'javascript'), 'A\n');
  assert.strictEqual(findOracleCode({ inputs: ['```py\nB\n```'] }, 'python'), 'B\n');
});

test('findOracleCode: no matching block gives null', () => {
  assert.strictEqual(findOracleCode({ inputs: ['```python\nx\n```'], source: '' }, 'javascript'), null);
  assert.strictEqual(findOracleCode({ inputs: [], source: '' }, 'javascript'), null);
});

// ---- preservesBehaviour ----

test('preservesBehaviour: true for English and Russian wording of "keep the behaviour"', () => {
  assert.strictEqual(preservesBehaviour({ goal: 'refactor the parser', constraints: [], acceptance: [] }), true);
  assert.strictEqual(preservesBehaviour({ goal: 'x', constraints: ['The behavior must stay the same'], acceptance: [] }), true);
  assert.strictEqual(preservesBehaviour({ goal: 'x', constraints: [], acceptance: ['Работа должна сохранить прежнее поведение'] }), true);
  assert.strictEqual(preservesBehaviour({ goal: 'переписать, не меняя результат', constraints: [], acceptance: [] }), true);
});

test('preservesBehaviour: false when the task says nothing about keeping behaviour', () => {
  assert.strictEqual(preservesBehaviour({ goal: 'add two numbers', constraints: ['no globals'], acceptance: ['add(1,2) is 3'] }), false);
  assert.strictEqual(preservesBehaviour({ goal: 'напиши функцию', constraints: [], acceptance: [] }), false);
});

// ---- edgeFixPrompt ----

test('edgeFixPrompt: lists at most 6 failures, each cut to 600 characters', () => {
  const failures = Array.from({ length: 8 }, (_, i) => `fail${i} ` + 'z'.repeat(700));
  const p = edgeFixPrompt(failures);
  assert.ok(p.startsWith('Your code passes the given tests but fails these extra edge-case tests:\n- fail0 '));
  assert.ok(p.includes('- fail5 '));
  assert.ok(!p.includes('fail6 '));
  assert.ok(!p.includes('z'.repeat(601)));
  assert.ok(p.includes('Give the complete corrected answer in the same format as before.'));
});

// ---- pickCandidate with edgePassed ----

test('pickCandidate: with an equal score the higher edgePassed wins, even if the code is longer', () => {
  const list = [
    { index: 0, score: 3, length: 10, edgePassed: 1 },
    { index: 1, score: 3, length: 90, edgePassed: 4 },
  ];
  assert.strictEqual(pickCandidate(list), 1);
});

test('pickCandidate: a missing edgePassed counts as 0; with equal edgePassed the shorter code wins', () => {
  assert.strictEqual(pickCandidate([{ index: 0, score: 3, length: 10 }, { index: 1, score: 3, length: 20, edgePassed: 0 }]), 0);
  assert.strictEqual(pickCandidate([{ index: 0, score: 3, length: 30, edgePassed: 2 }, { index: 1, score: 3, length: 20, edgePassed: 2 }]), 1);
});

test('pickCandidate: score still beats edgePassed', () => {
  assert.strictEqual(pickCandidate([{ index: 0, score: 2, length: 10, edgePassed: 9 }, { index: 1, score: 3, length: 90 }]), 1);
});

// ---- runEdgeTests ----
const { runEdgeTests } = require('../src/main/edgetests');

test('runEdgeTests: each test runs alone; passed counts the green ones, failures give the first line and the output', async () => {
  const calls = [];
  const runTestsFn = async ({ tests }) => {
    calls.push(tests);
    return tests.includes('bad') ? { ok: false, output: 'AssertionError: boom' } : { ok: true, output: '' };
  };
  const r = await runEdgeTests({ tests: ['good 1', 'bad\nsecond line', 'good 2'], code: 'x', language: 'javascript', runTestsFn, timeoutSec: 5 });
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(r.passed, 2);
  assert.deepStrictEqual(r.failures, ['bad => AssertionError: boom']);
});

test('runEdgeTests: the first line of a test and the output are cut (120 and 300 characters)', async () => {
  const long = 'x'.repeat(200);
  const r = await runEdgeTests({ tests: [long], code: 'c', language: 'javascript', runTestsFn: async () => ({ ok: false, output: 'y'.repeat(500) }), timeoutSec: 5 });
  assert.strictEqual(r.passed, 0);
  assert.strictEqual(r.failures[0], `${'x'.repeat(120)} => ${'y'.repeat(300)}`);
});

test('runEdgeTests: no tests gives zero and no failures', async () => {
  const r = await runEdgeTests({ tests: [], code: 'c', language: 'javascript', runTestsFn: async () => { throw new Error('not called'); }, timeoutSec: 5 });
  assert.deepStrictEqual(r, { passed: 0, failures: [] });
});
