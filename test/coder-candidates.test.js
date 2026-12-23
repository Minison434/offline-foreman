const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { candidateOptions, scoreCandidate, pickCandidate } = require('../src/main/codermatrix');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-'));

// ---- pure functions ----

test('candidateOptions: the first candidate is the plain request, then temperatures in turn with their own seeds', () => {
  const o = candidateOptions(3);
  assert.strictEqual(o.length, 3);
  assert.deepStrictEqual(o[0], {});
  assert.deepStrictEqual(o[1], { temperature: 0.5, seed: 1001 });
  assert.deepStrictEqual(o[2], { temperature: 0.8, seed: 1002 });
  assert.strictEqual(candidateOptions(5)[4].temperature, 0.5);
  assert.strictEqual(candidateOptions(5)[4].seed, 1004);
});

test('candidateOptions: n below 1 or not a number gives one plain request', () => {
  assert.deepStrictEqual(candidateOptions(0), [{}]);
  assert.deepStrictEqual(candidateOptions(-2), [{}]);
  assert.deepStrictEqual(candidateOptions(NaN), [{}]);
  assert.deepStrictEqual(candidateOptions('3'), [{}]);
  assert.deepStrictEqual(candidateOptions(undefined), [{}]);
});

test('scoreCandidate: no code is -1; green tests give 2, a green selftest 1 more; null selfOk gives nothing', () => {
  assert.strictEqual(scoreCandidate({ hasCode: false, testsOk: true, selfOk: true }), -1);
  assert.strictEqual(scoreCandidate({ hasCode: true, testsOk: true, selfOk: true }), 3);
  assert.strictEqual(scoreCandidate({ hasCode: true, testsOk: true, selfOk: null }), 2);
  assert.strictEqual(scoreCandidate({ hasCode: true, testsOk: false, selfOk: true }), 1);
  assert.strictEqual(scoreCandidate({ hasCode: true, testsOk: false, selfOk: false }), 0);
  assert.strictEqual(scoreCandidate({ hasCode: true, testsOk: false }), 0);
});

test('pickCandidate: the highest score wins; a tie goes to the shorter code; a tie in length to the smaller index', () => {
  assert.strictEqual(pickCandidate([{ index: 0, score: 2, length: 10 }, { index: 1, score: 3, length: 50 }]), 1);
  assert.strictEqual(pickCandidate([{ index: 0, score: 2, length: 30 }, { index: 1, score: 2, length: 20 }]), 1);
  assert.strictEqual(pickCandidate([{ index: 2, score: 2, length: 20 }, { index: 0, score: 2, length: 20 }]), 0);
  assert.strictEqual(pickCandidate([]), -1);
  assert.strictEqual(pickCandidate(null), -1);
});

// ---- engine: best of N in the coder branch ----
const TASK = {
  title: 'add', role: 'coder', goal: 'add two numbers', inputs: [], constraints: [], acceptance: ['add(1,2) is 3'],
  output_format: 'code', language: 'javascript', tests: "const s=require('./solution');require('assert').strictEqual(s.add(1,2),3);", skill: '', reply_language: '', source: '',
};
const MAIN = TASK.tests;
const GOOD_SELF = "const assert = require('node:assert');\nconst s = require('./solution');\nassert.strictEqual(s.add(1, 2), 3);";
const SELF_BAD = `${GOOD_SELF}\n// SELFBAD`;
const GOOD = 'exports.add = (a, b) => a + b;';
/** A worker answer: the matrix, the module (body), and the selftest block. */
const answer = (body, selftest = GOOD_SELF) => [
  'MATRIX:', '- add(1,2) -> 3', '',
  '```javascript', body, '```', '',
  '```javascript selftest', selftest, '```',
].join('\n');

/**
 * The runner tells candidates apart by their code: a body with BAD fails the manager's tests,
 * a selftest with SELFBAD fails the selftest. An Error in [answers] makes that worker call fail.
 */
