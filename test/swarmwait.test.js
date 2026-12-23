'use strict';
// Unit tests of the waiting answers: reading a short reply, the options, the classifier, the card state.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shortAnswer, withOption, classify, waitingOf, setWait, staleAll } = require('../src/main/swarmwait');
const { createCardStore } = require('../src/main/cardstore');

const Q = ['удалять ли конфиг (варианты: да / нет)', 'скин (варианты: синий / красный)'];

test('shortAnswer: consent, refusal, unsure, numbers and option texts are short answers; a refusal with a request is not', () => {
  assert.equal(shortAnswer('да', Q), true);
  assert.equal(shortAnswer('Нет.', Q), true);
  assert.equal(shortAnswer('хз', Q), true);
  assert.equal(shortAnswer('не знаю', Q), true);
  assert.equal(shortAnswer('2', Q), true);
  assert.equal(shortAnswer('вариант 1', Q), true);
  assert.equal(shortAnswer('Красный', Q), true);
  assert.equal(shortAnswer('нет, лучше сделай X', Q), false);
  assert.equal(shortAnswer('Создай файл docs/other.md с текстом', Q), false);
  assert.equal(shortAnswer('', Q), false);
});

test('withOption: a number becomes the option text when one question has that option; otherwise the text stays', () => {
  assert.equal(withOption('2', [Q[0]]), '2 (нет)');
  assert.equal(withOption('2', Q), '2', 'two questions have a 2nd option: not taken');
  assert.equal(withOption('2', ['без вариантов']), '2');
  assert.equal(withOption('да', Q), 'да');
  assert.equal(withOption('3', Q), '3');
});

test('classify: only answers true with new_request not true is an answer; everything else is new', async () => {
  const ask = (reply) => classify({ text: 'x', questions: Q, chat: async () => reply });
  assert.equal(await ask({ content: '{"answers": true, "new_request": false}' }), 'answer');
  assert.equal(await ask('```json\n{"answers": true, "new_request": false}\n```'), 'answer');
  assert.equal(await ask({ content: '{"answers": true, "new_request": true}' }), 'new');
  assert.equal(await ask({ content: '{"answers": false, "new_request": false}' }), 'new');
  assert.equal(await ask({ content: 'not json at all' }), 'new');
  assert.equal(await classify({ text: 'x', questions: Q, chat: async () => { throw new Error('down'); } }), 'new');
});

test('classify: a stop by the signal is passed on', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(classify({ text: 'x', questions: Q, signal: ac.signal, chat: async () => { throw new Error('aborted'); } }), /aborted/);
});

test('card state: waiting cards are grouped by request, keep the chat and the live flag, and stop being live', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmwait-'));
  try {
    const store = createCardStore(dir);
    const card = (id, parent, extra = {}) => store.save({ id, parent, status: 'new', reason: 'question', questions: ['q1'], createdAt: id, ...extra });
    card('c1aaaa', 'p1');
    card('c2aaaa', 'p1', { gate: 'irreversible' });
    card('c3aaaa', 'p2');
    store.save({ id: 'c4aaaa', parent: 'p3', status: 'done', reason: null, createdAt: 'c4' });
    const before = waitingOf(store);
    assert.ok(before.every((x) => x.live === false && x.chat === null), 'no chat and not live before setWait');
    setWait(store, 'p1', 'chat-A', true);
    setWait(store, 'p2', 'chat-B', true);
    let w = waitingOf(store);
    assert.equal(w.length, 2);
    assert.equal(w[0].parent, 'p2', 'newest first');
    const p1 = w.find((x) => x.parent === 'p1');
    assert.equal(p1.chat, 'chat-A');
    assert.equal(p1.live, true);
    assert.equal(p1.openQuestions, true, 'one card without a gate');
    assert.deepEqual(p1.questions, ['q1']);
    staleAll(store);
    w = waitingOf(store);
    assert.ok(w.every((x) => x.live === false));
    assert.equal(w.find((x) => x.parent === 'p1').chat, 'chat-A', 'the chat stays');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
