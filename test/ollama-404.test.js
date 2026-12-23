const test = require('node:test');
const assert = require('node:assert');
const { chatStream } = require('../src/main/ollama');
const { defaults } = require('../src/main/settings');

test('a 404 for a model says what to do instead of showing the raw HTTP error', async () => {
  const fetchFn = async () => ({ ok: false, status: 404, text: async () => '{"error":"model \\"gemma4:12b\\" not found, try pulling it first"}' });
  await assert.rejects(chatStream({ model: 'gemma4:12b', messages: [] }, defaults(), { fetchFn }), /files are missing on disk.*ollama pull gemma4:12b/);
});

test('other HTTP errors keep their text', async () => {
  const fetchFn = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  await assert.rejects(chatStream({ model: 'm', messages: [] }, defaults(), { fetchFn }), /HTTP 500: boom/);
});
