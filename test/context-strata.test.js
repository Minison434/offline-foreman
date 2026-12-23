const test = require('node:test');
const assert = require('node:assert');
const { isContextOverflow, overflowNumbers } = require('../src/main/context');

test('the overflow answer of Strata (text of a real run, 23.12) is recognised and its numbers are read', () => {
  const err = new Error('llama HTTP 400: {"error": {"type": "invalid_request_error", "message": "request exceeds the context window: the prompt (130861 tokens) leaves 203 of the 131072-');
  assert.strictEqual(isContextOverflow(err), true);
  assert.deepStrictEqual(overflowNumbers(err), { used: 130861, limit: 131072 });
});
