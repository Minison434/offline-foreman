const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cloud = require('../src/main/cloud');
const { chatStream } = require('../src/main/ollama');
const { defaults, normalize } = require('../src/main/settings');

const on = () => ({ ...defaults(), cloudEnabled: true, cloudBaseUrl: 'https://api.example.com/v1' });
const sse = (...events) => new Response(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), { status: 200 });

test('cloud is off by default and refuses without switch, address or key', async () => {
  assert.strictEqual(defaults().cloudEnabled, false);
  assert.throws(() => cloud.guard(defaults(), () => 'k'), /switched off/);
  assert.throws(() => cloud.guard({ ...defaults(), cloudEnabled: true }, () => 'k'), /no cloud address/);
  assert.throws(() => cloud.guard(on(), () => ''), /no cloud API key/);
  await assert.rejects(chatStream({ model: 'cloud:m', messages: [{ role: 'user', content: 'hi' }] }, defaults()), /switched off/);
});

test('only https addresses, no logins, no excluded providers', () => {
  assert.strictEqual(cloud.checkBaseUrl('https://openrouter.ai/api/v1/'), 'https://openrouter.ai/api/v1');
  assert.throws(() => cloud.checkBaseUrl('http://api.example.com/v1'), /https/);
  assert.throws(() => cloud.checkBaseUrl('https://user:pw@api.example.com/v1'), /login/);
  assert.throws(() => cloud.checkBaseUrl('https://api.anthropic.com/v1'), /not allowed/);
  assert.throws(() => cloud.checkBaseUrl('https://x.claude.ai/v1'), /not allowed/);
  assert.throws(() => cloud.checkBaseUrl('not a url'), /valid URL/);
  assert.strictEqual(normalize({ cloudBaseUrl: 'ftp://x' }).values.cloudBaseUrl, '');
});

test('the request goes to the provider with the key, and the answer comes back in the Ollama shape', async () => {
  let seen;
  const fetchFn = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) };
    return sse({ choices: [{ delta: { content: 'He' } }] }, { choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }, '[DONE]');
  };
  const pieces = [];
  const out = await chatStream({ model: 'cloud:gpt-x', messages: [{ role: 'user', content: 'hi' }], options: { num_ctx: 9999, num_predict: 50, temperature: 0.2 } }, on(), { fetchFn: (u, i) => fetchFn(u, i), onToken: (p) => pieces.push(p.content) });
  assert.strictEqual(out.content, 'Hello');
  assert.deepStrictEqual(pieces, ['He', 'llo']);
  assert.deepStrictEqual(out.stats, { promptTokens: 5, evalTokens: 2, doneReason: 'stop' });
  assert.strictEqual(seen.url, 'https://api.example.com/v1/chat/completions');
  assert.strictEqual(seen.body.model, 'gpt-x');
  assert.strictEqual(seen.body.max_tokens, 50);
  assert.strictEqual(seen.body.num_ctx, undefined);
  assert.strictEqual(seen.init.headers.Authorization, 'Bearer test-key');
});

test('models of excluded makers are neither listed nor used, even through a gateway', async () => {
  const fetchFn = async () => new Response(JSON.stringify({ data: [{ id: 'good-model' }, { id: 'vendor/Claude-big' }] }), { status: 200 });
  assert.deepStrictEqual((await cloud.listCloudModels(on(), { fetchFn })).models, ['good-model']);
  await assert.rejects(chatStream({ model: 'cloud:vendor/claude-big', messages: [{ role: 'user', content: 'hi' }] }, on(), { fetchFn }), /not allowed/);
});

test('tool calls are collected from pieces and messages are translated both ways', async () => {
  const wire = cloud.toOpenAi([
    { role: 'user', content: 'x', images: ['AAAA'] },
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_read', arguments: { path: 'a.js' } } }] },
    { role: 'tool', tool_name: 'ws_read', content: 'file text' },
  ]);
  assert.strictEqual(wire[0].content[1].image_url.url, 'data:image/png;base64,AAAA');
  assert.strictEqual(wire[1].tool_calls[0].function.arguments, '{"path":"a.js"}');
  assert.strictEqual(wire[2].tool_call_id, wire[1].tool_calls[0].id);

  const fetchFn = async () => sse(
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ws_read', arguments: '{"pa' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"b.js"}' } }] } }] },
  );
  const out = await chatStream({ model: 'cloud:m', messages: [{ role: 'user', content: 'go' }], tools: [{ type: 'function', function: { name: 'ws_read' } }] }, on(), { fetchFn });
  assert.deepStrictEqual(out.toolCalls, [{ function: { name: 'ws_read', arguments: { path: 'b.js' } } }]);
});

test('a secret in the request never leaves, and an error never shows the key', async () => {
  cloud.setKeySource(() => 'test-key');
  let called = false;
  await assert.rejects(chatStream({ model: 'cloud:m', messages: [{ role: 'user', content: 'password = hunter2hunter2' }] }, on(), { fetchFn: async () => { called = true; return sse('[DONE]'); } }), /blocked/);
  assert.strictEqual(called, false);
  await assert.rejects(chatStream({ model: 'cloud:m', messages: [{ role: 'user', content: 'hi' }] }, on(), { fetchFn: async () => new Response('bad key test-key', { status: 401 }) }), (e) => /401/.test(e.message) && !e.message.includes('test-key'));
});

test('the key is stored encrypted and the file does not hold the plain key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudkey-'));
  try {
    const safe = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s).reverse(), decryptString: (b) => Buffer.from(b).reverse().toString() };
    const store = cloud.createKeystore(path.join(dir, 'k.bin'), safe);
    assert.strictEqual(store.has(), false);
    assert.strictEqual(store.set('sk-abcdefghij1234').ok, true);
    assert.strictEqual(store.get(), 'sk-abcdefghij1234');
    assert.ok(!fs.readFileSync(path.join(dir, 'k.bin'), 'utf8').includes('sk-abcdefghij1234'));
    assert.strictEqual(store.set('bad key with spaces').ok, false);
    store.set('');
    assert.strictEqual(store.has(), false);
    const none = cloud.createKeystore(path.join(dir, 'n.bin'), { isEncryptionAvailable: () => false });
    assert.strictEqual(none.set('sk-abcdefghij1234').ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.beforeEach(() => cloud.setKeySource(() => 'test-key'));
