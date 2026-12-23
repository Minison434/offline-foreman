const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { extractCode, runTests } = require('../src/main/checks');
const { parseReview, reviewMessages, fixPrompt } = require('../src/main/reviewer');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
const task = {
  title: 'add', role: 'coder', goal: 'add two numbers', inputs: [], constraints: [], acceptance: ['add(1,2) is 3'],
  output_format: 'code', language: 'javascript', tests: "const s=require('./solution');require('assert').strictEqual(s.add(1,2),3);",
};
const block = (body) => '```javascript\n' + body + '\n```';
const BAD = block('exports.add = (a, b) => a - b;');
const GOOD = block('exports.add = (a, b) => a + b;');

/** Engine with scripted worker answers and reviewer verdicts. */
function build({ answers, verdicts, settings = {}, tests }) {
  const calls = { worker: [], reviewer: 0, tests: 0 };
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 1, ...settings }),
    dataDir: tmp(),
    runTests: tests || (async ({ code }) => { calls.tests += 1; return code.includes('a + b') ? { ok: true, output: '' } : { ok: false, output: 'AssertionError: 3 !== -1' }; }),
    chat: async (req, _s, opts) => {
      if (req.format) {
        const v = verdicts[Math.min(calls.reviewer, verdicts.length - 1)];
        calls.reviewer += 1;
        return { content: typeof v === 'string' ? v : JSON.stringify(v) };
      }
      calls.worker.push(req.messages);
      const text = answers[Math.min(calls.worker.length - 1, answers.length - 1)];
      opts?.onToken?.({ content: text, thinking: '' });
      return { content: text, thinking: '' };
    },
  });
  return { eng, calls, events };
}
const OK = { verdict: 'ok', issues: [] };

test('extractCode takes the last block of the language, else an untagged one', () => {
  assert.strictEqual(extractCode('a\n```js\nx\n```\nb\n```javascript\ny\n```', 'javascript'), 'y\n');
  assert.strictEqual(extractCode('```\nz\n```', 'javascript'), 'z\n');
  assert.strictEqual(extractCode('no code', 'javascript'), null);
});

test('runTests passes, fails, times out, and hides the environment', async () => {
  const pass = await runTests({ code: 'exports.a=1', tests: "require('assert').strictEqual(require('./solution').a,1)" });
  assert.strictEqual(pass.ok, true);
  const fail = await runTests({ code: 'exports.a=2', tests: "require('assert').strictEqual(require('./solution').a,1)" });
  assert.strictEqual(fail.ok, false);
  assert.match(fail.output, /AssertionError/);
  const slow = await runTests({ code: '', tests: 'setInterval(() => {}, 1000)', timeoutSec: 1 });
  assert.deepStrictEqual([slow.ok, slow.timedOut], [false, true]);
  process.env.HUB_SECRET_PROBE = 'leak';
  const env = await runTests({ code: '', tests: "if (process.env.HUB_SECRET_PROBE) throw new Error('leaked')" });
  delete process.env.HUB_SECRET_PROBE;
  assert.strictEqual(env.ok, true);
});

test('parseReview and prompts', () => {
  assert.deepStrictEqual(parseReview('{"verdict":"ok","issues":[]}'), { verdict: 'ok', issues: [] });
  assert.deepStrictEqual(parseReview('{"verdict":"problem","issues":["off by one"]}'), { verdict: 'problem', issues: ['off by one'] });
  assert.strictEqual(parseReview('{"verdict":"problem","issues":[]}').issues.length, 1);
  assert.strictEqual(parseReview('not json').verdict, 'unclear');
  assert.match(reviewMessages(task, 'ANSWER')[1].content, /ANSWER/);
  assert.match(fixPrompt(['a', 'b']), /- a\n- b/);
});

test('loop: failing tests send the failure back and the second answer is verified', async () => {
  const { eng, calls, events } = build({ answers: [BAD, GOOD], verdicts: [OK] });
  await eng.run(task, (e) => events.push(e));
  const done = events.at(-1);
  assert.deepStrictEqual([done.type, done.verified, done.attempts], ['done', true, 2]);
  assert.strictEqual(calls.worker.length, 2);
  const fixMsg = calls.worker[1].at(-1).content;
  assert.match(fixMsg, /AssertionError: 3 !== -1/);
  assert.strictEqual(calls.worker[1].at(-2).content, BAD); // the worker sees its own earlier answer
  assert.strictEqual(calls.reviewer, 1); // the reviewer only runs once the tests pass
  assert.deepStrictEqual(events.filter((e) => e.type === 'tests').map((e) => e.ok), [false, true]);
});

