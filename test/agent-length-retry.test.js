// A step whose answer stopped at the output limit (finish=length) is asked again in smaller pieces; its tool call never runs.
const test = require('node:test');
const assert = require('node:assert');
const { shouldRetryOnLength } = require('../src/main/engine');

test('length: retry while the run has retries left', () => {
  const out = { content: '', toolCalls: [{ function: { name: 'ws_write', arguments: {} } }], stats: { doneReason: 'length' } };
  assert.strictEqual(shouldRetryOnLength(out, 0, 4), true);
  assert.strictEqual(shouldRetryOnLength(out, 3, 4), true);
  assert.strictEqual(shouldRetryOnLength(out, 4, 4), false);
});

test('stop: no retry', () => {
  assert.strictEqual(shouldRetryOnLength({ stats: { doneReason: 'stop' } }, 0, 4), false);
});

test('no stats: no retry', () => {
  assert.strictEqual(shouldRetryOnLength({ content: 'x' }, 0, 4), false);
  assert.strictEqual(shouldRetryOnLength(undefined, 0, 4), false);
});
