// The status line counts the models of the local llama.cpp server (Strata) when Ollama is down and llamaServerUrl is set.
const test = require('node:test');
const assert = require('node:assert');
const { listModels } = require('../src/main/ollama');
const StatusGate = require('../src/renderer/statusgate');
const { defaults } = require('../src/main/settings');

const LLAMA = 'http://127.0.0.1:8080/v1';
const refused = () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); };
const json = (body) => ({ ok: true, status: 200, json: async () => body });

// fake fetch: routes by URL, records every call
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    if (!key) throw new Error(`unexpected ${url}`);
    return routes[key]();
  };
  return { fn, calls };
}

const cfg = (llamaServerUrl) => ({ ...defaults(), llamaServerUrl });

test('Ollama down, llama.cpp server up: its models are listed as strata', async () => {
  const f = fakeFetch({ 'http://127.0.0.1:11434/api/tags': refused, [`${LLAMA}/models`]: () => json({ data: [{ id: 'qwen4-35b' }] }) });
  const res = await listModels(cfg(LLAMA), f.fn);
  assert.deepStrictEqual(res, { ok: true, models: [], strata: ['qwen4-35b'] });
});

test('Ollama and llama.cpp both down: ok false with the Ollama error', async () => {
  const f = fakeFetch({ 'http://127.0.0.1:11434/api/tags': refused, [`${LLAMA}/models`]: refused });
  const res = await listModels(cfg(LLAMA), f.fn);
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /ECONNREFUSED/);
});

test('Ollama down and llamaServerUrl empty: ok false, llama.cpp not asked', async () => {
  const f = fakeFetch({ 'http://127.0.0.1:11434/api/tags': refused });
  const res = await listModels(cfg(''), f.fn);
  assert.strictEqual(res.ok, false);
  assert.ok(!f.calls.some((u) => u.includes('/models')));
});

test('Ollama up: models as before, llama.cpp not asked', async () => {
  const f = fakeFetch({ 'http://127.0.0.1:11434/api/tags': () => json({ models: [{ name: 'a:1', size: 2e9, details: { parameter_size: '7B' }, capabilities: ['completion'] }] }) });
  const res = await listModels(cfg(LLAMA), f.fn);
  assert.deepStrictEqual(res, { ok: true, models: [{ name: 'a:1', sizeGb: 2, params: '7B', capabilities: ['completion'] }] });
  assert.ok(!f.calls.some((u) => u.includes('/models')));
});

test('the status line counts the strata models when the list has no local ones', () => {
  const g = StatusGate.create({ threshold: 3 });
  assert.deepStrictEqual(g.update({ ok: true, models: [], strata: ['x'] }), { n: 1, strata: true });
});
