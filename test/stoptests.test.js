const test = require('node:test');
const assert = require('node:assert');
const { createStopTests } = require('../src/main/stoptests');

// run() is green or red depending on whether the own test files are hidden.
function rig({ all = false, without = false, own = [], enabled = true, output = 'FAILED\nboom', throwHidden = false } = {}) {
  const log = [];
  let hidden = false;
  const stop = createStopTests({
    run: async () => {
      log.push(hidden ? 'run-hidden' : 'run');
      if (hidden && throwHidden) throw new Error('runner died');
      const ok = hidden ? without : all;
      return { ok, result: ok ? 'passed\nfine' : output };
    },
    hideFiles: (paths) => {
      log.push(`hide ${paths.join(',')}`);
      hidden = true;
      return async () => { log.push('restore'); hidden = false; return []; };
    },
    ownTests: () => own,
    enabled: () => enabled,
  });
  return { stop, log };
}

test('not enabled: nothing runs and there is no note', async () => {
  const { stop, log } = rig({ enabled: false });
  assert.deepStrictEqual(await stop.atStop({ canReturn: true }), { ran: false, back: null });
  assert.deepStrictEqual(log, []);
  assert.strictEqual(stop.note(), '');
});

test('green: nothing goes back and there is no note', async () => {
  const { stop, log } = rig({ all: true, own: ['test/new.test.js'] });
  const r = await stop.atStop({ canReturn: true });
  assert.deepStrictEqual([r.ran, r.ok, r.onlyOwn, r.back], [true, true, false, null]);
  assert.deepStrictEqual(log, ['run']);
  assert.strictEqual(stop.note(), '');
});

test('red in the project tests: sent back once, then only the note', async () => {
  const { stop } = rig({ output: `HEAD${'x'.repeat(2000)}TAIL` });
  const r = await stop.atStop({ canReturn: true });
  assert.deepStrictEqual([r.ran, r.ok, r.onlyOwn], [true, false, false]);
  assert.match(r.back, /tests are red/i);
  assert.match(r.back, /TAIL/);
  assert.doesNotMatch(r.back, /HEAD/);
  assert.match(r.back, /existed before/);
  const again = await stop.atStop({ canReturn: true });
  assert.strictEqual(again.back, null);
  const note = stop.note();
  assert.match(note, /RED/);
  assert.match(note, /project tests fail/);
  assert.ok(note.includes('TAIL') && note.length < 800);
});

test('only the own tests are red: said directly, files restored', async () => {
  const { stop, log } = rig({ without: true, own: ['test/new.test.js'] });
  const r = await stop.atStop({ canReturn: true });
  assert.strictEqual(r.onlyOwn, true);
  assert.match(r.back, /YOU created \(test\/new\.test\.js\)/);
  assert.match(r.back, /other tests of the project pass/);
  assert.match(r.back, /task statement/);
  assert.match(r.back, /do not delete or weaken an assertion/);
  assert.deepStrictEqual(log, ['run', 'hide test/new.test.js', 'run-hidden', 'restore']);
  assert.match(stop.note(), /only your own new test\(s\) test\/new\.test\.js fail/);
});

test('cannot return: no message, and the one return is kept for later', async () => {
  const { stop } = rig();
  assert.strictEqual((await stop.atStop({ canReturn: false })).back, null);
  assert.ok((await stop.atStop({ canReturn: true })).back);
});

test('the files are restored when the run throws', async () => {
  const { stop, log } = rig({ own: ['t.test.js'], throwHidden: true });
  await assert.rejects(stop.atStop({ canReturn: true }), /runner died/);
  assert.strictEqual(log.at(-1), 'restore');
});

test('a later green run clears the note', async () => {
  let ok = false;
  const stop = createStopTests({ run: async () => ({ ok, result: 'out' }), hideFiles: () => async () => [], ownTests: () => [], enabled: () => true });
  await stop.atStop({ canReturn: false });
  assert.ok(stop.note());
  ok = true;
  await stop.atStop({ canReturn: false });
  assert.strictEqual(stop.note(), '');
});

test('the text for red project tests: an old test may be changed only when the task statement asks for it', async () => {
  const { stop } = rig();
  const { back } = await stop.atStop({ canReturn: true });
  assert.match(back, /existed before the task only if the task statement requires it/);
  assert.match(back, /it says the test is wrong, or asks for behaviour the test contradicts/);
  assert.match(back, /do not delete or weaken an assertion just to get green/i);
  assert.doesNotMatch(back, /Do not change tests that existed before the task to make them pass/);
});

test('files that restore could not give back reach the result and the note, also after a green run', async () => {
  let ok = false;
  let hidden = false;
  const stop = createStopTests({
    run: async () => ({ ok: ok || hidden, result: 'out' }),
    hideFiles: () => { hidden = true; return async () => { hidden = false; return ['test/new.test.js']; }; },
    ownTests: () => ['test/new.test.js'],
    enabled: () => true,
  });
  const r = await stop.atStop({ canReturn: false });
  assert.deepStrictEqual(r.left, ['test/new.test.js']);
  assert.match(stop.note(), /RED/);
  assert.match(stop.note(), /could not be given back[^\n]*test\/new\.test\.js/);
  ok = true;
  assert.deepStrictEqual((await stop.atStop({ canReturn: false })).left, []);
  assert.doesNotMatch(stop.note(), /RED/);
  assert.match(stop.note(), /test\/new\.test\.js/);
});

test('a run stopped at the time limit is not red: nothing goes back, nothing is hidden, the note says it did not finish', async () => {
  let late = true;
  const log = [];
  const stop = createStopTests({
    run: async () => (late ? { ok: false, timedOut: true, result: 'stopped' } : { ok: false, result: 'FAILED' }),
    hideFiles: () => { log.push('hide'); return async () => []; },
    ownTests: () => ['t.test.js'],
    enabled: () => true,
  });
  const r = await stop.atStop({ canReturn: true });
  assert.deepStrictEqual([r.ran, r.ok, r.timedOut, r.back], [true, false, true, null]);
  assert.deepStrictEqual(log, []);
  assert.match(stop.note(), /did not finish in time/);
  assert.doesNotMatch(stop.note(), /RED|fail/);
  late = false;
  assert.ok((await stop.atStop({ canReturn: true })).back, 'the one return is kept');
});
