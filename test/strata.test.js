const test = require('node:test');
const assert = require('node:assert');
const { createStrata } = require('../src/main/strata');
const { defaults } = require('../src/main/settings');

const settings = (extra = {}) => ({ ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080/v1', agentModel: 'llama:qwen4-35b-a3b', strataLaunchCmd: 'start-server.bat', strataStopCmd: 'stop-server.cmd', ...extra });

// fake clock: sleep moves time forward, so the wait loop ends at once
function fakes({ answers = [], alive = false } = {}) {
  const calls = { http: [], spawn: [], lock: 0, released: 0 };
  let t = 0;
  const queue = [...answers];
  const deps = {
    http: async (url) => { calls.http.push(url); return queue.length ? queue.shift() : alive; },
    spawn: (cmd, opts) => { calls.spawn.push({ cmd, opts }); return { on() {}, unref() {} }; },
    sleep: async (ms) => { t += ms; },
    now: () => t,
    acquire: async () => { calls.lock++; return () => { calls.released++; }; },
  };
  return { calls, deps };
}

test('a server that already answers is used, nothing is started', async () => {
  const { calls, deps } = fakes({ alive: true });
  const s = createStrata({ getSettings: () => settings(), lockFile: '/x/gpu.lock', deps });
  const r = await s.ensure();
  assert.deepStrictEqual(r, { ok: true, started: false });
  assert.strictEqual(calls.spawn.length, 0);
  assert.strictEqual(calls.lock, 0);
  assert.strictEqual(calls.http[0], 'http://127.0.0.1:8080/v1/models');
});

test('a dead server is started hidden and detached, then ready', async () => {
  const { calls, deps } = fakes({ answers: [false, false, true] });
  const statuses = [];
  const s = createStrata({ getSettings: () => settings(), lockFile: '/x/gpu.lock', deps });
  const r = await s.ensure((st) => statuses.push(st.key));
  assert.deepStrictEqual(r, { ok: true, started: true });
  assert.strictEqual(calls.spawn.length, 1);
  assert.strictEqual(calls.spawn[0].cmd, settings().strataLaunchCmd);
  assert.strictEqual(calls.spawn[0].opts.windowsHide, true);
  assert.strictEqual(calls.spawn[0].opts.detached, true);
  assert.strictEqual(calls.lock, 1);
  assert.strictEqual(calls.released, 1);
  assert.deepStrictEqual(statuses, ['strata-starting', 'strata-ready']);
});

test('no answer within the timeout gives ok:false and releases the lock', async () => {
  const { calls, deps } = fakes({ alive: false });
  const s = createStrata({ getSettings: () => settings({ strataStartTimeoutSec: 10 }), lockFile: '/x/gpu.lock', deps });
  const r = await s.ensure();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'timeout');
  assert.strictEqual(calls.released, 1);
});

test('a non-llama agent model needs no Strata', async () => {
  const { calls, deps } = fakes();
  const s = createStrata({ getSettings: () => settings({ agentModel: 'qwen3.8:27b' }), lockFile: '/x/gpu.lock', deps });
  assert.strictEqual(s.needed(settings({ agentModel: 'qwen3.8:27b' })), false);
  assert.deepStrictEqual(await s.ensure(), { ok: true, started: false });
  assert.strictEqual(calls.http.length, 0);
  assert.strictEqual(calls.spawn.length, 0);
});

test('strataAutoStart off means nothing is started', async () => {
  const { calls, deps } = fakes();
  const s = createStrata({ getSettings: () => settings({ strataAutoStart: false }), lockFile: '/x/gpu.lock', deps });
  assert.deepStrictEqual(await s.ensure(), { ok: true, started: false });
  assert.strictEqual(calls.spawn.length, 0);
});

test('parallel ensure calls share one start', async () => {
  const { calls, deps } = fakes({ answers: [false, false, true] });
  const s = createStrata({ getSettings: () => settings(), lockFile: '/x/gpu.lock', deps });
  const [a, b] = await Promise.all([s.ensure(), s.ensure()]);
  assert.deepStrictEqual(a, { ok: true, started: true });
  assert.deepStrictEqual(b, a);
  assert.strictEqual(calls.spawn.length, 1);
});

test('stop runs strataStopCmd hidden', async () => {
  const { calls, deps } = fakes();
  const s = createStrata({ getSettings: () => settings(), lockFile: '/x/gpu.lock', deps });
  assert.deepStrictEqual(await s.stop(), { ok: true });
  assert.strictEqual(calls.spawn.length, 1);
  assert.strictEqual(calls.spawn[0].cmd, settings().strataStopCmd);
  assert.strictEqual(calls.spawn[0].opts.windowsHide, true);
});

test('new settings have safe defaults', () => {
  const d = defaults();
  assert.strictEqual(d.strataAutoStart, true);
  assert.strictEqual(d.strataLaunchCmd, '');
  assert.strictEqual(d.strataStartTimeoutSec, 180);
  assert.strictEqual(d.strataStopCmd, '');
});

test('an empty llama.cpp address gives ok:false with the code no-url, nothing is started', async () => {
  const { calls, deps } = fakes();
  const s = createStrata({ getSettings: () => settings({ llamaServerUrl: '' }), lockFile: '/x/gpu.lock', deps });
  const r = await s.ensure();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'no-url');
  assert.strictEqual(calls.spawn.length, 0);
});

test('a launch command that cannot run gives the code start-failed and releases the lock', async () => {
  const { calls, deps } = fakes();
  deps.spawn = () => { throw new Error('spawn denied'); };
  const s = createStrata({ getSettings: () => settings(), lockFile: '/x/gpu.lock', deps });
  const r = await s.ensure();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'start-failed');
  assert.strictEqual(calls.released, 1);
});

test('force starts the server even when strataAutoStart is off', async () => {
  const { calls, deps } = fakes({ answers: [false, false, true] });
  const s = createStrata({ getSettings: () => settings({ strataAutoStart: false }), lockFile: '/x/gpu.lock', deps });
  const r = await s.ensure(() => {}, { force: true });
  assert.deepStrictEqual(r, { ok: true, started: true });
  assert.strictEqual(calls.spawn.length, 1);
});

test('an empty launch command gives the code no-launch-cmd, nothing is started', async () => {
  const { calls, deps } = fakes();
  const s = createStrata({ getSettings: () => settings({ strataLaunchCmd: '' }), lockFile: '/x/gpu.lock', deps });
  const r = await s.ensure();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'no-launch-cmd');
  assert.strictEqual(calls.spawn.length, 0);
  assert.strictEqual(calls.lock, 0);
});

test('a server that answers needs no launch command', async () => {
  const { deps } = fakes({ alive: true });
  const s = createStrata({ getSettings: () => settings({ strataLaunchCmd: '' }), lockFile: '/x/gpu.lock', deps });
  assert.deepStrictEqual(await s.ensure(), { ok: true, started: false });
});

test('an empty stop command gives the code no-stop-cmd, nothing is run', async () => {
  const { calls, deps } = fakes();
  const s = createStrata({ getSettings: () => settings({ strataStopCmd: '' }), lockFile: '/x/gpu.lock', deps });
  assert.deepStrictEqual(await s.stop(), { ok: false, error: 'no-stop-cmd' });
  assert.strictEqual(calls.spawn.length, 0);
});
