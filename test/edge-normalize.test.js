const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { normalizeEdgeTest, edgeTestsMessages } = require('../src/main/edgetests');
const { testSyntaxError } = require('../src/main/checks');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'edgen-'));

const TASK = {
  title: 'add', role: 'coder', goal: 'add two numbers', inputs: [], constraints: [], acceptance: ['add(1,2) is 3'],
  output_format: 'code', language: 'javascript', tests: "const s=require('./solution');require('assert').strictEqual(s.add(1,2),3);", skill: '', reply_language: '', source: '',
};
const MAIN = TASK.tests;
const GOOD_SELF = "const assert = require('node:assert');\nconst s = require('./solution');\nassert.strictEqual(s.add(1, 2), 3);";
const FAIL = { ok: false, output: 'AssertionError: bad' };
const OK = { ok: true, output: '' };
const answer = (body, selftest = GOOD_SELF) => [
  'MATRIX:', '- add(1,2) -> 3', '', '```javascript', body, '```', '', '```javascript selftest', selftest, '```',
].join('\n');
const WITH = (...tags) => `exports.add = (a, b) => a + b; // ${tags.map((t) => `ok:${t}`).join(' ')}`;

function runner({ tests, code }) {
  if (tests === MAIN) return code.includes('BAD') ? FAIL : OK;
  const m = /\/\/ tag:(\w+)/.exec(tests);
  if (m) return code.includes(`ok:${m[1]}`) ? OK : { ok: false, output: `AssertionError: edge ${m[1]}` };
  return OK;
}

function build({ edgeTests, answers, visibleSeen = null }) {
  const calls = { edge: [] };
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 2 }),
    dataDir: tmp(),
    runTests: async (args) => runner(args),
    chat: async (req, _s, opts) => {
      if (req.format && req.format.properties && req.format.properties.tests) {
        calls.edge.push(req);
        if (visibleSeen) visibleSeen.push(req.messages[1].content);
        return { content: JSON.stringify({ tests: edgeTests }) };
      }
      if (req.format) return { content: JSON.stringify({ verdict: 'ok', issues: [] }) };
      const a = answers[0];
      opts?.onToken?.({ content: a, thinking: '' });
      return { content: a, thinking: '' };
    },
  });
  return { eng, calls };
}

async function edgeEvent(edgeTests) {
  const { eng } = build({ edgeTests, answers: [answer(WITH('e1')), answer(WITH('e1'))] });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  return events.find((e) => e.type === 'edge-tests');
}

// ---- normalizeEdgeTest ----

test('normalize: a ```js fence inside the test is taken out, the code stays', () => {
  const out = normalizeEdgeTest("```js\nconst s = require('./solution');\nrequire('assert').ok(s.add(1,1) === 2);\n```", 'javascript');
  assert.strictEqual(testSyntaxError(out), null);
  assert.ok(out.includes("require('assert').ok(s.add(1,1) === 2);"));
  assert.ok(!out.includes('```'));
});

test('normalize: import lines become require (default, named with rename, namespace, side effect, ./solution)', () => {
  const out = normalizeEdgeTest("import assert from 'node:assert';\nimport { add as plus, sub } from './solution';\nimport * as ns from \"node:path\";\nimport 'node:os';\nassert.ok(plus(1,2) === 3);", 'javascript');
  assert.ok(out.includes("const assert = require('node:assert');"));
  assert.ok(out.includes("const { add: plus, sub } = require('./solution');"));
  assert.ok(out.includes('const ns = require("node:path");'));
  assert.ok(out.includes("require('node:os');"));
  assert.strictEqual(testSyntaxError(out), null);
});

test('normalize: top-level await is wrapped in an async function that exits 1 on error', () => {
  const src = "const s = require('./solution');\nconst v = await Promise.resolve(s.add(1,2));\nif (v !== 3) throw new Error('bad');";
  const out = normalizeEdgeTest(src, 'javascript');
  assert.ok(out.startsWith('(async () => {\n'));
  assert.ok(out.includes('process.exit(1)'));
  assert.strictEqual(testSyntaxError(out), null);
});

test('normalize: non-javascript is returned as it is; broken syntax stays broken', () => {
  assert.strictEqual(normalizeEdgeTest('assert 1', 'python'), 'assert 1');
  assert.ok(testSyntaxError(normalizeEdgeTest('const = ;', 'javascript')));
});

// ---- engine: keepEdgeTests through the edge-tests event ----

