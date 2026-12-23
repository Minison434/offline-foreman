const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { EDGE_CHECKLIST, coderMatrixPrompt, extractMatrix, extractSelfTests, reviewMatrixBlock } = require('../src/main/codermatrix');
const { extractCode } = require('../src/main/checks');
const { workerMessages } = require('../src/main/manager');
const { reviewMessages } = require('../src/main/reviewer');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cm-'));

test('extractMatrix reads the rows after MATRIX: up to the first blank line, without bullets', () => {
  const text = 'MATRIX:\n- add(1,2) -> 3\n1. add(null) -> TypeError\n\n```javascript\nx\n```';
  assert.deepStrictEqual(extractMatrix(text), ['add(1,2) -> 3', 'add(null) -> TypeError']);
});

test('extractMatrix stops at the next heading and gives [] without the section', () => {
  assert.deepStrictEqual(extractMatrix('MATRIX:\n- a -> b\n## Code\n- c -> d'), ['a -> b']);
  assert.deepStrictEqual(extractMatrix('- a -> b\nno matrix here'), []);
  assert.deepStrictEqual(extractMatrix(''), []);
});

test('extractMatrix keeps at most 20 rows and at most 200 characters per row', () => {
  const rows = Array.from({ length: 25 }, (_, i) => `- row ${i} -> ${'x'.repeat(300)}`).join('\n');
  const got = extractMatrix(`MATRIX:\n${rows}`);
  assert.strictEqual(got.length, 20);
  assert.ok(got.every((r) => r.length <= 200));
});

test('extractSelfTests takes the selftest block; a plain javascript block is not one', () => {
  const plain = '```javascript\nexports.a = 1;\n```';
  assert.strictEqual(extractSelfTests(plain), null);
  const both = `${plain}\n\`\`\`javascript selftest\nconst assert = require('node:assert');\n\`\`\``;
  assert.strictEqual(extractSelfTests(both), "const assert = require('node:assert');\n");
  assert.strictEqual(extractSelfTests('```JS SELFTEST\nx\n```'), 'x\n');
  assert.strictEqual(extractSelfTests('```python selftest\nx\n```'), null);
});

test('extractCode does not take the selftest block: the main code stays the last ordinary block', () => {
  const text = '```javascript\nexports.a = 1;\n```\n```javascript selftest\nrequire("assert");\n```';
  assert.strictEqual(extractCode(text, 'javascript'), 'exports.a = 1;\n');
  assert.strictEqual(extractCode('```javascript selftest\nx\n```', 'javascript'), null);
});

test('coderMatrixPrompt asks for MATRIX:, the selftest block and the checklist', () => {
  const js = coderMatrixPrompt('javascript');
  for (const word of ['MATRIX:', 'selftest', '"toString"', '<=']) assert.ok(js.includes(word), word);
  assert.ok(js.endsWith(EDGE_CHECKLIST));
  const py = coderMatrixPrompt('python');
  assert.ok(py.includes('MATRIX:'));
  assert.ok(!py.includes('selftest'));
  assert.ok(py.endsWith(EDGE_CHECKLIST));
});

test('reviewMatrixBlock lists the rows; without rows only the checklist', () => {
  const block = reviewMatrixBlock(['add(1,2) -> 3', 'x -> TypeError']);
  assert.ok(block.startsWith('INPUT/ERROR MATRIX the worker committed to:\n- add(1,2) -> 3\n- x -> TypeError\n'));
  assert.ok(block.includes('CERTAINLY does not handle'));
  assert.ok(block.includes(EDGE_CHECKLIST));
  assert.strictEqual(reviewMatrixBlock([]), EDGE_CHECKLIST);
});

const T = { title: 't', role: 'coder', goal: 'g', inputs: [], constraints: [], acceptance: [], output_format: 'code', language: 'javascript', tests: 'T', skill: '', reply_language: '', source: '' };

test('workerMessages adds the matrix prompt only with opts.matrix on a coder task with a language', () => {
  const plain = workerMessages(T, null)[1].content;
  assert.strictEqual(workerMessages(T, null, {})[1].content, plain);
  assert.strictEqual(workerMessages(T, null, { matrix: false })[1].content, plain);
  assert.strictEqual(workerMessages(T, null, { matrix: true })[1].content, `${plain}\n\n${coderMatrixPrompt('javascript')}`);
  const none = { ...T, language: 'none' };
  assert.strictEqual(workerMessages(none, null, { matrix: true })[1].content, workerMessages(none, null)[1].content);
  const general = { ...T, role: 'general' };
  assert.strictEqual(workerMessages(general, null, { matrix: true })[1].content, workerMessages(general, null)[1].content);
});

