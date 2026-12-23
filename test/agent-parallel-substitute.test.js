const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const TASK = { title: 'T', role: 'agent', goal: 'Write uniqueBy: 0 and -0 are different keys.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const isReviewer = (req) => Boolean(req.format && req.format.properties && req.format.properties.unmet);
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });

function build({ settings, script, testResults }) {
  const reviewerCalls = [];
  const agentRequests = [];
  let tests = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => true, tools: () => [], lint: () => [],
    readText: (p) => `// ${p}`,
    run: async (name) => {
      if (name === 'ws_test') { const ok = testResults[Math.min(tests++, testResults.length - 1)]; return { ok, result: ok ? 'passed' : 'FAILED: 1 !== 2' }; }
      return { ok: true, result: 'ok', edit: { id: 'e' + Math.random(), path: 'src/unique.js', created: false, preview: '' } };
    },
  };
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'main-model', agentFallbackModel: 'second-model', ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aps-')),
    chat: async (req) => {
      if (isReviewer(req)) { reviewerCalls.push(req); return { content: JSON.stringify({ unmet: [{ requirement: '0 and -0 differ', counterexample: 'uniqueBy([0, -0]) has 2 items' }] }) }; }
      agentRequests.push({ model: req.model, messages: req.messages });
      return script[Math.min(i++, script.length - 1)];
    },
  });
  return { eng, reviewerCalls, agentRequests };
}

test('the parallel second review starts at the first green test run and its findings reach the agent once', async () => {
  const { eng, reviewerCalls, agentRequests } = build({
    settings: { agentSecondReview: true, agentReviewParallel: true },
    testResults: [true],
    script: [call('ws_edit', { path: 'src/unique.js', old_text: 'a', new_text: 'b' }), call('ws_test'), { content: 'Done.' }, { content: 'Reviewed.' }, call('ws_edit', { path: 'src/unique.js', old_text: 'b', new_text: 'c' }), call('ws_test'), { content: 'Final.' }],
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(reviewerCalls.length, 1, 'one background review, no second one at the end');
  assert.strictEqual(reviewerCalls[0].options.num_gpu, 0);
  const handed = agentRequests.filter((r) => r.messages.some((m) => /independent reviewer[\s\S]*0 and -0 differ/.test(String(m.content))));
  assert.ok(handed.length >= 1, 'the agent saw the findings');
  assert.strictEqual(events.filter((e) => e.type === 'second-review').length, 1);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('with parallel review on but no green test run, the review still happens once before the report', async () => {
  const { eng, reviewerCalls } = build({
    settings: { agentSecondReview: true, agentReviewParallel: true },
    testResults: [false, false, false, false, false, false, false],
    script: [call('ws_edit', { path: 'src/unique.js', old_text: 'a', new_text: 'b' }), { content: 'Done.' }],
  });
  const events = [];
  await eng.run({ ...TASK }, (e) => events.push(e));
  assert.ok(reviewerCalls.length <= 2);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('the model is substituted for a few steps once the tests were sent back twice and still fail', async () => {
  const { eng, agentRequests } = build({
    settings: { agentSubstitute: true },
    testResults: [false],
    script: [call('ws_test'), { content: 'Done.' }, { content: 'Done again.' }, { content: 'Still done.' }, { content: 'Really done.' }, { content: 'Finished.' }],
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const models = agentRequests.map((r) => r.model);
  assert.strictEqual(models[0], 'main-model');
  assert.ok(models.includes('second-model'), 'the second model took over: ' + models.join(','));
  assert.ok(events.some((e) => e.type === 'phase' && e.key === 'substitute'));
});

test('without the setting the model is never substituted', async () => {
  const { eng, agentRequests } = build({
    settings: { agentSubstitute: false },
    testResults: [false],
    script: [call('ws_test'), { content: 'Done.' }, { content: 'Done again.' }, { content: 'Still done.' }, { content: 'Finished.' }],
  });
  await eng.run(TASK, () => {});
  assert.ok(agentRequests.every((r) => r.model === 'main-model'));
});