test('loop: the attempt limit stops a worker that cannot fix its answer', async () => {
  const { eng, calls, events } = build({ answers: [BAD], verdicts: [OK], settings: { maxFixAttempts: 2 } });
  await eng.run(task, (e) => events.push(e));
  const done = events.at(-1);
  assert.deepStrictEqual([done.type, done.verified, done.attempts], ['done', false, 2]);
  assert.strictEqual(calls.worker.length, 2);
  assert.ok(done.problems.length > 0);
});

test('loop: a reviewer problem triggers a fix, then ok ends it', async () => {
  const { eng, calls, events } = build({
    answers: ['first', 'second'],
    verdicts: [{ verdict: 'problem', issues: ['misses the empty case'] }, OK],
    settings: { allowTestRun: false },
    tests: async () => { throw new Error('tests must not run'); },
  });
  await eng.run(task, (e) => events.push(e));
  assert.deepStrictEqual([events.at(-1).verified, events.at(-1).attempts], [true, 2]);
  assert.match(calls.worker[1].at(-1).content, /misses the empty case/);
});

test('loop: one attempt means no fixing, and an unreadable review is not a pass', async () => {
  const { eng, calls, events } = build({ answers: ['x'], verdicts: ['garbage'], settings: { maxFixAttempts: 1, allowTestRun: false } });
  await eng.run(task, (e) => events.push(e));
  const done = events.at(-1);
  assert.deepStrictEqual([done.verified, done.attempts, done.problems.length], [false, 1, 0]);
  assert.strictEqual(calls.worker.length, 1);
});

test('loop: reviewer and tests off gives a plain unchecked result', async () => {
  const { eng, events } = build({ answers: ['x'], verdicts: [OK], settings: { reviewEnabled: false, allowTestRun: false } });
  await eng.run(task, (e) => events.push(e));
  assert.deepStrictEqual([events.at(-1).verified, events.at(-1).checked], [false, false]);
});

test('loop: board nodes get the reviewer and tests under the worker', async () => {
  const nodes = [];
  const { eng } = build({ answers: [GOOD], verdicts: [OK] });
  const eng2 = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true }),
    dataDir: tmp(),
    onNode: (n) => nodes.push(n),
    runTests: async () => ({ ok: true, output: '' }),
    chat: async (req) => (req.format ? { content: JSON.stringify(OK) } : { content: GOOD }),
  });
  void eng;
  await eng2.run(task, () => {});
  const kids = nodes.filter((n) => n.parent && n.parent.startsWith('worker-')).map((n) => n.role);
  assert.deepStrictEqual(kids, ['tests', 'reviewer']);
});

test('worker request carries the answer cap and thinking switch', async () => {
  const seen = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, maxAnswerTokens: 1234, workerThinking: false }),
    dataDir: tmp(),
    chat: async (req) => { seen.push(req); return { content: 'x' }; },
  });
  await eng.run(task, () => {});
  assert.strictEqual(seen[0].options.num_predict, 1234);
  assert.strictEqual(seen[0].think, false);
});

test('loop: a broken request costs one attempt, the next one succeeds; a kill still ends the task', async () => {
  let n = 0;
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, allowTestRun: false, maxFixAttempts: 3 }),
    dataDir: tmp(),
    chat: async () => { n += 1; if (n === 1) throw new TypeError('terminated'); return { content: 'fine' }; },
  });
  await eng.run(task, (e) => events.push(e));
  assert.deepStrictEqual(events.filter((e) => e.type === 'retry').map((e) => e.message), ['terminated']);
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).attempts, 2);

  const failing = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, maxFixAttempts: 2 }),
    dataDir: tmp(),
    chat: async () => { throw new TypeError('terminated'); },
  });
  const ev2 = [];
  await failing.run(task, (e) => ev2.push(e));
  assert.deepStrictEqual([ev2.at(-1).type, ev2.at(-1).message], ['error', 'terminated']); // out of attempts: the error is reported
});

