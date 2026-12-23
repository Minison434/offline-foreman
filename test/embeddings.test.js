const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMemory } = require('../src/main/memory');
const { cosine, blend } = require('../src/main/embeddings');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'emb-'));
// a fake model: one axis per meaning, so "car" and "automobile" are the same direction although the words differ
const AXES = [['car', 'automobile', 'vehicle'], ['cat', 'kitten', 'feline'], ['tax', 'invoice', 'vat']];
const vec = (text) => AXES.map((words) => (words.some((w) => String(text).toLowerCase().includes(w)) ? 1 : 0));
function setup(over = {}, embedder) {
  const calls = { texts: 0, requests: 0 };
  const settings = { ...defaults(), ...over };
  const emb = embedder || (async (texts) => { calls.requests += 1; calls.texts += texts.length; return texts.map(vec); });
  const m = createMemory({ dir: tmp(), getSettings: () => settings, embedder: emb });
  return { m, calls, settings };
}

test('cosine and the blend of words and meaning', () => {
  assert.strictEqual(cosine([1, 0], [1, 0]), 1);
  assert.strictEqual(cosine([1, 0], [0, 1]), 0);
  assert.strictEqual(cosine([0, 0], [1, 1]), 0);
  assert.ok(blend(0, 0.8) > blend(0, 0.35));
  assert.strictEqual(blend(0, 0.2), 0);
  assert.ok(blend(4, null) === 1);
});

test('a note is found by meaning although no word matches', async () => {
  const { m } = setup();
  m.addNote({ text: 'The automobile needs a new battery', tags: [] });
  m.addNote({ text: 'The kitten sleeps all day', tags: [] });
  assert.deepStrictEqual(m.search('car repair').map((n) => n.text), []); // words alone find nothing
  const found = await m.searchSmart('car repair');
  assert.deepStrictEqual(found.map((n) => n.text), ['The automobile needs a new battery']);
});

test('vectors are cached: only new or changed notes are embedded again', async () => {
  const { m, calls } = setup();
  const a = m.addNote({ text: 'automobile one', tags: [] });
  m.addNote({ text: 'kitten two', tags: [] });
  await m.searchSmart('car');
  assert.strictEqual(calls.texts, 3); // two notes and the request
  await m.searchSmart('car');
  assert.strictEqual(calls.texts, 4); // only the request
  m.updateNote(a.id, { text: 'automobile one, changed' });
  await m.searchSmart('car');
  assert.strictEqual(calls.texts, 6); // the changed note and the request
});

test('without the model memory still works with words, and a failure is not retried at once', async () => {
  let asked = 0;
  const { m } = setup({}, async () => { asked += 1; throw new Error('model not found'); });
  m.addNote({ text: 'The tax invoice is due on Friday', tags: [] });
  const found = await m.searchSmart('tax');
  assert.strictEqual(found.length, 1);
  assert.strictEqual(m.semanticState().mode, 'words');
  assert.match(m.semanticState().error, /not found/);
  await m.searchSmart('tax');
  assert.strictEqual(asked, 1); // paused for a minute
});

test('the switch turns meaning search off, and no embedder means words only', async () => {
  const off = setup({ semanticMemory: false });
  off.m.addNote({ text: 'automobile', tags: [] });
  assert.deepStrictEqual(await off.m.searchSmart('car'), []);
  assert.strictEqual(off.calls.requests, 0);
  const none = createMemory({ dir: tmp(), getSettings: () => ({ ...defaults() }) });
  none.addNote({ text: 'tax invoice', tags: [] });
  assert.strictEqual((await none.searchSmart('tax')).length, 1);
  assert.strictEqual(none.semanticState().on, false);
});

test('the context for the manager uses the meaning search', async () => {
  const { m } = setup();
  m.addNote({ kind: 'fact', text: 'The vehicle is parked on level two', tags: [] });
  const ctx = await m.contextForAsync('where is the car');
  assert.match(ctx.text, /parked on level two/);
});