test('keep: fenced, import and top-level-await tests all survive (kept > 0, droppedSyntax 0)', async () => {
  const ev = await edgeEvent([
    "```javascript\nconst s = require('./solution');\nrequire('assert').strictEqual(s.add(-1,1),0); // tag:e1\n```",
    "import { add } from './solution';\nimport assert from 'node:assert';\nassert.strictEqual(add(-2,2),0); // tag:e2",
    "const s = require('./solution');\nconst v = await Promise.resolve(s.add(-3,3));\nrequire('assert').strictEqual(v,0); // tag:e3",
  ]);
  assert.ok(ev.kept > 0);
  assert.strictEqual(ev.kept, 3);
  assert.strictEqual(ev.droppedSyntax, 0);
  assert.deepStrictEqual(ev.dropped, []);
});

test('keep: a broken test is dropped with a reason and its head', async () => {
  const ev = await edgeEvent([
    "const s = require('./solution'; // tag:e1",
    "const s = require('./solution');\nrequire('assert').strictEqual(s.add(-1,1),0); // tag:e2",
  ]);
  assert.strictEqual(ev.droppedSyntax, 1);
  assert.strictEqual(ev.kept, 1);
  assert.ok(ev.dropped[0].reason.length > 0);
  assert.ok(ev.dropped[0].head.includes("require('./solution'"));
  assert.ok(ev.dropped[0].head.length <= 300);
});

// ---- prompt ----

test('prompt: states the visible-test format and shows the first lines of the visible tests', () => {
  const visible = Array.from({ length: 20 }, (_, i) => `line${i} = require('./solution');`).join('\n');
  const u = edgeTestsMessages(TASK, visible, 8)[1].content;
  assert.ok(u.includes('EXAMPLE (first lines of the visible tests):'));
  const ex = u.slice(u.indexOf('EXAMPLE (first lines'));
  assert.ok(ex.includes('line0 = require'));
  assert.ok(ex.includes('line11 = require'));
  assert.ok(!ex.includes('line12 = require'));
  assert.ok(u.includes('no import'));
});

test('prompt: no EXAMPLE block when the visible tests are empty', () => {
  const u = edgeTestsMessages(TASK, '  ', 8)[1].content;
  assert.ok(!u.includes('EXAMPLE'));
});

// ---- escaped newlines and repeated requires ----

test('unescape: a one-line test with literal \\n compiles after normalize and gets real newlines', () => {
  const out = normalizeEdgeTest("const assert=require('assert');\\nassert.strictEqual(1,1);\\n", 'javascript');
  assert.strictEqual(testSyntaxError(out), null);
  assert.ok(out.includes('\n'));
  assert.ok(!out.includes('\\n'));
  assert.ok(out.includes("assert.strictEqual(1,1);"));
});

test('dedup: two identical const require lines become one and the test compiles', () => {
  const src = "const assert = require('assert');\nconst assert = require('assert');\nassert.ok(true);";
  const out = normalizeEdgeTest(src, 'javascript');
  assert.strictEqual(testSyntaxError(out), null);
  assert.strictEqual(out.split("const assert = require('assert');").length - 1, 1);
});

test('a test with real newlines and a non-syntax error is not changed', () => {
  const src = "const s = require('./solution');\nassert.ok(s.add(1,1) === 2);\nthrow new Error('x');";
  assert.strictEqual(normalizeEdgeTest(src, 'javascript'), src);
});

// ---- repeated declarations of top-level require lines ----

test('normalize: const test = require + const { test } = require -> compiles', () => {
  const src = "const test = require('node:test');\nconst { test } = require('node:test');\ntest('a', () => {});";
  const out = normalizeEdgeTest(src, 'javascript');
  assert.strictEqual(testSyntaxError(out), null);
  assert.strictEqual((out.match(/require\('node:test'\)/g) || []).length, 1);
});

test('normalize: destructuring with test, describe, then const test = require -> compiles', () => {
  const src = "const { test, describe } = require('node:test');\nconst test = require('node:test');\ntest('a', () => {});";
  const out = normalizeEdgeTest(src, 'javascript');
  assert.strictEqual(testSyntaxError(out), null);
});

test('normalize: a correct test is not changed', () => {
  const src = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('a', () => { assert.ok(1); });";
  assert.strictEqual(normalizeEdgeTest(src, 'javascript'), src);
});

test('normalize: a later const test = ... with the same name is dropped when the result compiles', () => {
  const src = "const test = require('node:test');\nconst test = 5;\ntest('a', () => {});";
  const out = normalizeEdgeTest(src, 'javascript');
  assert.strictEqual(testSyntaxError(out), null);
  assert.ok(!/const test = 5/.test(out));
});
