const test = require('node:test');
const assert = require('node:assert');
const { defaults } = require('../src/main/settings');
const { ctxFor } = require('../src/main/ctxfor');
const { warm } = require('../src/main/agents');

test('ctxFor: llama: models take llamaContextTokens, Ollama models contextTokens', () => {
  const s = { ...defaults(), contextTokens: 4096, llamaContextTokens: 65536 };
  assert.strictEqual(ctxFor('llama:x', s), 65536);
  assert.strictEqual(ctxFor('qwen3:8b', s), 4096);
});

test('warm of a llama: model is a no-op: ok, and Ollama is not asked to load it', async () => {
  const calls = [];
  const fetchFn = async (url) => { calls.push(url); throw new Error('Ollama must not be called'); };
  const s = { ...defaults(), contextTokens: 4096, llamaContextTokens: 65536, adaptiveContext: false };
  const r = await warm('llama:x', s, { fetchFn });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(calls, []);
});