test('reviewMessages adds the matrix rows only with opts.matrix; an empty list still adds the checklist', () => {
  const task = { title: 't', goal: 'g', constraints: [], acceptance: [] };
  const plain = reviewMessages(task, 'ANSWER')[1].content;
  assert.strictEqual(reviewMessages(task, 'ANSWER', { matrixRows: ['a -> b'] })[1].content, plain);
  const withRows = reviewMessages(task, 'ANSWER', { matrix: true, matrixRows: ['a -> b'] })[1].content;
  assert.ok(withRows.includes('- a -> b'));
  assert.ok(withRows.indexOf('INPUT/ERROR MATRIX') < withRows.indexOf('WORKER ANSWER'));
  const empty = reviewMessages(task, 'ANSWER', { matrix: true, matrixRows: [] })[1].content;
  assert.ok(empty.includes(EDGE_CHECKLIST));
  assert.ok(!empty.includes('INPUT/ERROR MATRIX'));
});

// ---- engine: the coder branch with a scripted worker, reviewer and test runner ----
const TASK = {
  title: 'add', role: 'coder', goal: 'add two numbers', inputs: [], constraints: [], acceptance: ['add(1,2) is 3'],
  output_format: 'code', language: 'javascript', tests: "const s=require('./solution');require('assert').strictEqual(s.add(1,2),3);", skill: '', reply_language: '', source: '',
};
const MAIN = TASK.tests;
const GOOD_SELF = "const assert = require('node:assert');\nconst s = require('./solution');\nassert.strictEqual(s.add(1, 2), 3);";
const FAIL_SELF = `${GOOD_SELF}\n// FAIL_ROW: add(null, 1) -> TypeError`;
/** A worker answer: the matrix, the module, and the selftest block. */
const answer = (selftest) => [
  'MATRIX:', '- add(1,2) -> 3', '- add(null, 1) -> TypeError', '',
  '```javascript', 'exports.add = (a, b) => a + b;', '```', '',
  '```javascript selftest', selftest, '```',
].join('\n');

function build({ answers, settings = {} }) {
  const calls = { worker: [], reviewer: [], tests: [] };
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 1, ...settings }),
    dataDir: tmp(),
    runTests: async ({ tests }) => {
      if (tests === MAIN) {
        calls.tests.push('main');
        return { ok: true, output: '' };
      }
      calls.tests.push('self');
      return tests.includes('FAIL_ROW') ? { ok: false, output: 'AssertionError: row 2 add(null, 1)' } : { ok: true, output: '' };
    },
    chat: async (req, _s, opts) => {
      if (req.format) {
        calls.reviewer.push(req.messages);
        return { content: JSON.stringify({ verdict: 'ok', issues: [] }) };
      }
      calls.worker.push(req.messages);
      const text = answers[Math.min(calls.worker.length - 1, answers.length - 1)];
      opts?.onToken?.({ content: text, thinking: '' });
      return { content: text, thinking: '' };
    },
  });
  return { eng, calls };
}

test('engine: a coder task asks for the matrix first and the reviewer gets its rows', async () => {
  const { eng, calls } = build({ answers: [answer(GOOD_SELF)] });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.ok(calls.worker[0].at(-1).content.includes('MATRIX:'));
  assert.ok(calls.reviewer[0].at(-1).content.includes('- add(1,2) -> 3'));
  assert.deepStrictEqual(calls.tests, ['main', 'self']);
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).verified, true);
});

test('engine: a failing selftest with green main tests gives the worker one more round', async () => {
  const { eng, calls } = build({ answers: [answer(FAIL_SELF), answer(GOOD_SELF)] });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.deepStrictEqual(calls.tests, ['main', 'self', 'main', 'self']);
  assert.match(calls.worker[1].at(-1).content, /matrix tests/);
  assert.ok(events.some((e) => e.type === 'tests-self' && e.ok === false));
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).verified, true);
});

test('engine: coderMatrix off means no MATRIX in the prompt and no selftest run', async () => {
  const { eng, calls } = build({ answers: [answer(FAIL_SELF)], settings: { coderMatrix: false } });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.ok(!calls.worker[0].at(-1).content.includes('MATRIX:'));
  assert.deepStrictEqual(calls.tests, ['main']);
  assert.strictEqual(events.some((e) => e.type === 'tests-self'), false);
  assert.ok(!calls.reviewer[0].at(-1).content.includes('INPUT/ERROR MATRIX'));
  assert.strictEqual(events.at(-1).type, 'done');
});

test('engine: coderSelfTests off keeps the matrix prompt but runs no selftest', async () => {
  const { eng, calls } = build({ answers: [answer(FAIL_SELF)], settings: { coderSelfTests: false } });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.ok(calls.worker[0].at(-1).content.includes('MATRIX:'));
  assert.deepStrictEqual(calls.tests, ['main']);
  assert.strictEqual(events.at(-1).type, 'done');
});
