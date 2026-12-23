const test = require('node:test');
const assert = require('node:assert');
const { parseEdgeTests, parseEdgeTestsDetailed } = require('../src/main/edgetests');

test('parse: a cut answer gives the complete tests and repaired=true', () => {
  const text = '{"tests":["assert.ok(1);","assert.ok(2);","assert.ok(3);","assert.ok(4'
  const r = parseEdgeTestsDetailed(text, 8);
  assert.deepStrictEqual(r.tests, ['assert.ok(1);', 'assert.ok(2);', 'assert.ok(3);']);
  assert.strictEqual(r.repaired, true);
  assert.strictEqual(r.error, null);
});

test('parse: an escaped \\\' inside a string is read', () => {
  const r = parseEdgeTestsDetailed('{"tests":["assert.strictEqual(s.f(\\\'a\\\'), 1);"]}');
  assert.deepStrictEqual(r.tests, ["assert.strictEqual(s.f('a'), 1);"]);
  assert.strictEqual(r.repaired, true);
});

test('parse: a raw newline inside a string is read', () => {
  const r = parseEdgeTestsDetailed('{"tests":["const x = 1;\nassert.ok(x);"]}');
  assert.deepStrictEqual(r.tests, ['const x = 1;\nassert.ok(x);']);
  assert.strictEqual(r.repaired, true);
});

test('parse: an answer inside a ```json fence is read', () => {
  const r = parseEdgeTestsDetailed('```json\n{"tests":["assert.ok(1);"]}\n```');
  assert.deepStrictEqual(r.tests, ['assert.ok(1);']);
  assert.strictEqual(r.repaired, true);
});

test('parse: garbage gives [] and does not throw', () => {
  const r = parseEdgeTestsDetailed('here are my tests, sorry');
  assert.deepStrictEqual(r.tests, []);
  assert.ok(r.error);
  assert.deepStrictEqual(parseEdgeTests('{{{'), []);
});

test('parse: a valid answer is not changed and repaired=false', () => {
  const r = parseEdgeTestsDetailed('{"tests":["assert.ok(1);","assert.ok(2);"]}', 8);
  assert.deepStrictEqual(r.tests, ['assert.ok(1);', 'assert.ok(2);']);
  assert.strictEqual(r.repaired, false);
  assert.strictEqual(r.error, null);
});

test('parse: parseEdgeTests is the .tests of the detailed parser', () => {
  const text = '{"tests":["a","b","c","d';
  assert.deepStrictEqual(parseEdgeTests(text, 8), parseEdgeTestsDetailed(text, 8).tests);
});
