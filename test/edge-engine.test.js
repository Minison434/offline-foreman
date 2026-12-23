const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'edge-'));

const TASK = {
  title: 'add', role: 'coder', goal: 'add two numbers', inputs: [], constraints: [], acceptance: ['add(1,2) is 3'],
  output_format: 'code', language: 'javascript', tests: "const s=require('./solution');require('assert').strictEqual(s.add(1,2),3);", skill: '', reply_language: '', source: '',
};
const MAIN = TASK.tests;
const GOOD_SELF = "const assert = require('node:assert');\nconst s = require('./solution');\nassert.strictEqual(s.add(1, 2), 3);";
const FAIL = { ok: false, output: 'AssertionError: bad' };
const OK = { ok: true, output: '' };

/** A worker answer: the matrix, the module (body), and the selftest block. */
const answer = (body, selftest = GOOD_SELF) => [
  'MATRIX:', '- add(1,2) -> 3', '',
  '```javascript', body, '```', '',
  '```javascript selftest', selftest, '```',
].join('\n');

/** A candidate that passes the edge tests with these tags: the runner looks for "ok:<tag>" in the code. */
const WITH = (...tags) => `exports.add = (a, b) => a + b; // ${tags.map((t) => `ok:${t}`).join(' ')}`;
/** An edge test with a tag: "// tag:<name>" at its end. */
const edge = (tag) => `const s=require('./solution');require('assert').strictEqual(s.add(-1,1),0); // tag:${tag}`;

/**
 * The fake runner. The visible tests fail on code with BAD. An edge test with tag T passes on code with ok:T;
 * the oracle (code with ORACLE) fails the edge test tagged orc. A selftest with SELFBAD fails.
 */
function runner({ tests, code }) {
  if (tests === MAIN) return code.includes('BAD') ? FAIL : OK;
  if (code.includes('ORACLE')) {
    const m = /\/\/ tag:(\w+)/.exec(tests);
    return m && m[1] === 'orc' ? FAIL : OK;
  }
  const m = /\/\/ tag:(\w+)/.exec(tests);
  if (m) return code.includes(`ok:${m[1]}`) ? OK : { ok: false, output: `AssertionError: edge ${m[1]}` };
  return tests.includes('SELFBAD') ? FAIL : OK;
}

/**
 * [answers]: worker answers in call order (the last one repeats); [fixAnswers] go after them.
 * [edgeTests]: the strings the reviewer model returns as edge tests; [edgeError]: makes the edge call fail.
 */
function build({ task = TASK, answers, fixAnswers = [], edgeTests = [], edgeError = null, edgeRaw = null, settings = {} }) {
  const calls = { worker: [], reviewer: [], edge: [] };
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 2, ...settings }),
    dataDir: tmp(),
    runTests: async (args) => runner(args),
    chat: async (req, _s, opts) => {
      if (req.format && req.format.properties && req.format.properties.tests) {
        calls.edge.push(req);
        if (edgeError) throw edgeError;
        return { content: edgeRaw !== null ? edgeRaw : JSON.stringify({ tests: edgeTests }) };
      }
      if (req.format) {
        calls.reviewer.push(req.messages);
        return { content: JSON.stringify({ verdict: 'ok', issues: [] }) };
      }
      calls.worker.push(req.messages);
      const all = [...answers, ...fixAnswers];
      const a = all[Math.min(calls.worker.length - 1, all.length - 1)];
      if (a instanceof Error) throw a;
      opts?.onToken?.({ content: a, thinking: '' });
      return { content: a, thinking: '' };
    },
  });
  return { eng, calls };
}

async function run(args, settings) {
  const { eng, calls } = build({ ...args, settings: { ...(args.settings || {}), ...(settings || {}) } });
  const events = [];
  await eng.run(args.task || TASK, (e) => events.push(e));
  return { events, calls };
}

const TAGS3 = [edge('e1'), edge('e2'), edge('e3')];

test('a) the edge request goes to the reviewer model; edge-tests reports generated and kept', async () => {
  const { events, calls } = await run({ answers: [answer(WITH('e1')), answer(WITH('e1'))], edgeTests: TAGS3 });
  assert.strictEqual(calls.edge.length, 1);
  assert.strictEqual(calls.edge[0].model, defaults().reviewerModel);
  const ev = events.find((e) => e.type === 'edge-tests');
  assert.ok(ev);
  assert.deepStrictEqual({ generated: ev.generated, kept: ev.kept, droppedOracle: ev.droppedOracle }, { generated: 3, kept: 3, droppedOracle: 0 });
  assert.deepStrictEqual(events.find((e) => e.type === 'candidates').edgeScores, [1, 1]);
  assert.strictEqual(events.at(-1).verified, true);
});