test('loop: a test script that does not compile is repaired before any worker attempt is wasted', async () => {
  const broken = "const s = require('./solution'); s.add('1,)\", 2);";
  const fixed = "const s = require('./solution'); require('assert').strictEqual(s.add(1, 2), 3);";
  const calls = { worker: 0, tests: [] };
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 1, reviewEnabled: false }),
    dataDir: tmp(),
    runTests: async ({ tests }) => { calls.tests.push(tests); return { ok: true, output: '' }; },
    chat: async (req) => {
      if (/repair Node\.js test scripts/.test(req.messages[0].content)) return { content: block(fixed) };
      calls.worker += 1;
      return { content: GOOD };
    },
  });
  await eng.run({ ...task, tests: broken }, (e) => events.push(e));
  assert.strictEqual(events.filter((e) => e.type === 'tests-repair').length, 1);
  assert.deepStrictEqual(calls.tests.map((x) => x.trim()), [fixed]); // the repaired script, not the broken one, ran
  assert.deepStrictEqual([events.at(-1).verified, events.at(-1).attempts], [true, 1]);
});

test('loop: tests that stay broken are dropped, and the worker is not blamed', async () => {
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, reviewEnabled: false }),
    dataDir: tmp(),
    runTests: async () => { throw new Error('must not run broken tests'); },
    chat: async (req) => (/repair Node\.js test scripts/.test(req.messages[0].content) ? { content: block("s.add('1,)\", 2);") } : { content: GOOD }),
  });
  await eng.run({ ...task, tests: "s.add('1,)\", 2);" }, (e) => events.push(e));
  assert.strictEqual(events.filter((e) => e.type === 'tests-repair').length, 2);
  assert.strictEqual(events.filter((e) => e.type === 'tests-skipped').length, 1);
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).attempts, 1);
});

const { failLocation, dropLine, parseArbiter } = require('../src/main/reviewer');

test('arbiter helpers: stack line, dropping one assertion, reading the verdict', () => {
  assert.strictEqual(failLocation('AssertionError\n    at Object.<anonymous> (C:/Temp/hub-test-x/tests.js:7:10)'), 7);
  assert.strictEqual(failLocation('no stack'), null);
  const tests = "const s = require('./solution');\nconst assert = require('assert');\nassert.strictEqual(s.f(1), 2);\nassert.strictEqual(s.f(2), 5); // wrong\n";
  const cut = dropLine(tests, 4);
  assert.ok(cut.includes('// dropped') && cut.includes('s.f(1), 2'));
  assert.strictEqual(dropLine(tests, 1), null); // not an assertion
  assert.strictEqual(dropLine(tests, 99), null);
  const v = parseArbiter('{"reason":"r","correct_value":"4","expected_is_correct":false,"comparison_is_valid":true,"fixed_line":""}');
  assert.deepStrictEqual([v.correct, v.reason, v.value, v.comparisonValid, v.fixedLine], [false, 'r', '4', true, '']);
  assert.strictEqual(parseArbiter('{"reason":"r","correct_value":"1","expected_is_correct":true,"comparison_is_valid":false,"fixed_line":"  if (a.toString() != b.toString()) throw Exception(\'x\');"}').fixedLine.startsWith('if (a.toString()'), true);
  assert.strictEqual(parseArbiter('{"reason":"r","correct_value":"1","expected_is_correct":true,"comparison_is_valid":false,"fixed_line":"two\\nlines"}').fixedLine, ''); // one line only
  assert.strictEqual(parseArbiter('nope').correct, null);
});

function arbiterScenario({ verdict, runs }) {
  const events = [];
  const tests = "const s = require('./solution');\nconst assert = require('assert');\nassert.strictEqual(s.f(1), 2);\nassert.strictEqual(s.f(2), 5);\n";
  let call = 0;
  const calls = { arbiter: 0, worker: 0, tests: [] };
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, reviewEnabled: false, maxFixAttempts: 4 }),
    dataDir: tmp(),
    runTests: async ({ tests: t }) => {
      calls.tests.push(t);
      call += 1;
      return runs(call, t);
    },
    chat: async (req) => {
      if (req.format && req.format.required && req.format.required.includes('expected_is_correct')) { calls.arbiter += 1; return { content: JSON.stringify(verdict) }; }
      calls.worker += 1;
      return { content: block('exports.f = (x) => x + 1;') };
    },
  });
  return { eng, events, calls, tests };
}
const FAIL4 = { ok: false, output: 'AssertionError: 3 !== 5\n    at Object.<anonymous> (C:/Temp/hub-test-x/tests.js:4:8)' };

