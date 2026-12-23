const test = require('node:test');
const assert = require('node:assert');
const { defaults } = require('../src/main/settings');
const { warm, unload, isLoaded, blobPath } = require('../src/main/agents');

/** Any call to Ollama is a failure for llama: models. */
const noOllama = () => {
  const calls = [];
  const fetchFn = async (url) => { calls.push(url); throw new Error('Ollama must not be called'); };
  return { calls, fetchFn };
};

test('llama: warm is a no-op with ok result and no Ollama call', async () => {
  const f = noOllama();
  const r = await warm('llama:qwen3.8-flash-next', defaults(), { fetchFn: f.fetchFn });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(typeof r.ms, 'number');
  assert.deepStrictEqual(f.calls, []);
});

test('llama: unload is a no-op with ok result and no Ollama call', async () => {
  const f = noOllama();
  const r = await unload('llama:qwen3.8-flash-next', defaults(), { fetchFn: f.fetchFn });
  assert.deepStrictEqual(r, { ok: true });
  assert.deepStrictEqual(f.calls, []);
});

test('llama: isLoaded is false and blobPath is null without Ollama', async () => {
  const f = noOllama();
  assert.strictEqual(await isLoaded('llama:qwen3.8-flash-next', defaults(), f.fetchFn), false);
  assert.strictEqual(await blobPath('llama:qwen3.8-flash-next', defaults(), f.fetchFn), null);
  assert.deepStrictEqual(f.calls, []);
});
