const test = require('node:test');
const assert = require('node:assert');
const { createConfirm } = require('../src/main/confirm');

// A fake clock: setTimeoutFn stores the callback, fire() runs all that are waiting.
function fakeTimers() {
  const list = [];
  return {
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, dead: false }; list.push(t); return t; },
    clearTimeout: (t) => { if (t) t.dead = true; },
    fire() { for (const t of list.splice(0)) if (!t.dead) t.fn(); },
    count: () => list.filter((t) => !t.dead).length,
  };
}

function setup(extra = {}) {
  const sent = [];
  const runCalls = [];
  const timers = fakeTimers();
  const c = createConfirm({
    send: (ch, payload) => sent.push({ ch, payload }),
    setRunAll: (v) => runCalls.push(v),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeout,
    ...extra,
  });
  return { c, sent, runCalls, timers };
}

test('ask sends the question and resolves true on allow', async () => {
  const { c, sent } = setup();
  const p = c.ask('edit', 'Change a file?', 'file.js\n@@ line 1 @@');
  assert.deepStrictEqual(sent, [{ ch: 'confirm:ask', payload: { id: 1, kind: 'edit', message: 'Change a file?', detail: 'file.js\n@@ line 1 @@' } }]);
  assert.strictEqual(c.answer(1, 'allow'), true);
  assert.strictEqual(await p, true);
});

test('deny resolves false; ids grow; a second answer to the same id is refused', async () => {
  const { c, sent } = setup();
  const p1 = c.ask('run', 'Run?', 'npm x');
  const p2 = c.ask('run', 'Run again?', 'npm y');
  assert.deepStrictEqual(sent.map((s) => s.payload.id), [1, 2]);
  assert.strictEqual(c.answer(2, 'deny'), true);
  assert.strictEqual(await p2, false);
  assert.strictEqual(c.answer(2, 'allow'), false, 'already answered');
  assert.strictEqual(c.answer(1, 'allow'), true);
  assert.strictEqual(await p1, true);
});

test('an unknown id is refused', () => {
  const { c } = setup();
  assert.strictEqual(c.answer(99, 'allow'), false);
});

test('allow-all for run turns on setRunAll(true) and allows this question', async () => {
  const { c, runCalls } = setup();
  const p = c.ask('run', 'Run?', 'npm test');
  assert.strictEqual(c.answer(1, 'allow-all'), true);
  assert.strictEqual(await p, true);
  assert.deepStrictEqual(runCalls, [true]);
});

test('allow-all for edit lets the next edit pass without asking, until resetSession', async () => {
  const { c, sent } = setup();
  const p = c.ask('edit', 'Change?', 'a');
  c.answer(1, 'allow-all');
  assert.strictEqual(await p, true);
  assert.strictEqual(await c.ask('edit', 'Change again?', 'b'), true);
  assert.strictEqual(sent.length, 1, 'no second question was sent');
  c.resetSession();
  const p3 = c.ask('edit', 'Change third?', 'c');
  assert.strictEqual(sent.length, 2, 'after reset the question is asked again');
  c.answer(2, 'deny');
  assert.strictEqual(await p3, false);
});

test('allow-all for edit does not touch run confirmations', async () => {
  const { c, sent, runCalls } = setup();
  const p = c.ask('edit', 'Change?', 'a');
  c.answer(1, 'allow-all');
  await p;
  const pr = c.ask('run', 'Run?', 'npm test');
  assert.strictEqual(sent.length, 2, 'a run still asks');
  assert.deepStrictEqual(runCalls, []);
  c.answer(2, 'deny');
  assert.strictEqual(await pr, false);
});

test('no answer in time resolves false and tells the window it expired', async () => {
  const { c, sent, timers } = setup({ timeoutMs: 1000 });
  const p = c.ask('edit', 'Change?', 'a');
  assert.strictEqual(timers.count(), 1);
  timers.fire();
  assert.strictEqual(await p, false);
  assert.deepStrictEqual(sent[1], { ch: 'confirm:expired', payload: { id: 1 } });
  assert.strictEqual(c.answer(1, 'allow'), false, 'expired question cannot be answered');
});