test('arbiter: a test that is wrong twice is dropped and the code is not blamed', async () => {
  const { eng, events, calls, tests } = arbiterScenario({
    verdict: { reason: 'f(2) = 2 + 1 = 3', correct_value: '3', expected_is_correct: false },
    runs: (n, t) => (t.includes('// dropped') ? { ok: true, output: '' } : FAIL4),
  });
  await eng.run({ ...task, tests }, (e) => events.push(e));
  assert.strictEqual(calls.arbiter, 1);
  assert.deepStrictEqual(events.filter((e) => e.type === 'tests-arbiter').map((e) => [e.line, e.wrong]), [[4, true]]);
  const done = events.at(-1);
  assert.deepStrictEqual([done.verified, done.attempts], [true, 2]); // attempt 1 failed, attempt 2 hit the same line, arbiter dropped it
});

test('arbiter: a right test stands and the worker keeps being asked to fix', async () => {
  const { eng, events, calls, tests } = arbiterScenario({ verdict: { reason: 'f(2) should be 5', correct_value: '5', expected_is_correct: true }, runs: () => FAIL4 });
  await eng.run({ ...task, tests }, (e) => events.push(e));
  assert.strictEqual(calls.arbiter, 1); // asked once per assertion, not on every attempt
  assert.ok(events.filter((e) => e.type === 'tests-arbiter').every((e) => e.wrong === false));
  assert.strictEqual(events.at(-1).verified, false);
  assert.strictEqual(events.at(-1).attempts, 4);
});

test('a code task delivers only the final code block; the raw answer is kept', async () => {
  const chatty = `Let me think about this.\n\n${block('exports.add = (a, b) => a - b; // first idea')}\n\nOn reflection, that is wrong. Final version:\n\n${GOOD}\n\nThis adds the numbers.`;
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: false, reviewEnabled: false }),
    dataDir: tmp(),
    chat: async () => ({ content: chatty }),
  });
  await eng.run(task, (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(done.content, GOOD.replace(/\n```$/, '\n```'));
  assert.ok(!done.content.includes('Let me think') && !done.content.includes('first idea'));
  assert.strictEqual(done.raw, chatty);
  // a non-code task keeps the whole answer
  const eng2 = createEngine({ getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false }), dataDir: tmp(), chat: async () => ({ content: 'plain words' }) });
  const ev2 = [];
  await eng2.run({ ...task, language: 'none', tests: '' }, (e) => ev2.push(e));
  assert.strictEqual(ev2.at(-1).content, 'plain words');
});

const { replaceLine } = require('../src/main/reviewer');

test('replaceLine swaps one line and keeps its indentation', () => {
  assert.strictEqual(replaceLine('a\n  b\nc', 2, 'B2'), 'a\n  B2\nc');
  assert.strictEqual(replaceLine('a\nb', 5, 'x'), null);
  assert.strictEqual(replaceLine('a\nb', 1, '  '), null);
});

// the engine skips tests when no dart runtime is on PATH (engine.js noRuntime gate), so this scenario needs dart; it is green on a machine with dart
const { canRun } = require('../src/main/checks');
test('arbiter: a right value in a broken comparison gets the corrected line, then the code passes', { skip: !canRun('dart') && 'needs a dart runtime on PATH' }, async () => {
  const dartTests = "import 'solution.dart';\nvoid main() {\n  var r = f();\n  if (r != {'a': 1}) throw Exception('x');\n}\n";
  const events = [];
  const ran = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, reviewEnabled: false, maxFixAttempts: 4 }),
    dataDir: tmp(),
    runTests: async ({ tests: t }) => {
      ran.push(t);
      return t.includes('toString()') ? { ok: true, output: '' } : { ok: false, output: 'Exception: x\n#0 main (file:///C:/T/tests.dart:4:7)' };
    },
    chat: async (req) => {
      if (req.format && req.format.required && req.format.required.includes('expected_is_correct')) {
        return { content: JSON.stringify({ reason: 'value fine, but Map == compares identity', correct_value: "{'a': 1}", expected_is_correct: true, comparison_is_valid: false, fixed_line: "if (r.toString() != {'a': 1}.toString()) throw Exception('x');" }) };
      }
      return { content: '```dart\nMap<String,int> f() => {\'a\': 1};\n```' };
    },
  });
  await eng.run({ ...task, language: 'dart', tests: dartTests }, (e) => events.push(e));
  const arb = events.find((e) => e.type === 'tests-arbiter');
  assert.deepStrictEqual([arb.line, arb.wrong, arb.repaired], [4, true, true]);
  const done = events.at(-1);
  assert.deepStrictEqual([done.verified, done.attempts], [true, 2]);
  assert.ok(ran.at(-1).includes('  if (r.toString()')); // indentation kept
});

