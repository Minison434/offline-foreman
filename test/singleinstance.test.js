const test = require('node:test');
const assert = require('node:assert');
const { acquire } = require('../src/main/singleinstance');

function fakeApp(lockResult) {
  const app = { locks: 0, handlers: {} };
  app.requestSingleInstanceLock = () => { app.locks += 1; return lockResult; };
  app.on = (ev, fn) => { app.handlers[ev] = fn; };
  return app;
}

test('with HUB_DATA_DIR set no lock is asked for and the start goes on', () => {
  const app = fakeApp(false);
  assert.strictEqual(acquire(app, { HUB_DATA_DIR: '/tmp/x' }, () => {}), true);
  assert.strictEqual(app.locks, 0);
  assert.strictEqual(app.handlers['second-instance'], undefined);
});

test('without HUB_DATA_DIR a refused lock means quit (false)', () => {
  const app = fakeApp(false);
  assert.strictEqual(acquire(app, {}, () => {}), false);
  assert.strictEqual(app.locks, 1);
  assert.strictEqual(app.handlers['second-instance'], undefined);
});

test('the first copy gets the lock and a second start calls onSecond', () => {
  const app = fakeApp(true);
  let focused = 0;
  assert.strictEqual(acquire(app, {}, () => { focused += 1; }), true);
  assert.strictEqual(app.locks, 1);
  assert.strictEqual(typeof app.handlers['second-instance'], 'function');
  app.handlers['second-instance']({}, [], '');
  assert.strictEqual(focused, 1);
});
