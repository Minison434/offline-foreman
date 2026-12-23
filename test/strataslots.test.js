const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSlots, noteRestart } = require('../src/main/strataslots');

const MODEL = 'llama:test-model';
const BASE = 'http://127.0.0.1:8080';
const SAVE = `${BASE}/slots/0?action=save`;
const RESTORE = `${BASE}/slots/0?action=restore`;
const OK = { ok: true, status: 200 };

/** A fake fetch: every request goes to calls as {url, body}; respond(url) gives the answer. */
function fakeFetch(respond = () => OK) {
  const calls = [];
  const fn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    return respond(url, body);
  };
  return { fn, calls };
}

/** Fake timers: setTimeoutFn keeps the callbacks in timers; fire() calls the last live one. */
function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false, fired: false }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { if (t) t.cleared = true; },
    fire() {
      const live = timers.filter((t) => !t.cleared && !t.fired);
      if (!live.length) return false;
      const t = live[live.length - 1];
      t.fired = true;
      t.fn();
      return true;
    },
    live() { return timers.filter((t) => !t.cleared && !t.fired).length; },
  };
}

const T0 = Date.parse('2026-12-14T10:00:00Z');

function make({ settings = {}, respond, fsApi, log, now } = {}) {
  const f = fakeFetch(respond);
  const timers = fakeTimers();
  const logs = [];
  const clock = { now: T0 };
  const s = createSlots({
    getSettings: () => ({ strataSessionSave: true, llamaServerUrl: `${BASE}/v1`, strataSessionMaxFiles: 20, strataSessionMaxGB: 20, strataSessionDir: '', ...settings }),
    fetch: f.fn,
    log: (m) => { logs.push(m); if (log) log(m); },
    fsApi: fsApi || fs,
    now: now || (() => clock.now),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  return { s, calls: f.calls, logs, timers, clock };
}

/** Runs steps like ['b', chat, role] (before) or ['a', chat, role, tokens] (after; tokens 20000 by default), then saves the owner and waits. */
async function run(s, steps) {
  for (const [op, chat, role, tokens = 20000] of steps) {
    if (op === 'b') await s.before(chat, role, MODEL);
    else s.after(chat, role, MODEL, { tokens });
  }
  await s.flush();
  await s.idle();
}

const urls = (calls) => calls.map((c) => c.url);

test('the owner is saved as <chat>-agent.bin at the server root, not under /v1', async () => {
  const { s, calls } = make();
  await run(s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent']]);
  const saves = calls.filter((c) => c.url === SAVE);
  assert.strictEqual(saves.length, 1, JSON.stringify(urls(calls)));
  assert.deepStrictEqual(saves[0].body, { filename: 'c1-agent.bin' });
});

test('before for another chat restores its file; the same chat twice restores only once', async () => {
  const { s, calls } = make();
  await run(s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent'], ['b', 'c2', 'agent']]);
  const restores = calls.filter((c) => c.url === RESTORE);
  assert.deepStrictEqual(restores.map((c) => c.body.filename), ['c1-agent.bin', 'c2-agent.bin']);

  const same = make();
  await run(same.s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent'], ['b', 'c1', 'agent'], ['a', 'c1', 'agent']]);
  assert.strictEqual(same.calls.filter((c) => c.url === RESTORE).length, 1, JSON.stringify(urls(same.calls)));
});

test('A, B, A: the second visit to A restores A again', async () => {
  const { s, calls } = make();
  await run(s, [['b', 'A', 'agent'], ['a', 'A', 'agent'], ['b', 'B', 'agent'], ['a', 'B', 'agent'], ['b', 'A', 'agent'], ['a', 'A', 'agent']]);
  const restores = calls.filter((c) => c.url === RESTORE).map((c) => c.body.filename);
  assert.strictEqual(restores.filter((n) => n === 'A-agent.bin').length, 2, JSON.stringify(restores));
  assert.ok(restores.includes('B-agent.bin'));
});

test('a save answered 404 turns the slots off until noteRestart(); no request is sent meanwhile', async () => {
  const logs = [];
  const { s, calls } = make({ respond: (url) => (url === SAVE ? { ok: false, status: 404 } : OK), log: (m) => logs.push(m) });
  await run(s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent']]);
  assert.strictEqual(calls.length, 2); // restore of c1 + the refused save
  const before = calls.length;
  await run(s, [['b', 'c2', 'agent'], ['a', 'c2', 'agent'], ['b', 'c3', 'manager'], ['a', 'c3', 'manager']]);
  assert.strictEqual(calls.length, before, JSON.stringify(urls(calls)));
  assert.strictEqual(logs.length, 1, 'the refusal is logged once');
  noteRestart();
  await run(s, [['b', 'c4', 'agent'], ['a', 'c4', 'agent']]);
  assert.ok(calls.slice(before).some((c) => c.url === SAVE && c.body.filename === 'c4-agent.bin'), JSON.stringify(urls(calls)));
});

test('the limit of files removes the oldest save from the folder; without a folder the file stays', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-dir-'));
  const writeSave = (url, body) => {
    if (url === SAVE) fs.writeFileSync(path.join(dir, body.filename), 'x'.repeat(10));
    return OK;
  };
  const withDir = make({ settings: { strataSessionMaxFiles: 2, strataSessionDir: dir }, respond: writeSave });
  await run(withDir.s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent'], ['b', 'c2', 'agent'], ['a', 'c2', 'agent'], ['b', 'c3', 'agent'], ['a', 'c3', 'agent']]);
  assert.strictEqual(fs.existsSync(path.join(dir, 'c1-agent.bin')), false, 'the oldest file is deleted');
  assert.strictEqual(fs.existsSync(path.join(dir, 'c2-agent.bin')), true);
  assert.strictEqual(fs.existsSync(path.join(dir, 'c3-agent.bin')), true);

  const noDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-nodir-'));
  fs.writeFileSync(path.join(noDir, 'c1-agent.bin'), 'x');
  const without = make({ settings: { strataSessionMaxFiles: 2, strataSessionDir: '' } });
  await run(without.s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent'], ['b', 'c2', 'agent'], ['a', 'c2', 'agent'], ['b', 'c3', 'agent'], ['a', 'c3', 'agent']]);
  assert.strictEqual(fs.existsSync(path.join(noDir, 'c1-agent.bin')), true, 'no folder set: nothing is deleted');
});

test('a failing restore does not throw: the chat starts cold', async () => {
  const logs = [];
  const { s, calls } = make({ respond: (url) => (url === RESTORE ? { ok: false, status: 500 } : OK), log: (m) => logs.push(m) });
  await assert.doesNotReject(s.before('c1', 'agent', MODEL));
  assert.strictEqual(calls.length, 1);
  assert.ok(logs.length >= 1);
});

test('a network error in restore or save does not throw', async () => {
  const f = async () => { throw new Error('connection refused'); };
  const s = createSlots({ getSettings: () => ({ strataSessionSave: true, llamaServerUrl: `${BASE}/v1` }), fetch: f, log: () => {} });
  await assert.doesNotReject(s.before('c1', 'agent', MODEL));
  s.after('c1', 'agent', MODEL);
  await assert.doesNotReject(s.idle());
});

test('strataSessionSave off, a model that is not llama:, or a role that is not agent/manager: no request', async () => {
  const off = make({ settings: { strataSessionSave: false } });
  await run(off.s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent']]);
  assert.strictEqual(off.calls.length, 0);

  const plain = make();
  await plain.s.before('c1', 'agent', 'qwen-plain');
  plain.s.after('c1', 'agent', 'qwen-plain');
  await plain.s.idle();
  assert.strictEqual(plain.calls.length, 0);

  // a reviewer (role null) takes the slot as somebody else's: it saves nothing and restores nothing
  const other = make();
  await run(other.s, [['b', 'c1', null], ['a', 'c1', null]]);
  assert.strictEqual(other.calls.length, 0, JSON.stringify(urls(other.calls)));
});

test('tokens: a chat under strataSessionMinTokens is not saved; from the minimum it is saved once', async () => {
  const small = make();
  await run(small.s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent', 5000]]);
  assert.strictEqual(small.calls.filter((c) => c.url === SAVE).length, 0, JSON.stringify(urls(small.calls)));

  const big = make();
  await run(big.s, [['b', 'c1', 'agent'], ['a', 'c1', 'agent', 20000]]);
  assert.strictEqual(big.calls.filter((c) => c.url === SAVE).length, 1, JSON.stringify(urls(big.calls)));
});

test('after saves nothing at once; the idle timer saves the owner', async () => {
  const { s, calls, timers } = make();
  await s.before('c1', 'agent', MODEL);
  s.after('c1', 'agent', MODEL, { tokens: 20000 });
  assert.strictEqual(calls.filter((c) => c.url === SAVE).length, 0, 'no save right after the answer');
  assert.strictEqual(timers.live(), 1);
  assert.strictEqual(timers.timers[timers.timers.length - 1].ms, 120000, 'idle time from the default setting');
  assert.strictEqual(timers.fire(), true);
  await s.idle();
  assert.deepStrictEqual(calls.filter((c) => c.url === SAVE).map((c) => c.body.filename), ['c1-agent.bin']);
});

test('another chat takes the slot: the leaving chat is saved before the restore of the new one', async () => {
  const { s, calls } = make();
  await s.before('c1', 'agent', MODEL);
  s.after('c1', 'agent', MODEL, { tokens: 20000 });
  await s.before('c2', 'agent', MODEL);
  await s.idle();
  assert.deepStrictEqual(calls.map((c) => [c.url, c.body.filename]), [
    [RESTORE, 'c1-agent.bin'],
    [SAVE, 'c1-agent.bin'],
    [RESTORE, 'c2-agent.bin'],
  ]);
});

test('growth: a second save needs strataSessionMinGrowTokens more than the last save', async () => {
  const { s, calls } = make();
  await s.before('c1', 'agent', MODEL);
  s.after('c1', 'agent', MODEL, { tokens: 20000 });
  await s.flush();
  const saves = () => calls.filter((c) => c.url === SAVE).length;
  assert.strictEqual(saves(), 1);
  s.after('c1', 'agent', MODEL, { tokens: 25000 }); // grew by 5000 < 8000
  await s.flush();
  assert.strictEqual(saves(), 1, 'growth below the minimum: no save');
  s.after('c1', 'agent', MODEL, { tokens: 29000 }); // 9000 since the last save
  await s.flush();
  assert.strictEqual(saves(), 2, 'growth of 9000: saved');
});

test('noSave and a chat without id: nothing is saved', async () => {
  const { s, calls } = make();
  await s.before('c1', 'agent', MODEL);
  s.after('c1', 'agent', MODEL, { tokens: 20000, noSave: true });
  await s.flush();
  assert.strictEqual(calls.filter((c) => c.url === SAVE).length, 0);

  const none = make();
  await none.s.before('', 'agent', MODEL);
  none.s.after('', 'agent', MODEL, { tokens: 20000 });
  await none.s.flush();
  assert.strictEqual(none.calls.length, 0, JSON.stringify(urls(none.calls)));
});

test('day limit: saves stop at the limit with one log line; the next day allows them again; the save line has MB', async () => {
  const { s, calls, logs, clock } = make({ settings: { strataSessionMaxGBPerDay: 0.00003 } });
  await s.before('c1', 'agent', MODEL);
  s.after('c1', 'agent', MODEL, { tokens: 20000 });
  await s.before('c2', 'agent', MODEL); // saves c1: 280 MB is over the limit
  s.after('c2', 'agent', MODEL, { tokens: 20000 });
  await s.before('c3', 'agent', MODEL); // blocked: no save of c2
  s.after('c3', 'agent', MODEL, { tokens: 20000 });
  await s.flush();
  const saves = () => calls.filter((c) => c.url === SAVE).map((c) => c.body.filename);
  assert.deepStrictEqual(saves(), ['c1-agent.bin'], JSON.stringify(urls(calls)));
  assert.strictEqual(logs.filter((m) => m.includes('day limit reached')).length, 1, JSON.stringify(logs));
  assert.strictEqual(logs.filter((m) => m === 'strata sessions: day limit reached, save off until tomorrow').length, 1);
  assert.ok(logs.some((m) => /^strata save c1-agent\.bin: [\d.]+ MB, today [\d.]+ GB$/.test(m)), JSON.stringify(logs));

  // restore still works while blocked
  await s.before('c1', 'agent', MODEL);
  assert.ok(calls.some((c) => c.url === RESTORE && c.body.filename === 'c1-agent.bin'));

  clock.now = Date.parse('2026-12-15T09:00:00Z'); // the next day
  s.after('c3', 'agent', MODEL, { tokens: 20000 });
  await s.flush();
  assert.deepStrictEqual(saves().slice(1), ['c3-agent.bin'], JSON.stringify(saves()));
});

test('scan: the oldest file is removed when the folder has more than strataSessionMaxFiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-scan-'));
  const times = { 'c1-agent.bin': 1000, 'c2-agent.bin': 2000, 'c3-agent.bin': 3000 };
  for (const [n, sec] of Object.entries(times)) {
    fs.writeFileSync(path.join(dir, n), 'x');
    fs.utimesSync(path.join(dir, n), sec, sec);
  }
  const { s } = make({ settings: { strataSessionMaxFiles: 2, strataSessionDir: dir } });
  s.scan();
  assert.strictEqual(fs.existsSync(path.join(dir, 'c1-agent.bin')), false, 'the oldest is deleted at scan');
  assert.strictEqual(fs.existsSync(path.join(dir, 'c2-agent.bin')), true);
  assert.strictEqual(fs.existsSync(path.join(dir, 'c3-agent.bin')), true);
});

test('scan with a folder: a chat without its file is not restored, a chat with the file is', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-known-'));
  fs.writeFileSync(path.join(dir, 'c1-agent.bin'), 'x');
  const { s, calls } = make({ settings: { strataSessionDir: dir } });
  await s.before('c2', 'agent', MODEL);
  assert.strictEqual(calls.filter((c) => c.url === RESTORE).length, 0, 'no file for c2: no restore');
  await s.before('c1', 'agent', MODEL);
  const restores = calls.filter((c) => c.url === RESTORE).map((c) => c.body.filename);
  assert.deepStrictEqual(restores, ['c1-agent.bin']);
});
