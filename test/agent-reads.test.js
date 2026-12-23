const test = require('node:test');
const assert = require('node:assert');
const { trackReads } = require('../src/main/engine');

test('a successful ws_read with reads counts every file it read', () => {
  const seen = new Set();
  trackReads(seen, 'ws_read', { reads: [{ path: 'a.js' }, { path: 'b.js', start: 1, end: 5 }] }, true);
  assert.deepStrictEqual([...seen].sort(), ['a.js', 'b.js']);
});

test('a single-path ws_read counts its file, a failed one counts nothing', () => {
  const seen = new Set();
  trackReads(seen, 'ws_read', { path: 'c.js' }, true);
  trackReads(seen, 'ws_read', { path: 'd.js' }, false);
  trackReads(seen, 'ws_edit', { path: 'e.js' }, true);
  assert.deepStrictEqual([...seen], ['c.js']);
});

test('the reads of a call make progress: a second read of the same file adds nothing', () => {
  const seen = new Set();
  trackReads(seen, 'ws_read', { reads: [{ path: 'a.js' }, { path: 'b.js' }] }, true);
  trackReads(seen, 'ws_read', { reads: [{ path: 'a.js' }] }, true);
  assert.strictEqual(seen.size, 2);
});