const TASK_ORACLE = {
  ...TASK,
  goal: 'refactor add without changing its behaviour',
  inputs: ['```javascript\n// ORACLE\nexports.add = (a, b) => a + b;\n```'],
};
const EDGE_WITH_ORC = [edge('orc'), edge('e2'), edge('e3')];

test('b) with a behaviour-keeping task, a test that fails on the original code is dropped', async () => {
  const { events } = await run({ task: TASK_ORACLE, answers: [answer(WITH('e2', 'e3')), answer(WITH('e2'))], edgeTests: EDGE_WITH_ORC });
  const ev = events.find((e) => e.type === 'edge-tests');
  assert.deepStrictEqual({ generated: ev.generated, kept: ev.kept, droppedOracle: ev.droppedOracle }, { generated: 3, kept: 2, droppedOracle: 1 });
  assert.ok(ev.kept < ev.generated);
});

test('b) without "keep the behaviour" in the task the oracle is not used: nothing is dropped', async () => {
  const task = { ...TASK_ORACLE, goal: 'add two numbers' };
  const { events } = await run({ task, answers: [answer(WITH('e2', 'e3')), answer(WITH('e2'))], edgeTests: EDGE_WITH_ORC });
  const ev = events.find((e) => e.type === 'edge-tests');
  assert.deepStrictEqual({ generated: ev.generated, kept: ev.kept, droppedOracle: ev.droppedOracle }, { generated: 3, kept: 3, droppedOracle: 0 });
});

test('c) the edge pass count picks the winner: the longer candidate that passes more edge tests wins; without edge tests the shorter one does', async () => {
  const answers = [
    answer(WITH('e1')),
    answer('exports.add = (a, b) => a + b; // a long note for the second candidate ok:e1 ok:e2 ok:e3'),
  ];
  const withEdge = await run({ answers, edgeTests: TAGS3 });
  const cands = withEdge.events.find((e) => e.type === 'candidates');
  assert.deepStrictEqual(cands.scores, [3, 3]);
  assert.deepStrictEqual(cands.edgeScores, [1, 3]);
  assert.strictEqual(cands.winner, 1);
  assert.ok(withEdge.calls.reviewer[0].at(-1).content.includes('a long note'));

  const without = await run({ answers, edgeTests: TAGS3 }, { edgeTests: false });
  const cands2 = without.events.find((e) => e.type === 'candidates');
  assert.strictEqual(cands2.winner, 0);
});

test('d) the winner fails an edge test; the fix answer passes them all and becomes the answer', async () => {
  const fixed = answer('exports.add = (a, b) => a + b; // FIXED ok:e1 ok:e2 ok:e3');
  const { events, calls } = await run({
    answers: [answer(WITH('e1')), answer(WITH())],
    fixAnswers: [fixed],
    edgeTests: TAGS3,
  });
  assert.strictEqual(calls.worker.length, 3);
  assert.match(calls.worker[2].at(-1).content, /fails these extra edge-case tests/);
  assert.match(calls.worker[2].at(-1).content, /edge e2/);
  const fixEv = events.find((e) => e.type === 'edge-fix');
  assert.deepStrictEqual({ round: fixEv.round, before: fixEv.before, after: fixEv.after }, { round: 1, before: 1, after: 3 });
  assert.ok(calls.reviewer[0].at(-1).content.includes('FIXED'));
  assert.ok(events.at(-1).content.includes('FIXED'));
  assert.strictEqual(events.at(-1).verified, true);
});

test('e) edgeFixRounds 0: no fix round, the worker is called only for the candidates', async () => {
  const { events, calls } = await run({
    answers: [answer(WITH('e1')), answer(WITH())],
    fixAnswers: [answer('exports.add = (a, b) => a + b; // FIXED ok:e1 ok:e2 ok:e3')],
    edgeTests: TAGS3,
  }, { edgeFixRounds: 0 });
  assert.strictEqual(calls.worker.length, 2);
  assert.ok(!events.some((e) => e.type === 'edge-fix'));
  assert.strictEqual(events.at(-1).verified, true);
});