test('loop: the history of fix rounds stays bounded (task, last answer, problems)', async () => {
  const lengths = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 1, reviewEnabled: false, maxFixAttempts: 4 }),
    dataDir: tmp(),
    runTests: async () => ({ ok: false, output: 'AssertionError: nope' }),
    chat: async (req) => { lengths.push(req.messages.length); return { content: BAD }; },
  });
  await eng.run(task, () => {});
  assert.deepStrictEqual(lengths, [2, 4, 4, 4]);
});

test('loop: when the conversation no longer fits the context, the last answer is delivered, not an error', async () => {
  const big = '```javascript\n' + '// padding line\n'.repeat(500) + 'exports.add = (a, b) => a - b;\n```';
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 1, reviewEnabled: false, maxFixAttempts: 3, contextTokens: 6144, llamaContextTokens: 6144, minContextTokens: 2048 }),
    dataDir: tmp(),
    runTests: async () => ({ ok: false, output: 'AssertionError: nope' }),
    chat: async () => ({ content: big }),
  });
  await eng.run(task, (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.strictEqual(done.verified, false);
  assert.ok(done.content.includes('exports.add'));
  assert.ok(done.problems.some((p) => /needs about \d+ tokens of context/.test(p)));
  assert.ok(!events.some((e) => e.type === 'retry')); // a context refusal is not retried
});

test('loop: out of attempts, the best answer is delivered, not the last one', async () => {
  // attempt 1 passes the tests but the reviewer objects; later attempts break the tests
  const answers = [GOOD, BAD, BAD];
  let n = 0;
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, reviewEnabled: true, maxFixAttempts: 3, arbitrateTests: false, edgeTests: false }),
    dataDir: tmp(),
    runTests: async ({ code }) => (code.includes('a + b') ? { ok: true, output: '' } : { ok: false, output: 'AssertionError: 3 !== -1' }),
    chat: async (req) => {
      if (req.format && req.format.required && req.format.required.includes('verdict')) return { content: JSON.stringify({ verdict: 'problem', issues: ['style nit that the reviewer insists on'] }) };
      return { content: answers[Math.min(n++, answers.length - 1)] };
    },
  });
  await eng.run(task, (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.ok(done.content.includes('a + b'), 'the answer that passed the tests is delivered');
  assert.deepStrictEqual([done.attempts, done.delivered], [3, 1]); // three tried, the first one is delivered
  assert.strictEqual(done.verified, false);
});

test('loop: after one reviewer-only fix round, further objections to code with green tests are notes, not rewrites', async () => {
  let workerCalls = 0;
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 1, reviewEnabled: true, maxFixAttempts: 5, arbitrateTests: false }),
    dataDir: tmp(),
    runTests: async () => ({ ok: true, output: '' }),
    chat: async (req) => {
      if (req.format && req.format.required && req.format.required.includes('verdict')) return { content: JSON.stringify({ verdict: 'problem', issues: ['vague doubt'] }) };
      workerCalls += 1;
      return { content: GOOD };
    },
  });
  await eng.run(task, (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(workerCalls, 2); // the first answer, one fix round, then it stops
  assert.deepStrictEqual([done.verified, done.problems.length], [true, 0]);
  assert.deepStrictEqual(done.advisory, ['vague doubt']);
  assert.ok(events.some((e) => e.type === 'review-advisory'));
});

function reviewerScript(issueCounts) {
  let n = 0;
  return (req) => {
    if (req.format && req.format.required && req.format.required.includes('verdict')) {
      const c = issueCounts[Math.min(n++, issueCounts.length - 1)];
      return { content: JSON.stringify(c === 0 ? { verdict: 'ok', issues: [] } : { verdict: 'problem', issues: Array.from({ length: c }, (_, i) => 'issue ' + (i + 1)) }) };
    }
    return null;
  };
}

