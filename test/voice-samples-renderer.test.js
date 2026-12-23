const test = require('node:test');
const assert = require('node:assert');
const { floatToInt16, joinInt16 } = require('../src/renderer/voice-samples');

test('floatToInt16: 0 → 0, 1 → 32767, -1 → -32768', () => {
  const out = floatToInt16(Float32Array.from([0, 1, -1]));
  assert.deepStrictEqual(Array.from(out), [0, 32767, -32768]);
});

test('floatToInt16: обрезка за пределами [-1..1]', () => {
  const out = floatToInt16([2, -3, 1.5]);
  assert.deepStrictEqual(Array.from(out), [32767, -32768, 32767]);
});

test('floatToInt16: 0.5 и -0.5 округляются', () => {
  const out = floatToInt16([0.5, -0.5]);
  assert.deepStrictEqual(Array.from(out), [16384, -16384]);
});

test('floatToInt16: пустой вход — пустой выход, NaN → 0', () => {
  assert.strictEqual(floatToInt16([]).length, 0);
  assert.deepStrictEqual(Array.from(floatToInt16([NaN])), [0]);
});

test('joinInt16: склейка кусков по порядку', () => {
  const out = joinInt16([Int16Array.from([1, 2]), Int16Array.from([]), Int16Array.from([3])]);
  assert.deepStrictEqual(Array.from(out), [1, 2, 3]);
  assert.strictEqual(joinInt16([]).length, 0);
});
