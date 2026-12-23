const test = require('node:test');
const assert = require('node:assert');
const { chatStream } = require('../src/main/ollama');
const { defaults } = require('../src/main/settings');

const on = () => ({ ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080/v1' });
const withImage = [{ role: 'user', content: 'what is on the picture', images: ['iVBORw0KGgo='] }];

test('a llama server without --vision refuses a picture: a clear NO_VISION error', async () => {
  const fetchFn = async () => new Response('{"error":{"message":"image input is not supported"}}', { status: 400 });
  await assert.rejects(chatStream({ model: 'llama:qwen4', messages: withImage }, on(), { fetchFn }), (e) => {
    assert.strictEqual(e.code, 'NO_VISION');
    assert.strictEqual(e.message, 'модель без зрения: сервер запущен без --vision, картинки не поддерживаются');
    return true;
  });
});

test('a text-only request that fails with 400 keeps the plain HTTP error', async () => {
  const fetchFn = async () => new Response('bad request', { status: 400 });
  await assert.rejects(chatStream({ model: 'llama:qwen4', messages: [{ role: 'user', content: 'hi' }] }, on(), { fetchFn }), (e) => {
    assert.strictEqual(e.code, undefined);
    assert.match(e.message, /llama HTTP 400/);
    return true;
  });
});

test('the picture is sent as an image_url part', async () => {
  let body = null;
  const fetchFn = async (url, init) => { body = JSON.parse(init.body); return new Response('data: [DONE]\n\n', { status: 200 }); };
  await chatStream({ model: 'llama:qwen4', messages: withImage }, on(), { fetchFn });
  assert.strictEqual(body.messages[0].content[1].type, 'image_url');
});