test('loop: the limit grows while every attempt is better than all before it', async () => {
  const script = reviewerScript([4, 3, 2, 1, 0]); // fewer problems each time, fixed on the fifth
  const events = [];
  const eng = createEngine({
    reviewOnlyRounds: 99, // this test is about the limit, not about the reviewer-only cap
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: false, reviewEnabled: true, maxFixAttempts: 3 }),
    dataDir: tmp(),
    chat: async (req) => script(req) || { content: 'answer' },
  });
  await eng.run({ ...task, language: 'none', tests: '' }, (e) => events.push(e));
  const done = events.at(-1);
  assert.deepStrictEqual([done.verified, done.attempts], [true, 5]);
  assert.deepStrictEqual(events.filter((e) => e.type === 'extend').map((e) => e.limit), [4, 5]);
});

test('loop: no progress, no extension; one attempt stays one attempt; the hard cap holds', async () => {
  const mk = (counts, max) => {
    const script = reviewerScript(counts);
    const events = [];
    const eng = createEngine({
      reviewOnlyRounds: 99,
      getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: false, reviewEnabled: true, maxFixAttempts: max }),
      dataDir: tmp(),
      chat: async (req) => script(req) || { content: 'answer' },
    });
    return { eng, events };
  };
  const flat = mk([3, 3, 3, 3, 3, 3], 3); // always the same number of problems
  await flat.eng.run({ ...task, language: 'none', tests: '' }, (e) => flat.events.push(e));
  assert.strictEqual(flat.events.at(-1).attempts, 3);
  const one = mk([3, 2, 1], 1);
  await one.eng.run({ ...task, language: 'none', tests: '' }, (e) => one.events.push(e));
  assert.strictEqual(one.events.at(-1).attempts, 1);
  const forever = mk([8, 7, 6, 5, 4, 3, 2, 1, 1], 3); // better every time, never fixed
  await forever.eng.run({ ...task, language: 'none', tests: '' }, (e) => forever.events.push(e));
  assert.strictEqual(forever.events.at(-1).attempts, 6); // twice the limit, then it stops
});

test('without tests the reviewer alone gets two fix rounds, then its doubts become notes', async () => {
  let workerCalls = 0;
  const settings = { ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: false, reviewEnabled: true, maxFixAttempts: 8 };
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: tmp(),
    chat: async (req) => {
      if (req.format && req.format.properties && req.format.properties.verdict) return { content: JSON.stringify({ verdict: 'problem', issues: ['new doubt ' + Math.random()] }) };
      workerCalls += 1;
      return { content: 'An answer ' + workerCalls };
    },
  });
  const events = [];
  await eng.run({ ...task, language: 'none', tests: '' }, (e) => events.push(e));
  assert.strictEqual(workerCalls, 3);
  assert.ok(events.some((e) => e.type === 'review-advisory'));
});

test('a weak text answer is rewritten once and shown only when the critic scores it higher', async () => {
  const run = async (scores) => {
    let critics = 0;
    const events = [];
    const eng = createEngine({
      getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: true, reviewEnabled: false, allowTestRun: false, autoRefine: true }),
      dataDir: tmp(),
      chat: async (req) => {
        if (req.format && req.format.properties && req.format.properties.fulfilled) {
          const score = scores[critics++];
          return { content: JSON.stringify({ reason: 'thin', missing: ['examples'], fulfilled: score >= 8 ? 'yes' : 'partly', score }) };
        }
        return { content: req.messages.some((m) => m.role === 'assistant') ? 'second version' : 'first version' };
      },
    });
    await eng.send('Explain recursion').catch(() => {});
    await eng.run({ ...task, role: 'general', language: 'none', tests: '' }, (e) => events.push(e));
    for (let i = 0; i < 40 && !events.some((e) => e.type === 'refined') && critics < scores.length; i++) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 50));
    return events;
  };
  const better = await run([4, 8]);
  const refined = better.find((e) => e.type === 'refined');
  assert.deepStrictEqual([refined.content, refined.from, refined.to], ['second version', 4, 8]);
  const worse = await run([5, 3]);
  assert.ok(!worse.some((e) => e.type === 'refined'), 'a worse rewrite is never shown');
  const fine = await run([9]);
  assert.ok(!fine.some((e) => e.type === 'refined'));
});
