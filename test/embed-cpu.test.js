const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { embed } = require('../src/main/ollama');
const { createMemory } = require('../src/main/memory');
const { defaults, SCHEMA } = require('../src/main/settings');

const okFetch = (log) => async (url, init) => { log.push(JSON.parse(init.body)); return new Response(JSON.stringify({ embeddings: [[1, 0]] }), { status: 200 }); };

test('embeddingsOnCpu is on by default and sits with the embedding model', () => {
  assert.strictEqual(defaults().embeddingsOnCpu, true);
  const s = SCHEMA.find((x) => x.key === 'embeddingsOnCpu');
  assert.strictEqual(s.group, 'Data');
  assert.strictEqual(s.type, 'boolean');
});

test('num_gpu 0 is sent by default and when the setting is on', async () => {
  const log = [];
  await embed(['a'], 'bge-m3', defaults(), { fetchFn: okFetch(log) });
  await embed(['a'], 'bge-m3', { ...defaults(), embeddingsOnCpu: true }, { fetchFn: okFetch(log) });
  assert.deepStrictEqual(log[0].options, { num_gpu: 0 });
  assert.deepStrictEqual(log[1].options, { num_gpu: 0 });
});

test('num_gpu is not sent when embeddingsOnCpu is off', async () => {
  const log = [];
  await embed(['a'], 'bge-m3', { ...defaults(), embeddingsOnCpu: false }, { fetchFn: okFetch(log) });
  assert.strictEqual('options' in log[0], false);
  assert.strictEqual(log[0].model, 'bge-m3');
});

test('a failing embedder does not leak out of the search: word matching answers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embcpu-'));
  const settings = defaults();
  const m = createMemory({ dir, getSettings: () => settings, embedder: async () => { throw new Error('connect ECONNREFUSED'); } });
  m.addNote({ text: 'The tax invoice is due on Friday', tags: [] });
  const found = await m.searchSmart('tax');
  assert.strictEqual(found.length, 1);
  assert.strictEqual(m.semanticState().mode, 'words');
});

test('an HTTP error from Ollama in embed() is a thrown error that the search turns into word matching', async () => {
  const fetchFn = async () => new Response('model not found', { status: 404 });
  await assert.rejects(embed(['a'], 'bge-m3', defaults(), { fetchFn }), /embedding HTTP 404/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embcpu-'));
  const m = createMemory({ dir, getSettings: () => defaults(), embedder: (texts, model) => embed(texts, model, defaults(), { fetchFn }) });
  m.addNote({ text: 'The tax invoice is due on Friday', tags: [] });
  assert.strictEqual((await m.searchSmart('tax')).length, 1);
  assert.strictEqual(m.semanticState().mode, 'words');
});
