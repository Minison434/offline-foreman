// Best checked state: the snapshot of the best evaluation, the rollback of worse files, the regressed checks.
// The files live in memory: an object with the text per path, and stub functions in front of it.
const test = require('node:test');
const assert = require('node:assert');
const { createBestState, passedOf, totalOf, failingNames } = require('../src/main/beststate');

function memoryFiles(initial = {}, orig = {}) {
  const files = { ...initial };
  const origFiles = { ...orig };
  return {
    files,
    fns: {
      readFile: (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null),
      writeFile: (p, text) => { files[p] = text; },
      removeFile: (p) => { delete files[p]; },
      origRead: (p) => (Object.prototype.hasOwnProperty.call(origFiles, p) ? origFiles[p] : null),
      origHas: (p) => Object.prototype.hasOwnProperty.call(origFiles, p),
    },
  };
}

function ev({ score, visibleOk = true, failed = [], limits = [], behaviour = 0, at = 'T' } = {}) {
  return {
    score,
    at,
    visible: { ran: true, ok: visibleOk, ownBlamed: [] },
    accept: { total: 2, pass: 2 - failed.length, failed },
    limits,
    behaviour: { count: behaviour },
  };
}

test('an improved evaluation saves a snapshot of the touched files', () => {
  const m = memoryFiles({ 'a.js': 'v1', 'b.js': 'b1' });
  const st = createBestState(m.fns);
  const r = st.consider(ev({ score: [1, 0, 0] }), ['a.js', 'b.js']);
  assert.strictEqual(r.improved, true);
  assert.deepStrictEqual(r.regressed, []);
  m.files['a.js'] = 'v2';
  const b = st.best();
  assert.deepStrictEqual(b.score, [1, 0, 0]);
  assert.strictEqual(b.at, 'T');
  assert.strictEqual(b.passed, 3);
  assert.strictEqual(b.total, 3);
  // the snapshot keeps the text at the time of consider, not the later edit
  const back = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['a.js']);
  assert.strictEqual(back.restored, true);
  assert.strictEqual(m.files['a.js'], 'v1');
});

test('an equal score takes the later evaluation and its snapshot', () => {
  const m = memoryFiles({ 'a.js': 'v1' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [2, 0, 0], at: 'first' }), ['a.js']);
  m.files['a.js'] = 'v2';
  const r = st.consider(ev({ score: [2, 0, 0], at: 'second' }), ['a.js']);
  assert.strictEqual(r.improved, false);
  assert.strictEqual(st.best().at, 'second');
  m.files['a.js'] = 'v3';
  st.restoreIfBetter(ev({ score: [0, 0, 0] }), ['a.js']);
  assert.strictEqual(m.files['a.js'], 'v2');
});

test('rollback: a file edited later gets its original text, a file created later is removed', () => {
  const m = memoryFiles(
    { 'kept.js': 'k1', 'changed.js': 'c1', 'new.js': 'n' },
    { 'kept.js': 'k0', 'changed.js': 'c0' },
  );
  const st = createBestState(m.fns);
  // the best state: kept.js and changed.js are touched, new.js does not exist yet
  st.consider(ev({ score: [3, 0, 0] }), ['kept.js', 'changed.js']);
  m.files['changed.js'] = 'c2';
  m.files['kept.js'] = 'k2';
  m.files['new.js'] = 'n';
  // new.js is not in the snapshot and not in the originals: it must go
  const r = st.restoreIfBetter(ev({ score: [1, 0, 0], visibleOk: false }), ['kept.js', 'changed.js', 'new.js']);
  assert.strictEqual(r.restored, true);
  assert.strictEqual(m.files['kept.js'], 'k1');
  assert.strictEqual(m.files['changed.js'], 'c1');
  assert.strictEqual(m.files['new.js'], undefined);
  assert.deepStrictEqual(r.files.sort(), ['changed.js', 'kept.js', 'new.js']);
});

test('rollback: a file that is not in the snapshot but was in the originals gets the original text', () => {
  const m = memoryFiles({ 'late.js': 'L1' }, { 'late.js': 'L0' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [3, 0, 0] }), []);
  m.files['late.js'] = 'L2';
  const r = st.restoreIfBetter(ev({ score: [0, 0, 0] }), ['late.js']);
  assert.strictEqual(r.restored, true);
  assert.strictEqual(m.files['late.js'], 'L0');
});

test('regressed lists exactly the checks that passed in the best state and fail now', () => {
  const m = memoryFiles({ 'a.js': 'x' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [3, 0, 0], failed: [] }), ['a.js']);
  const worse = ev({
    score: [1, 0, 0],
    visibleOk: false,
    failed: [{ id: 'R2', quote: 'q' }],
    limits: [{ id: 'L1', path: 'a.js', ok: false }],
  });
  const r = st.consider(worse, ['a.js']);
  assert.strictEqual(r.improved, false);
  assert.deepStrictEqual(r.regressed.sort(), ['limit L1', 'project tests', 'requirement R2']);
});

test('regressed does not repeat a check that was already failing in the best state', () => {
  const m = memoryFiles({ 'a.js': 'x' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [1, 0, 0], failed: [{ id: 'R1', quote: 'q' }] }), ['a.js']);
  const r = st.consider(ev({ score: [0, 0, 0], failed: [{ id: 'R1', quote: 'q' }, { id: 'R2', quote: 'q' }] }), ['a.js']);
  assert.deepStrictEqual(r.regressed, ['requirement R2']);
});

test('the first consider has no regressed list', () => {
  const m = memoryFiles({});
  const st = createBestState(m.fns);
  const r = st.consider(ev({ score: [0, 0, 0], visibleOk: false }), []);
  assert.deepStrictEqual(r, { improved: true, regressed: [] });
});

