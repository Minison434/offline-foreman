const test = require('node:test');
const assert = require('node:assert');
const { ensureServer, stopServer } = require('../src/main/llamaserver');
const { defaults } = require('../src/main/settings');

const on = (extra = {}) => ({ ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080/v1', llamaServerCommand: 'D:/x/run.bat', ...extra });
const fakeChild = () => ({ pid: 1, on() {} });

test('setting is off by default', async () => {
  assert.strictEqual(defaults().llamaServerCommand, '');
  assert.strictEqual((await ensureServer(defaults())).started, false);
});

test('skips when the server already answers, the file is missing or the type is wrong', async () => {
  let calls = 0;
  const spawn = () => { calls++; return fakeChild(); };
  assert.strictEqual((await ensureServer(on(), { exists: () => true, answers: async () => true, spawn })).started, false);
  assert.strictEqual((await ensureServer(on(), { exists: () => false, answers: async () => false, spawn })).started, false);
  assert.strictEqual((await ensureServer(on({ llamaServerCommand: 'D:/x/run.txt' }), { exists: () => true, answers: async () => false, spawn })).started, false);
  assert.strictEqual((await ensureServer(on({ llamaServerUrl: '' }), { exists: () => true, answers: async () => false, spawn })).started, false);
  assert.strictEqual(calls, 0);
});

test('starts a .bat through cmd once, and stop kills only what it started', async () => {
  const seen = [];
  const spawn = (c, a, o) => { seen.push([c, a, o.cwd]); return fakeChild(); };
  const r = await ensureServer(on(), { exists: () => true, answers: async () => false, spawn });
  assert.strictEqual(r.started, true);
  assert.deepStrictEqual(seen[0].slice(0, 2), ['cmd.exe', ['/c', 'D:' + String.fromCharCode(92) + 'x' + String.fromCharCode(92) + 'run.bat']]);
  assert.strictEqual((await ensureServer(on(), { exists: () => true, answers: async () => false, spawn })).started, false);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(stopServer(), true);
  assert.strictEqual(stopServer(), false);
});
