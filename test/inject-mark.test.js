// The "Дописать агенту" mark in the feed: pending until the engine takes the line, FIFO by text, label cut to ~200.
const test = require('node:test');
const assert = require('node:assert');
const Steps = require('../src/renderer/steps');

test('add: a pending mark with an id and the label', () => {
  const tr = Steps.createInjectTracker();
  const m = tr.add('  смотри на config.js  ');
  assert.ok(m.id);
  assert.strictEqual(m.label, 'смотри на config.js');
  assert.deepStrictEqual(tr.pending(), [{ id: m.id, label: 'смотри на config.js' }]);
  assert.strictEqual(tr.add('   '), null);
});

test('resolve with the same text removes the mark and returns its id', () => {
  const tr = Steps.createInjectTracker();
  const m = tr.add('поправь тест');
  assert.strictEqual(tr.resolve('поправь тест'), m.id);
  assert.deepStrictEqual(tr.pending(), []);
  assert.strictEqual(tr.resolve('поправь тест'), null);
});

test('two identical texts: resolved one by one in FIFO order', () => {
  const tr = Steps.createInjectTracker();
  const a = tr.add('ещё раз');
  const b = tr.add('ещё раз');
  assert.notStrictEqual(a.id, b.id);
  assert.strictEqual(tr.resolve('ещё раз'), a.id);
  assert.deepStrictEqual(tr.pending(), [{ id: b.id, label: 'ещё раз' }]);
  assert.strictEqual(tr.resolve('ещё раз'), b.id);
  assert.strictEqual(tr.resolve('ещё раз'), null);
});

test('resolve without a mark gives null and leaves the others alone', () => {
  const tr = Steps.createInjectTracker();
  const m = tr.add('один');
  assert.strictEqual(tr.resolve('другой'), null);
  assert.deepStrictEqual(tr.pending(), [{ id: m.id, label: 'один' }]);
});

test('remove drops one mark, drain returns the rest and clears them', () => {
  const tr = Steps.createInjectTracker();
  const a = tr.add('a');
  const b = tr.add('b');
  assert.strictEqual(tr.remove(a.id), true);
  assert.strictEqual(tr.remove(a.id), false);
  assert.deepStrictEqual(tr.drain(), [{ id: b.id, label: 'b' }]);
  assert.deepStrictEqual(tr.pending(), []);
});

test('label: a long line is cut to about 200 characters with an ellipsis', () => {
  const long = 'я'.repeat(500);
  const label = Steps.formatInjectLabel(long);
  assert.strictEqual(label.length, 200);
  assert.ok(label.endsWith('…'));
  assert.strictEqual(Steps.formatInjectLabel('коротко'), 'коротко');
  const tr = Steps.createInjectTracker();
  const m = tr.add(long);
  assert.strictEqual(m.label, label);
  assert.strictEqual(tr.resolve(long), m.id);
});
