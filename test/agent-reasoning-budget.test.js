const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const TASK = { title: 'T', role: 'agent', goal: 'Check the uniqueBy function.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });

// script: [read ok, read ok, edit FAILS, read ok, read ok, final report]
const SCRIPT = [call('ws_read', { path: 'a.js' }), call('ws_read', { path: 'a.js' }), call('ws_edit', { path: 'a.js', old_text: 'x', new_text: 'y' }), call('ws_read', { path: 'a.js' }), call('ws_read', { path: 'a.js' }), { content: 'Done.' }];

function run(budget) {
  const seen = [];
  let i = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async (name) => (name === 'ws_edit' ? { ok: false, result: 'no match' } : { ok: true, result: 'text' }),
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentReasoningBudget: budget }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'arb-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      seen.push({ think: req.think, reasoningBudget: req.reasoningBudget });
      return SCRIPT[Math.min(i++, SCRIPT.length - 1)];
    },
  });
  return { eng, seen };
}

test('reasoning budget: first step and the step after a failed tool call think, the others do not', async () => {
  const { eng, seen } = run(1024);
  await eng.run(TASK, () => {});
  const got = seen.slice(0, 6).map((x) => [x.think, x.reasoningBudget]);
  assert.deepStrictEqual(got, [[true, 1024], [false, 0], [false, 0], [true, 1024], [false, 0], [false, 0]]);
});

test('reasoning budget 0: thinking is always off', async () => {
  const { eng, seen } = run(0);
  await eng.run(TASK, () => {});
  assert.ok(seen.length >= 6);
  assert.ok(seen.every((x) => x.think === false && x.reasoningBudget === 0));
});
