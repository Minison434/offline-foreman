const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine, ctxFor } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const TASK = { title: 'T', role: 'agent', goal: 'Read the project files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });

// a long run: many distinct reads (each result about 3200 characters, roughly 1000 tokens), then the final report
const READS = 40;
const LONG = Array.from({ length: READS }, (_, i) => call('ws_read', { path: `f${i}.txt` }));
const DONE = { content: 'Done.' };

function run({ model, settings, script }) {
  const agentCalls = [];
  const condensed = [];
  let i = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async (name, args) => ({ ok: true, result: `${args && args.path ? args.path : ''} ${'lorem ipsum dolor sit amet '.repeat(128)}` }),
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: model, adaptiveContext: false, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agctx-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (req.messages && req.messages[0] && /You condense the work log/.test(String(req.messages[0].content))) {
        condensed.push(req.model);
        return { content: 'summary of the work so far' };
      }
      if (req.model === model) agentCalls.push(req.options && req.options.num_ctx);
      return script[Math.min(i++, script.length - 1)];
    },
  });
  return { eng, agentCalls, condensed };
}

test('ctxFor: llama: models take llamaContextTokens, Ollama models contextTokens', () => {
  const s = defaults();
  assert.strictEqual(ctxFor('llama:x', s), 32768); // default: not set, no server answer yet (primeCtx fills it)
  assert.strictEqual(ctxFor('qwen3:8b', s), 32768);
  assert.strictEqual(ctxFor('llama:x', { ...s, llamaContextTokens: 65536 }), 65536);
});

test('agent on a llama: model sends the explicit llamaContextTokens 131072', async () => {
  const { eng, agentCalls } = run({ model: 'llama:main', settings: { llamaContextTokens: 131072 }, script: [call('ws_read', { path: 'a.js' }), DONE] });
  await eng.run(TASK, () => {});
  assert.ok(agentCalls.length >= 2);
  assert.ok(agentCalls.every((n) => n === 131072), JSON.stringify(agentCalls));
});

test('agent on an Ollama model sends num_ctx 32768', async () => {
  const { eng, agentCalls } = run({ model: 'qwen3:8b', settings: {}, script: [call('ws_read', { path: 'a.js' }), DONE] });
  await eng.run(TASK, () => {});
  assert.ok(agentCalls.length >= 2);
  assert.ok(agentCalls.every((n) => n === 32768), JSON.stringify(agentCalls));
});

test('a ~40k token history is not condensed on a llama: model, but is on an Ollama model with 32768', async () => {
  const llama = run({ model: 'llama:main', settings: { llamaContextTokens: 131072 }, script: [...LONG, DONE] });
  await llama.eng.run(TASK, () => {});
  assert.strictEqual(llama.condensed.length, 0, 'llama: model must not condense a 40k history');

  const ollama = run({ model: 'qwen3:8b', settings: {}, script: [...LONG, DONE] });
  await ollama.eng.run(TASK, () => {});
  assert.ok(ollama.condensed.length >= 1, 'Ollama model with 32768 must condense a 40k history');
});
