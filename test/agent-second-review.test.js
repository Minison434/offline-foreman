const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { parseAgentReview, agentReviewMessages, agentReviewPrompt } = require('../src/main/agentreview');

const TASK = { title: 'T', role: 'agent', goal: 'Write uniqueBy: 0 and -0 are different keys, NaN is one key.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const isReviewer = (req) => Boolean(req.format && req.format.properties && req.format.properties.unmet);

function run({ settings = {}, reviewer }) {
  const reviewerCalls = [];
  const agentSeen = [];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [],
    readText: (p) => `// content of ${p}`,
    run: async () => ({ ok: true, result: 'ok', edit: { id: 'e' + Math.random(), path: 'src/unique.js', created: false, preview: '' } }),
  };
  const agentScript = [
    { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'src/unique.js', old_text: 'a', new_text: 'b' } } }] },
    { content: 'Done.' }, // the generic review nudge comes first
    { content: 'Reviewed, fine.' }, // then the independent review
    { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'src/unique.js', old_text: 'b', new_text: 'c' } } }] },
    { content: 'Fixed.' },
    { content: 'Final.' },
  ];
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'asr-')),
    chat: async (req) => {
      if (isReviewer(req)) { reviewerCalls.push(req); return reviewer(reviewerCalls.length, req); }
      agentSeen.push(req.messages);
      return agentScript[Math.min(i++, agentScript.length - 1)];
    },
  });
  return { eng, reviewerCalls, agentSeen };
}

test('with the second review on, the findings go back to the agent, the reviewer runs on the processor, and two rounds are the most', async () => {
  const { eng, reviewerCalls, agentSeen } = run({
    settings: { agentSecondReview: true, agentReviewerOnCpu: true },
    reviewer: (n) => ({ content: JSON.stringify({ unmet: n === 1 ? [{ requirement: '0 and -0 are different keys', counterexample: 'uniqueBy([0, -0]) should have 2 items' }] : [] }) }),
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(reviewerCalls.length, 2);
  assert.strictEqual(reviewerCalls[0].options.num_gpu, 0);
  assert.match(reviewerCalls[0].messages[1].content, /TASK STATEMENT[\s\S]*FILE src\/unique\.js:\n\/\/ content of src\/unique\.js/);
  assert.ok(agentSeen.some((m) => m.some((x) => /independent reviewer[\s\S]*0 and -0 are different keys[\s\S]*uniqueBy\(\[0, -0\]\)/.test(String(x.content)))));
  assert.strictEqual(events.filter((e) => e.type === 'second-review').length, 2);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('with the setting off the reviewer is never called', async () => {
  const { eng, reviewerCalls } = run({ settings: { agentSecondReview: false }, reviewer: () => ({ content: '{"unmet":[]}' }) });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(reviewerCalls.length, 0);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('a reviewer that fails or answers nonsense never blocks the agent', async () => {
  const bad = run({ settings: { agentSecondReview: true }, reviewer: () => { throw new Error('HTTP 500: boom'); } });
  const e1 = [];
  await bad.eng.run(TASK, (e) => e1.push(e));
  assert.strictEqual(e1.at(-1).type, 'done');
  const junk = run({ settings: { agentSecondReview: true }, reviewer: () => ({ content: 'not json at all' }) });
  const e2 = [];
  await junk.eng.run(TASK, (e) => e2.push(e));
  assert.strictEqual(e2.at(-1).type, 'done');
});

test('the review answer is parsed defensively and the prompt lists each requirement', () => {
  assert.deepStrictEqual(parseAgentReview('{"unmet":[{"requirement":" a ","counterexample":"x"},{"requirement":"","counterexample":"y"},5]}'), [{ requirement: 'a', counterexample: 'x' }]);
  assert.deepStrictEqual(parseAgentReview('{"other":1}'), []);
  assert.deepStrictEqual(parseAgentReview('oops'), []);
  assert.match(agentReviewPrompt([{ requirement: 'r1', counterexample: 'c1' }, { requirement: 'r2', counterexample: '' }]), /1\. r1 \(for example: c1\)\n2\. r2\n/);
  const long = agentReviewMessages({ task: TASK, files: [{ path: 'a.js', text: 'x'.repeat(50000) }], budget: 7000 });
  assert.ok(long[1].content.length < 7000 + 5000, 'files are cut so a slow reviewer reads little');
});

test('agentReviewMessages: files that fit are as before, a large file takes what small ones leave and says what is missing', () => {
  const small = { path: 's.js', text: 'short();' };
  const big = (n) => ({ path: 'b.js', text: 'line();\n'.repeat(n) });
  const fits = agentReviewMessages({ task: TASK, files: [small, big(700)] })[1].content;
  assert.ok(fits.includes(`FILE b.js:\n${big(700).text}`) && !fits.includes('not shown'));
  const cut = agentReviewMessages({ task: TASK, files: [small, big(2000)] })[1].content;
  assert.match(cut, /more lines, \d+ characters of this file are not shown: report nothing about them/);
  assert.ok(cut.includes('FILE s.js:\nshort();'));
});