test('equal score: nothing is restored, from and to stay null', () => {
  const m = memoryFiles({ 'a.js': 'v1' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [2, 0, 0] }), ['a.js']);
  m.files['a.js'] = 'v2';
  const cur = ev({ score: [2, 0, 0] });
  const r = st.restoreIfBetter(cur, ['a.js']);
  assert.deepStrictEqual(r, { restored: false, from: null, to: null, files: [] });
  assert.strictEqual(m.files['a.js'], 'v2');
});

test('no file differs from the snapshot: restored is false, from and to are filled', () => {
  const m = memoryFiles({ 'a.js': 'v1' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [3, 0, 0] }), ['a.js']);
  const r = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['a.js']);
  assert.strictEqual(r.restored, false);
  assert.deepStrictEqual(r.files, []);
  assert.strictEqual(r.from, '2 of 3');
  assert.strictEqual(r.to, '3 of 3');
});

test('no best state: restoreIfBetter does nothing', () => {
  const m = memoryFiles({ 'a.js': 'v1' });
  const st = createBestState(m.fns);
  assert.strictEqual(st.best(), null);
  assert.deepStrictEqual(st.restoreIfBetter(ev({ score: [0, 0, 0] }), ['a.js']), { restored: false, from: null, to: null, files: [] });
});

test('passedOf, totalOf and failingNames count the checks', () => {
  const e = ev({
    score: [0, 0, 0],
    visibleOk: false,
    failed: [{ id: 'R1', quote: 'q' }],
    limits: [{ id: 'L1', path: 'x', ok: true }, { id: 'L2', path: 'y', ok: false }],
    behaviour: 2,
  });
  assert.strictEqual(passedOf(e), 0 + 1 + 1);
  assert.strictEqual(totalOf(e), 1 + 2 + 2);
  assert.deepStrictEqual([...failingNames(e)].sort(), ['behaviour', 'limit L2', 'project tests', 'requirement R1']);
});

test('restore: a file that has an original but no readable original text is left alone', () => {
  const m = memoryFiles({ 'a.js': 'v1', 'b.js': 'b1' }, { 'a.js': 'orig-a' });
  // b.js is listed as having an original, but origRead gives null: it must not be written
  m.fns.origHas = (p) => p === 'a.js' || p === 'b.js';
  m.fns.origRead = (p) => (p === 'a.js' ? 'orig-a' : null);
  const st = createBestState(m.fns);
  st.consider(ev({ score: [3, 0, 0] }), []);
  const r = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['a.js', 'b.js']);
  assert.strictEqual(r.restored, true);
  assert.deepStrictEqual(r.files, ['a.js']);
  assert.strictEqual(m.files['a.js'], 'orig-a');
  assert.strictEqual(m.files['b.js'], 'b1', 'b.js untouched');
});

test('isExcluded: an excluded path is not in the snapshot and is not written or removed by the rollback', () => {
  const m = memoryFiles({ 'a.js': 'v1', 'scratch.tmp.test.js': 'tmp1' });
  const isExcluded = (p) => p.endsWith('.tmp.test.js');
  const st = createBestState({ ...m.fns, isExcluded });
  st.consider(ev({ score: [1, 0, 0] }), ['a.js', 'scratch.tmp.test.js']);
  m.files['a.js'] = 'v2';
  m.files['scratch.tmp.test.js'] = 'tmp2';
  const back = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['a.js', 'scratch.tmp.test.js']);
  assert.strictEqual(back.restored, true);
  assert.deepStrictEqual(back.files, ['a.js']);
  assert.strictEqual(m.files['a.js'], 'v1');
  // the excluded file is left as it is: not written back, not removed
  assert.strictEqual(m.files['scratch.tmp.test.js'], 'tmp2');
  // an excluded file that is only in the current state is not removed either
  delete m.files['scratch.tmp.test.js'];
  const again = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['scratch.tmp.test.js']);
  assert.strictEqual(again.restored, false);
  assert.strictEqual(m.files['scratch.tmp.test.js'], undefined);
});

test('gone: a file that was absent in the best state and that the agent deleted later is not written back from the original', () => {
  // the original has a.js; the best state has no a.js (it was touched then and did not exist)
  const m = memoryFiles({}, { 'a.js': 'orig-a' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [3, 0, 0] }), ['a.js']);
  // the agent deleted a.js through ws_delete: it is absent now
  const r = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['a.js']);
  assert.strictEqual(r.restored, false);
  assert.deepStrictEqual(r.files, []);
  assert.strictEqual(m.files['a.js'], undefined, 'a.js must stay deleted, the original is not written');
});

test('gone: a file that was absent in the best state and exists now is removed by the rollback', () => {
  const m = memoryFiles({}, { 'a.js': 'orig-a' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [3, 0, 0] }), ['a.js']);
  m.files['a.js'] = 'agent-made';
  const r = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['a.js']);
  assert.strictEqual(r.restored, true);
  assert.deepStrictEqual(r.files, ['a.js']);
  assert.strictEqual(m.files['a.js'], undefined);
});

test('gone: a file deleted after the best state and untouched in it still comes back from the original', () => {
  // best state: b.js was not touched at all (not in touchedPaths), so it is not in gone
  const m = memoryFiles({ 'b.js': 'b1' }, { 'b.js': 'b0' });
  const st = createBestState(m.fns);
  st.consider(ev({ score: [3, 0, 0] }), []);
  delete m.files['b.js'];
  const r = st.restoreIfBetter(ev({ score: [0, 0, 0], visibleOk: false }), ['b.js']);
  assert.strictEqual(r.restored, true);
  assert.deepStrictEqual(r.files, ['b.js']);
  assert.strictEqual(m.files['b.js'], 'b0');
});
