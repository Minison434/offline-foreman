const test = require('node:test');
const assert = require('node:assert');
const { chatStream } = require('../src/main/ollama');
const { isLlamaModel, llamaName, llamaBase } = require('../src/main/llamacpp');
const { defaults, normalize } = require('../src/main/settings');

const sse = (...objs) => new Response(objs.map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });
const on = () => ({ ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080/v1' });

test('llama: prefix is recognised; other names stay Ollama', () => {
  assert.ok(isLlamaModel('llama:qwen3.8-flash-next'));
  assert.strictEqual(llamaName('llama:abc:Q4'), 'abc:Q4');
  assert.ok(!isLlamaModel('qwen3.8:27b'));
  assert.ok(!isLlamaModel('cloud:x'));
});

test('off by default: the setting is empty and a llama: model is refused with a clear reason', async () => {
  assert.strictEqual(defaults().llamaServerUrl, '');
  await assert.rejects(chatStream({ model: 'llama:m', messages: [] }, defaults(), { fetchFn: async () => { throw new Error('must not call'); } }), /address is not set/);
});

test('only this computer is allowed', () => {
  assert.strictEqual(llamaBase('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1');
  assert.strictEqual(llamaBase('http://localhost:9000/v1'), 'http://localhost:9000/v1');
  assert.throws(() => llamaBase('http://192.168.1.5:8080/v1'), /on this computer/);
  assert.throws(() => llamaBase('https://example.com/v1'), /on this computer/);
  assert.throws(() => llamaBase('http://user:pw@127.0.0.1:8080/v1'), /login/);
  assert.throws(() => llamaBase('nonsense'), /not a valid URL/);
  assert.strictEqual(normalize({ llamaServerUrl: 'ftp://x' }).values.llamaServerUrl, '');
});

test('a llama: request goes to the local server, without Ollama and without a key', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return sse({ choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] }, { usage: { prompt_tokens: 5, completion_tokens: 2 }, choices: [] });
  };
  const out = await chatStream({ model: 'llama:m1', messages: [{ role: 'user', content: 'hi' }], think: false, options: { num_predict: 50, temperature: 0.1 } }, on(), { fetchFn });
  assert.strictEqual(out.content, 'Hello');
  assert.deepStrictEqual(out.stats, { promptTokens: 5, evalTokens: 2, doneReason: 'stop' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:8080/v1/chat/completions');
  assert.ok(!('Authorization' in calls[0].init.headers));
  const body = JSON.parse(calls[0].init.body);
  assert.strictEqual(body.model, 'm1');
  assert.strictEqual(body.max_tokens, 50);
  assert.deepStrictEqual(body.chat_template_kwargs, { enable_thinking: false });
});

test('tool calls of the local server come back in the Ollama shape', async () => {
  const fetchFn = async () => sse(
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'ws_search', arguments: '{"query":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"email"}' } }] }, finish_reason: 'tool_calls' }] },
  );
  const out = await chatStream({ model: 'llama:m1', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'ws_search' } }] }, on(), { fetchFn });
  assert.deepStrictEqual(out.toolCalls, [{ function: { name: 'ws_search', arguments: { query: 'email' } } }]);
});

test('a server error is reported with the llama label', async () => {
  const fetchFn = async () => new Response('boom', { status: 500 });
  await assert.rejects(chatStream({ model: 'llama:m1', messages: [] }, on(), { fetchFn }), /llama HTTP 500: boom/);
});

test('reasoning budget: a positive budget turns thinking on and sends the token limit', async () => {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push(JSON.parse(init.body)); return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }); };
  await chatStream({ model: 'llama:m1', messages: [{ role: 'user', content: 'x' }], think: true, reasoningBudget: 1024 }, on(), { fetchFn });
  assert.deepStrictEqual(calls[0].chat_template_kwargs, { enable_thinking: true });
  assert.strictEqual(calls[0].reasoning_budget_tokens, 1024);
});

test('reasoning budget: without a budget and with think false nothing is sent for the budget', async () => {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push(JSON.parse(init.body)); return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }); };
  await chatStream({ model: 'llama:m1', messages: [{ role: 'user', content: 'x' }], think: false }, on(), { fetchFn });
  await chatStream({ model: 'llama:m1', messages: [{ role: 'user', content: 'x' }], think: false, reasoningBudget: 0 }, on(), { fetchFn });
  for (const body of calls) {
    assert.deepStrictEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.ok(!('reasoning_budget_tokens' in body));
  }
});
