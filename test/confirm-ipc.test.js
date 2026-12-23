// The IPC side of the questions: the window gets {id, kind, message, detail}, answers with allow / deny / allow-all,
// and a question that is cut off (cancel or timeout) is reported to the window as expired.
const test = require('node:test');
const assert = require('node:assert');
const { createConfirm } = require('../src/main/confirm');

function wire() {
  const sent = [];
  const runAll = [];
  const timers = [];
  const c = createConfirm({
    send: (ch, payload) => sent.push({ ch, payload }),
    setRunAll: (on) => runAll.push(on),
    setTimeoutFn: (fn) => { const t = { fn, dead: false }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { if (t) t.dead = true; },
  });
  return { c, sent, runAll, timers };
}

test('the window gets the question in the agreed shape', () => {
  const { c, sent } = wire();
  c.ask('edit', 'The agent wants to change a file. Allow?', 'a.js\n@@ line 1 @@\n- x\n+ y');
  assert.deepStrictEqual(sent[0], { ch: 'confirm:ask', payload: { id: 1, kind: 'edit', message: 'The agent wants to change a file. Allow?', detail: 'a.js\n@@ line 1 @@\n- x\n+ y' } });
});

test('answers: allow resolves true, deny and any other choice resolve false', async () => {
  const { c } = wire();
  const a = c.ask('edit', 'm', 'd');
  assert.strictEqual(c.answer(1, 'allow'), true);
  assert.strictEqual(await a, true);
  const b = c.ask('edit', 'm', 'd');
  c.answer(2, 'deny');
  assert.strictEqual(await b, false);
  const d = c.ask('edit', 'm', 'd');
  c.answer(3, 'bogus');
  assert.strictEqual(await d, false);
});

test('allow-all on a run turns on run-all (the rest of the run is not asked, the workspace checks that flag)', async () => {
  const { c, runAll } = wire();
  const p = c.ask('run', 'The agent wants to run a command. Allow?', 'npm test');
  c.answer(1, 'allow-all');
  assert.strictEqual(await p, true);
  assert.deepStrictEqual(runAll, [true]);
});

test('timeout: the card is marked expired and the question resolves false', async () => {
  const { c, sent, timers } = wire();
  const p = c.ask('edit', 'm', 'd');
  timers[0].fn();
  assert.strictEqual(await p, false);
  assert.deepStrictEqual(sent[1], { ch: 'confirm:expired', payload: { id: 1 } });
});

test('cancelAll denies waiting questions and tells the window each one expired', async () => {
  const { c, sent } = wire();
  const a = c.ask('run', 'one', 'x');
  const b = c.ask('edit', 'two', 'y');
  c.cancelAll();
  assert.strictEqual(await a, false);
  assert.strictEqual(await b, false);
  assert.deepStrictEqual(sent.slice(2).map((s) => s.payload.id), [1, 2]);
  assert.ok(sent.slice(2).every((s) => s.ch === 'confirm:expired'));
});
