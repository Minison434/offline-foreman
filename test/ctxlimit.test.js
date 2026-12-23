// The context limit shown for a model comes from its server (llama.cpp /v1/models, Ollama /api/show), never from a constant; null when unknown.
const test = require('node:test');
const assert = require('node:assert');
const { serverContextLimit, windowIn } = require('../src/main/ctxlimit');
const { defaults } = require('../src/main/settings');

const settings = { ...defaults(), llamaServerUrl: 'http://127.0.0.1:18080/v1' };
const answer = (body) => async () => body;

test('llama: data[0].max_context is the window', async () => {
  const v = await serverContextLimit('llama:ctx-a', settings, { get: answer({ data: [{ id: 'ctx-a', max_context: 65536 }] }) });
  assert.strictEqual(v, 65536);
});

test('llama: meta.n_ctx and top-level known_ctx are read; the record with the same id is chosen', async () => {
  const meta = await serverContextLimit('llama:ctx-b', settings, { get: answer({ data: [{ id: 'other', n_ctx: 1 }, { id: 'ctx-b', meta: { n_ctx: 4096 } }] }) });
  assert.strictEqual(meta, 4096);
  const known = await serverContextLimit('llama:ctx-c', settings, { get: answer({ known_ctx: 8192, data: [{ id: 'x' }] }) });
  assert.strictEqual(known, 8192);
  assert.strictEqual(windowIn({ meta: { n_ctx_train: 2048 } }), 2048);
});

test('llama: no field, or a server that does not answer, gives null (no made-up limit)', async () => {
  assert.strictEqual(await serverContextLimit('llama:ctx-d', settings, { get: answer({ data: [{ id: 'ctx-d' }] }) }), null);
  assert.strictEqual(await serverContextLimit('llama:ctx-e', settings, { get: async () => { throw new Error('fetch failed'); } }), null);
  assert.strictEqual(await serverContextLimit('llama:ctx-f', { ...settings, llamaServerUrl: '' }, { get: answer({}) }), null);
});

test('the answer is kept for 30 s, then asked again', async () => {
  let calls = 0;
  const get = async () => { calls += 1; return { data: [{ id: 'ctx-g', context_length: 16384 }] }; };
  let clock = 1000;
  const deps = { get, now: () => clock };
  assert.strictEqual(await serverContextLimit('llama:ctx-g', settings, deps), 16384);
  // the first answer may take more than one request now (/props, then /v1/models, then the old list): count from here
  const first = calls;
  clock += 20000;
  assert.strictEqual(await serverContextLimit('llama:ctx-g', settings, deps), 16384);
  assert.strictEqual(calls, first);
  clock += 11000;
  await serverContextLimit('llama:ctx-g', settings, deps);
  assert.ok(calls > first);
});

test('Ollama: model_info *.context_length; none gives null; a failure gives null', async () => {
  const yes = await serverContextLimit('qwen-ctx-h', defaults(), { post: answer({ model_info: { 'qwen2.context_length': 40960, 'qwen2.block_count': 40 } }) });
  assert.strictEqual(yes, 40960);
  assert.strictEqual(await serverContextLimit('qwen-ctx-i', defaults(), { post: answer({ model_info: {} }) }), null);
  assert.strictEqual(await serverContextLimit('qwen-ctx-j', defaults(), { post: async () => { throw new Error('down'); } }), null);
});

test('without a limit the status line shows the context in use and no limit', () => {
  const Steps = require('../src/renderer/steps');
  assert.strictEqual(Steps.statusText({ ctxUsed: 39, ctxMax: null, model: 'm' }, 'en'), 'context 39 · m');
  assert.strictEqual(Steps.statusText({ ctxUsed: 39 }, 'ru'), 'контекст 39');
});