function build({ answers, settings = {}, fixAnswers = [] }) {
  const calls = { worker: [], reviewer: [] };
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, edgeTests: false, ...settings }),
    dataDir: tmp(),
    runTests: async ({ tests, code }) => {
      const bad = tests === MAIN ? code.includes('BAD') : tests.includes('SELFBAD');
      return bad ? { ok: false, output: 'AssertionError: bad' } : { ok: true, output: '' };
    },
    chat: async (req, _s, opts) => {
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

test('engine: the first green candidate wins; the reviewer and the verdict see only the winner', async () => {
  const { eng, calls } = build({
    answers: [
      answer('exports.add = (a, b) => a + b; // BAD'),
      answer('exports.add = (a, b) => a + b; // one'),
      answer('exports.add = (a, b) => a + b; // two'),
    ],
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(calls.worker.length, 3);
  assert.strictEqual(calls.reviewer.length, 1);
  assert.ok(calls.reviewer[0].at(-1).content.includes('// one'));
  assert.ok(!calls.reviewer[0].at(-1).content.includes('// two'));
  const cands = events.filter((e) => e.type === 'candidates');
  assert.strictEqual(cands.length, 1);
  assert.strictEqual(cands[0].count, 3);
  assert.strictEqual(cands[0].winner, 1);
  assert.strictEqual(events.filter((e) => e.type === 'candidate').length, 3);
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).verified, true);
});

test('engine: a tie on the tests goes to the shorter code', async () => {
  const { eng, calls } = build({
    answers: [
      answer('exports.add = (a, b) => a + b; // a much longer comment that makes this code longer than the next one'),
      answer(GOOD),
      answer('exports.add = (a, b) => a + b; // BAD'),
    ],
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const cands = events.find((e) => e.type === 'candidates');
  assert.deepStrictEqual(cands.scores, [3, 3, 1]);
  assert.strictEqual(cands.winner, 1);
  assert.ok(!calls.reviewer[0].at(-1).content.includes('a much longer comment'));
  assert.strictEqual(events.at(-1).verified, true);
});

test('engine: all candidates fail the tests, then the normal fix round runs on the best one', async () => {
  const { eng, calls } = build({
    answers: [answer('exports.add = (a, b) => a - b; // BAD0'), answer('exports.add = (a, b) => a - b; // BAD1'), answer('exports.add = (a, b) => a - b; // BAD2')],
    fixAnswers: [answer(GOOD)],
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.ok(events.some((e) => e.type === 'candidates'));
  assert.strictEqual(calls.worker.length, 4);
  assert.match(calls.worker[3].at(-1).content, /the tests failed/);
  assert.ok(events.some((e) => e.type === 'attempt' && e.n === 2));
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).verified, true);
});

test('engine: coderCandidates 1 gives one worker call and no candidate events', async () => {
  const { eng, calls } = build({ answers: [answer(GOOD)], settings: { coderCandidates: 1 } });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(calls.worker.length, 1);
  assert.ok(!events.some((e) => e.type === 'candidates' || e.type === 'candidate'));
  assert.strictEqual(events.at(-1).verified, true);
});

test('engine: a green selftest of a candidate ranks it higher', async () => {
  const { eng, calls } = build({
    answers: [
      answer('exports.add = (a, b) => a + b; // selftest red', SELF_BAD),
      answer('exports.add = (a, b) => a + b; // both green'),
      answer('exports.add = (a, b) => a + b; // BAD', GOOD_SELF),
    ],
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const cands = events.find((e) => e.type === 'candidates');
  assert.deepStrictEqual(cands.scores, [2, 3, 1]);
  assert.strictEqual(cands.winner, 1);
  assert.ok(calls.reviewer[0].at(-1).content.includes('both green'));
});

test('engine: a candidate whose chat call fails is skipped and never wins', async () => {
  const { eng, calls } = build({
    answers: [new Error('boom'), answer('exports.add = (a, b) => a + b; // one'), answer('exports.add = (a, b) => a + b; // two')],
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const cands = events.find((e) => e.type === 'candidates');
  assert.deepStrictEqual(cands.scores, [-1, 3, 3]);
  assert.strictEqual(cands.winner, 1);
  assert.strictEqual(calls.worker.length, 3);
  assert.strictEqual(events.at(-1).verified, true);
});