test('the default timeout is five minutes', () => {
  const seen = [];
  const c = createConfirm({ send: () => {}, setTimeoutFn: (fn, ms) => { seen.push(ms); return 1; } });
  c.ask('run', 'x', 'y');
  assert.deepStrictEqual(seen, [300000]);
});

test('answered question clears its timer', async () => {
  const { c, timers } = setup();
  const p = c.ask('run', 'Run?', 'npm test');
  c.answer(1, 'allow');
  await p;
  assert.strictEqual(timers.count(), 0);
});

test('cancelAll denies every waiting question', async () => {
  const { c, timers } = setup();
  const a = c.ask('run', 'one', 'x');
  const b = c.ask('edit', 'two', 'y');
  c.cancelAll();
  assert.strictEqual(await a, false);
  assert.strictEqual(await b, false);
  assert.strictEqual(timers.count(), 0);
  assert.strictEqual(c.answer(1, 'allow'), false);
});

test('a session allow is not used by cancelAll; resetSession clears it only', async () => {
  const { c } = setup();
  const p = c.ask('edit', 'x', 'y');
  c.answer(1, 'allow-all');
  await p;
  c.cancelAll();
  assert.strictEqual(await c.ask('edit', 'z', 'w'), true, 'session allow survives cancelAll');
});

test('a send that throws counts as a no', async () => {
  const c = createConfirm({ send: () => { throw new Error('window gone'); }, setTimeoutFn: () => 1 });
  assert.strictEqual(await c.ask('run', 'x', 'y'), false);
});

// askOnce (voice command): one-time card, never skipped by a session allow, allow-all is a no, nothing is remembered.
test('askOnce sends a voice card even after an earlier run allow-all in the session', async () => {
  const { c, sent, runCalls } = setup();
  const first = c.ask('run', 'Run first?', 'npm test');
  c.answer(1, 'allow-all');
  assert.strictEqual(await first, true);
  assert.deepStrictEqual(runCalls, [true]);
  const p = c.askOnce('Голос: удалить?', 'rm -rf x');
  assert.strictEqual(sent.length, 2, 'the voice question is sent, not skipped');
  assert.strictEqual(sent[1].ch, 'confirm:ask');
  assert.strictEqual(sent[1].payload.kind, 'voice');
  assert.strictEqual(sent[1].payload.message, 'Голос: удалить?');
  assert.strictEqual(sent[1].payload.detail, 'rm -rf x');
  c.answer(2, 'deny');
  assert.strictEqual(await p, false);
});

test('askOnce: allow-all resolves false, setRunAll is not called, nothing is remembered', async () => {
  const { c, sent, runCalls } = setup();
  const p = c.askOnce('Голос: запустить?', 'npm test');
  assert.strictEqual(c.answer(1, 'allow-all'), true);
  assert.strictEqual(await p, false);
  assert.deepStrictEqual(runCalls, [], 'setRunAll was not called');
  const p2 = c.askOnce('Голос: ещё раз?', 'npm test');
  assert.strictEqual(sent.length, 2, 'the next voice command is asked again');
  c.answer(2, 'allow');
  assert.strictEqual(await p2, true);
});

test('askOnce: allow resolves true and does not touch setRunAll', async () => {
  const { c, runCalls } = setup();
  const p = c.askOnce('Голос: запустить?', 'npm test');
  assert.strictEqual(c.answer(1, 'allow'), true);
  assert.strictEqual(await p, true);
  assert.deepStrictEqual(runCalls, []);
});

test('askOnce: cancelAll resolves false and tells the window it expired', async () => {
  const { c, sent } = setup();
  const p = c.askOnce('Голос: запустить?', 'npm test');
  c.cancelAll();
  assert.strictEqual(await p, false);
  assert.deepStrictEqual(sent[sent.length - 1], { ch: 'confirm:expired', payload: { id: 1 } });
});

test('askOnce: timeout resolves false', async () => {
  const { c, timers } = setup();
  const p = c.askOnce('Голос: запустить?', 'npm test');
  timers.fire();
  assert.strictEqual(await p, false);
});
