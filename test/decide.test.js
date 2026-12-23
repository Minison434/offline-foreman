const test = require('node:test');
const assert = require('node:assert');
const { decideViaChat, parseAnswer } = require('../src/main/decide');
const { defaults } = require('../src/main/settings');

const Q = { r1: { type: 'noul', instructions: 'Is the login implemented?', criteria: { true: 'the code does it', false: 'it is missing' } } };
const reply = (content) => async () => ({ content });

test('a correct JSON answer becomes {name: {noul: p}}', async () => {
  const out = await decideViaChat('llama:m', 'evidence', Q, defaults(), { chat: reply('{"answer": true, "p": 0.9}') });
  assert.deepStrictEqual(out, { r1: { noul: 0.9 } });
});

test('the JSON inside a ``` block is read too', async () => {
  const out = await decideViaChat('llama:m', 'evidence', Q, defaults(), { chat: reply('Here it is:\n```json\n{"answer": false, "p": 0.2}\n```') });
  assert.deepStrictEqual(out, { r1: { noul: 0.2 } });
});

test('garbage is an error, not a guess', async () => {
  await assert.rejects(decideViaChat('llama:m', 'e', Q, defaults(), { chat: reply('I think it is probably fine') }), /not JSON/);
  await assert.rejects(decideViaChat('llama:m', 'e', Q, defaults(), { chat: reply('{"answer": "yes", "p": 0.5}') }), /boolean "answer"/);
  await assert.rejects(decideViaChat('llama:m', 'e', Q, defaults(), { chat: reply('{"answer": true}') }), /number "p"/);
  await assert.rejects(decideViaChat('llama:m', 'e', Q, defaults(), { chat: reply('{"answer": true, "p": "high"}') }), /number "p"/);
});

test('p outside 0..1 is cut to the range', () => {
  assert.strictEqual(parseAnswer('{"answer": true, "p": 1.7}').p, 1);
  assert.strictEqual(parseAnswer('{"answer": false, "p": -0.3}').p, 0);
});

test('every question is asked once, in order, with the model name and the evidence', async () => {
  const seen = [];
  const qs = { r1: Q.r1, r2: { instructions: 'Are tests present?', criteria: {} } };
  const out = await decideViaChat('llama:qwen', 'THE EVIDENCE', qs, defaults(), {
    chat: async (req) => { seen.push(req); return { content: `{"answer": true, "p": ${seen.length / 10}}` }; },
  });
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(seen[0].model, 'llama:qwen');
  assert.ok(seen[0].messages.some((m) => m.content.includes('THE EVIDENCE') && m.content.includes('Is the login implemented?')));
  assert.deepStrictEqual(out, { r1: { noul: 0.1 }, r2: { noul: 0.2 } });
});
