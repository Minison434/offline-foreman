const test = require('node:test');
const assert = require('node:assert');
const { chatStream } = require('../src/main/ollama');
const { defaults } = require('../src/main/settings');

test('a runner that died of a full graphics card is explained, with the raw error kept', async () => {
  const fetchFn = async () => ({ ok: false, status: 500, text: async () => '{"error":"llama-server process has terminated: exit status 0xc0000409: CUDA error: shared object initialization failed"}' });
  await assert.rejects(chatStream({ model: 'm', messages: [] }, defaults(), { fetchFn }), /graphics card is full.*HTTP 500.*CUDA error/s);
});

test('a runner error is not mistaken for a malformed tool call, so the agent does not retry it six times', async () => {
  const fetchFn = async () => ({ ok: false, status: 500, text: async () => 'CUDA error' });
  await assert.rejects(chatStream({ model: 'm', messages: [] }, defaults(), { fetchFn }), (e) => !/tool.?call|XML syntax|invalid character|unexpected end of JSON|no user query/i.test(e.message));
});
