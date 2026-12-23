// The status line: one failed check is not shown as "down"; three in a row are, a refused connection at once; a success clears it.
const test = require('node:test');
const assert = require('node:assert');
const StatusGate = require('../src/renderer/statusgate');

const ok = (...models) => ({ ok: true, models });
const fail = (error) => ({ ok: false, error });
const up = { n: 1 };
const one = [{ name: 'a' }];

test('a success shows the count of local models', () => {
  const g = StatusGate.create({ threshold: 3 });
  assert.deepStrictEqual(g.update(ok(...one, { name: 'c', cloud: true })), { n: 1 });
});

test('one or two failures in a row show nothing new and keep the line as it was', () => {
  const g = StatusGate.create({ threshold: 3 });
  assert.strictEqual(g.update(fail('fetch failed')), null);
  assert.strictEqual(g.update(fail('fetch failed')), null);
  g.update(ok(...one));
  assert.deepStrictEqual(g.update(fail('fetch failed')), up); // success before: the up state stays
});

test('three failures in a row show down', () => {
  const g = StatusGate.create({ threshold: 3 });
  g.update(fail('fetch failed'));
  g.update(fail('fetch failed'));
  assert.deepStrictEqual(g.update(fail('fetch failed')), { down: 'fetch failed' });
});

test('a refused connection shows down at once', () => {
  const g = StatusGate.create({ threshold: 3 });
  assert.deepStrictEqual(g.update(fail('connect ECONNREFUSED 127.0.0.1:11434')), { down: 'connect ECONNREFUSED 127.0.0.1:11434' });
});

test('one success after down clears it', () => {
  const g = StatusGate.create({ threshold: 3 });
  g.update(fail('connect ECONNREFUSED 127.0.0.1:11434'));
  assert.deepStrictEqual(g.update(ok(...one)), up);
});

test('a failure after a success keeps the up state, and the count starts again', () => {
  const g = StatusGate.create({ threshold: 3 });
  g.update(ok(...one));
  g.update(fail('fetch failed'));
  g.update(fail('fetch failed'));
  assert.deepStrictEqual(g.update(fail('fetch failed')), { down: 'fetch failed' });
  g.update(ok(...one));
  assert.deepStrictEqual(g.update(fail('fetch failed')), up);
});
