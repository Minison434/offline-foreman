// The window the llama.cpp server really runs with (n_ctx from /props), not the training window (meta.n_ctx_train).
const test = require('node:test');
const assert = require('node:assert');
const { serverRuntimeCtx } = require('../src/main/ctxlimit');
const { defaults } = require('../src/main/settings');

const settings = { ...defaults(), llamaServerUrl: 'http://127.0.0.1:18080/v1' };

// a fake server: answers by URL; a missing URL throws like a closed port
const server = (routes) => async (url) => {
  if (url in routes) return routes[url];
  throw new Error('fetch failed');
};

test('props n_ctx=32768 wins over the training window meta.n_ctx_train=131072', async () => {
  const get = server({
    'http://127.0.0.1:18080/props': { default_generation_settings: { n_ctx: 32768 } },
    'http://127.0.0.1:18080/v1/models': { data: [{ id: 'rt-a', meta: { n_ctx_train: 131072 } }] },
  });
  assert.strictEqual(await serverRuntimeCtx('llama:rt-a', settings, { get }), 32768);
});

test('props without default_generation_settings: top-level n_ctx is read', async () => {
  const get = server({ 'http://127.0.0.1:18080/props': { n_ctx: 16384 } });
  assert.strictEqual(await serverRuntimeCtx('llama:rt-b', settings, { get }), 16384);
});

test('props does not answer, meta.n_ctx of /v1/models is used (not n_ctx_train)', async () => {
  const get = server({ 'http://127.0.0.1:18080/v1/models': { data: [{ id: 'rt-c', meta: { n_ctx: 8192, n_ctx_train: 131072 } }] } });
  assert.strictEqual(await serverRuntimeCtx('llama:rt-c', settings, { get }), 8192);
});

test('props missing and only n_ctx_train known: null', async () => {
  const get = server({ 'http://127.0.0.1:18080/v1/models': { data: [{ id: 'rt-d', meta: { n_ctx_train: 131072 } }] } });
  assert.strictEqual(await serverRuntimeCtx('llama:rt-d', settings, { get }), null);
});

test('nothing answers: null; not a llama model: null; no address: null', async () => {
  assert.strictEqual(await serverRuntimeCtx('llama:rt-e', settings, { get: server({}) }), null);
  assert.strictEqual(await serverRuntimeCtx('qwen3:8b', settings, { get: server({ 'http://127.0.0.1:18080/props': { n_ctx: 1 } }) }), null);
  assert.strictEqual(await serverRuntimeCtx('llama:rt-f', { ...settings, llamaServerUrl: '' }, { get: server({}) }), null);
});

test('serverContextLimit for llama shows the runtime window', async () => {
  const { serverContextLimit } = require('../src/main/ctxlimit');
  const get = server({
    'http://127.0.0.1:18080/props': { default_generation_settings: { n_ctx: 32768 } },
    'http://127.0.0.1:18080/v1/models': { data: [{ id: 'rt-g', meta: { n_ctx_train: 131072 } }] },
  });
  assert.strictEqual(await serverContextLimit('llama:rt-g', settings, { get }), 32768);
});