test('f) edgeTests false: no edge request and no edge-tests events', async () => {
  const { events, calls } = await run({ answers: [answer(WITH('e1')), answer(WITH('e1'))], edgeTests: TAGS3 }, { edgeTests: false });
  assert.strictEqual(calls.edge.length, 0);
  assert.ok(!events.some((e) => e.type === 'edge-tests' || e.type === 'edge-fix'));
  assert.ok(events.some((e) => e.type === 'candidates'));
  assert.strictEqual(events.at(-1).verified, true);
});

test('g) the edge call fails: the error is reported and the candidates work as before', async () => {
  const { events, calls } = await run({
    answers: [answer(WITH()), answer(WITH())],
    edgeTests: TAGS3,
    edgeError: new Error('edge boom'),
  });
  const ev = events.find((e) => e.type === 'edge-tests');
  assert.ok(ev);
  assert.match(ev.error, /edge boom/);
  assert.strictEqual(ev.generated, undefined);
  const cands = events.find((e) => e.type === 'candidates');
  assert.deepStrictEqual(cands.scores, [3, 3]);
  assert.strictEqual(cands.winner, 0);
  assert.strictEqual(calls.worker.length, 2);
  assert.strictEqual(events.at(-1).verified, true);
});

test('h) all candidates pass every edge test: the edge-tests event says nonDiscriminating with generated and kept', async () => {
  const { events } = await run({ answers: [answer(WITH('e1', 'e2', 'e3')), answer(WITH('e1', 'e2', 'e3'))], edgeTests: TAGS3 });
  assert.deepStrictEqual(events.find((e) => e.type === 'candidates').edgeScores, [3, 3]);
  const flag = events.filter((e) => e.type === 'edge-tests' && e.nonDiscriminating === true);
  assert.strictEqual(flag.length, 1);
  assert.deepStrictEqual({ generated: flag[0].generated, kept: flag[0].kept }, { generated: 3, kept: 3 });
  assert.strictEqual(events.at(-1).verified, true);
});

test('h) the candidates differ on the edge tests: no nonDiscriminating event', async () => {
  const { events } = await run({ answers: [answer(WITH('e1')), answer(WITH('e1', 'e2', 'e3'))], edgeTests: TAGS3 });
  assert.ok(!events.some((e) => e.type === 'edge-tests' && e.nonDiscriminating));
});

test('i) winner has no edge failures: no fix round and no extra worker call', async () => {
  const { events, calls } = await run({
    answers: [answer(WITH('e1', 'e2', 'e3')), answer(WITH('e1', 'e2', 'e3'))],
    fixAnswers: [answer('exports.add = (a, b) => a + b; // FIXED ok:e1 ok:e2 ok:e3')],
    edgeTests: TAGS3,
  });
  assert.strictEqual(calls.worker.length, 2);
  assert.ok(!events.some((e) => e.type === 'edge-fix'));
});

test('i) no edge tests kept: no fix round and no extra worker call', async () => {
  const { events, calls } = await run({
    answers: [answer(WITH()), answer(WITH())],
    fixAnswers: [answer('exports.add = (a, b) => a + b; // FIXED')],
    edgeTests: [],
  });
  assert.strictEqual(calls.edge.length, 1);
  assert.strictEqual(calls.worker.length, 2);
  assert.ok(!events.some((e) => e.type === 'edge-fix'));
});

test('i) all candidates equal and all miss the same edge tests: the fix round still runs (not blocked)', async () => {
  const { events, calls } = await run({
    answers: [answer(WITH('e1')), answer(WITH('e1'))],
    fixAnswers: [answer('exports.add = (a, b) => a + b; // FIXED ok:e1 ok:e2 ok:e3')],
    edgeTests: TAGS3,
  });
  assert.deepStrictEqual(events.find((e) => e.type === 'candidates').edgeScores, [1, 1]);
  assert.strictEqual(calls.worker.length, 3);
  assert.ok(events.some((e) => e.type === 'edge-fix' && e.round === 1));
});

test('j) the edge answer is not a JSON list: edge-tests has generated 0 and rawHead with the first 300 chars', async () => {
  const garbage = 'Вот мои тесты: ' + 'x'.repeat(400);
  const { events } = await run({ answers: [answer(WITH('e1')), answer(WITH('e1'))], edgeRaw: garbage });
  const ev = events.find((e) => e.type === 'edge-tests');
  assert.strictEqual(ev.generated, 0);
  assert.strictEqual(ev.rawHead, garbage.slice(0, 300));
  assert.strictEqual(ev.rawHead.length, 300);
});
