// Count forms of the window: ru 1 шаг / 2-4 шага / 5+ шагов (11-14 шагов); en 1 step / N steps.
const test = require('node:test');
const assert = require('node:assert');
const Plural = require('../src/renderer/plural');

test('ru forms: 1 one, 2-4 few, 5+ and 11-14 many, 21 one, 22 few', () => {
  const f = (n) => Plural.form(n, 'ru');
  assert.strictEqual(f(1), 'one');
  assert.strictEqual(f(2), 'few');
  assert.strictEqual(f(5), 'many');
  assert.strictEqual(f(11), 'many');
  assert.strictEqual(f(21), 'one');
  assert.strictEqual(f(22), 'few');
});

test('en forms: 1 is one, the rest other', () => {
  assert.strictEqual(Plural.form(1, 'en'), 'one');
  assert.strictEqual(Plural.form(2, 'en'), 'other');
  assert.strictEqual(Plural.form(0, 'en'), 'other');
});
