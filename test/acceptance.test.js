const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSandbox } = require('../src/main/sandbox');
const { createOrigStore } = require('../src/main/origstore');
const { createAcceptance } = require('../src/main/acceptance');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));

const SUM_OK = 'module.exports = (a, b) => a + b;\n';
const SUM_BAD = 'module.exports = (a, b) => a - b;\n';

/** Project folder with src/sum.js (a+b), a sandbox over it and the origstore copy (.hub-orig). */
function setup({ withOrig = true } = {}) {
  const dir = fs.realpathSync(tmp());
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'sum.js'), SUM_OK);
  const data = tmp();
  const sandbox = createSandbox({ root: () => dir, dataDir: data });
  const store = createOrigStore({ root: () => dir });
  let origDir = null;
  if (withOrig) {
    const r = store.begin();
    assert.strictEqual(r.mode, 'full');
    origDir = store.dir();
  }
  const writes = [];
  const writeFile = (rel, text) => {
    writes.push(rel);
    const to = path.join(dir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text);
  };
  const acc = createAcceptance({ sandbox, origDir, root: dir, writeFile, timeoutSec: 10 });
  return { dir, sandbox, store, origDir, acc, writes };
}

const PASS_TEST = "const s = require('./src/sum.js');\nconst assert = require('node:assert');\nassert.strictEqual(s(2, 3), 5);\n";
const FAIL_ON_ORIG = "const s = require('./src/sum.js');\nconst assert = require('node:assert');\nassert.strictEqual(s(2, 3), 6);\n";

test('a test with a syntax error is dropped (dropped.syntax)', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [{ quote: 'q1', kind: 'behaviour', test: 'const x = ;', limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.dropped.syntax, 1);
  assert.deepStrictEqual(res.active, []);
  store.end();
});

test('a preserve test that fails on the original is dropped (dropped.oracle)', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [{ quote: 'keep sum', kind: 'preserve', test: FAIL_ON_ORIG, limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.dropped.oracle, 1);
  assert.deepStrictEqual(res.active, []);
  store.end();
});

test('a behaviour test that fails on the original stays with origPass=false', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [{ quote: 'new rule', kind: 'behaviour', test: FAIL_ON_ORIG, limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.dropped.oracle, 0);
  assert.strictEqual(res.active.length, 1);
  assert.strictEqual(res.active[0].id, 'R1');
  assert.strictEqual(res.active[0].origPass, false);
  store.end();
});

test('runAll changes after the project file is edited', async () => {
  const { acc, store, dir } = setup();
  await acc.install({
    requirements: [{ quote: 'sum adds', kind: 'behaviour', test: PASS_TEST, limit: null }],
    preserve: false,
  });
  const before = await acc.runAll();
  assert.strictEqual(before.total, 1);
  assert.strictEqual(before.pass, 1);
  assert.deepStrictEqual(before.failed, []);

  fs.writeFileSync(path.join(dir, 'src', 'sum.js'), SUM_BAD);
  const after = await acc.runAll();
  assert.strictEqual(after.total, 1);
  assert.strictEqual(after.pass, 0);
  assert.strictEqual(after.failed.length, 1);
  assert.strictEqual(after.failed[0].id, 'R1');
  assert.strictEqual(after.failed[0].quote, 'sum adds');
  assert.ok(after.failed[0].output.length <= 400);
  store.end();
});

test('retire removes the test from runAll', async () => {
  const { acc, store, dir } = setup();
  await acc.install({
    requirements: [{ quote: 'sum adds', kind: 'behaviour', test: PASS_TEST, limit: null }],
    preserve: false,
  });
  acc.retire('R1', 'not needed');
  fs.writeFileSync(path.join(dir, 'src', 'sum.js'), SUM_BAD);
  const res = await acc.runAll();
  assert.strictEqual(res.total, 0);
  assert.strictEqual(res.pass, 0);
  assert.deepStrictEqual(res.failed, []);
  assert.deepStrictEqual(res.retired, ['R1']);
  const row = acc.list().find((x) => x.id === 'R1');
  assert.strictEqual(row.status, 'retired');
  store.end();
});

test('accepted tests are written to .hub-accept/<id>.cjs with the header', async () => {
  const { acc, store, dir, writes } = setup();
  await acc.install({
    requirements: [{ quote: 'sum adds', kind: 'behaviour', test: PASS_TEST, limit: null }],
    preserve: false,
  });
  assert.deepStrictEqual(writes, ['.hub-accept/R1.cjs']);
  const text = fs.readFileSync(path.join(dir, '.hub-accept', 'R1.cjs'), 'utf8');
  assert.ok(text.startsWith('// requirement R1: "sum adds" (run by ws_check from the project folder; do not edit)\n'), text);
  assert.ok(text.includes("require('./src/sum.js')"));
  store.end();
});

test('an infinite loop is dropped as a timeout (dropped.timeout)', async () => {
  const { sandbox, store, origDir, dir } = setup();
  const acc = createAcceptance({ sandbox, origDir, root: dir, writeFile: () => {}, timeoutSec: 1 });
  const res = await acc.install({
    requirements: [{ quote: 'loops', kind: 'behaviour', test: 'while (true) {}\n', limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.dropped.timeout, 1);
  assert.deepStrictEqual(res.active, []);
  store.end();
});

test('origDir=null gives origPass=null and no oracle run', async () => {
  const { acc, store } = setup({ withOrig: false });
  const res = await acc.install({
    requirements: [{ quote: 'keep sum', kind: 'preserve', test: FAIL_ON_ORIG, limit: null }],
    preserve: true,
  });
  assert.strictEqual(res.dropped.oracle, 0);
  assert.strictEqual(res.active.length, 1);
  assert.strictEqual(res.active[0].origPass, null);
  store.end();
});

test('limits and other requirements go to their own lists, not to runAll', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [
      { quote: 'max 200 lines', kind: 'limit', test: '', limit: { path: 'src/sum.js', metric: 'lines', max: 200 } },
      { quote: 'design note', kind: 'other', test: '', limit: null },
    ],
    preserve: false,
  });
  assert.deepStrictEqual(res.limits, [{ id: 'R1', quote: 'max 200 lines', path: 'src/sum.js', metric: 'lines', max: 200 }]);
  assert.deepStrictEqual(res.other, [{ id: 'R2', quote: 'design note', reason: null }]);
  assert.deepStrictEqual(res.active, []);
  const rows = acc.list();
  assert.deepStrictEqual(rows.map((x) => x.kind), ['limit', 'other']);
  assert.ok(rows.every((x) => x.status === 'active'));
  const run = await acc.runAll();
  assert.strictEqual(run.total, 0);
  store.end();
});

test('strike counts up and script returns the test text', async () => {
  const { acc, store } = setup();
  await acc.install({
    requirements: [{ quote: 'sum adds', kind: 'behaviour', test: PASS_TEST, limit: null }],
    preserve: false,
  });
  assert.strictEqual(acc.strike('R1'), 1);
  assert.strictEqual(acc.strike('R1'), 2);
  assert.ok(acc.script('R1').includes("require('./src/sum.js')"));
  store.end();
});

test('a syntax-broken requirement stays as an other entry with reason syntax (not lost)', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [{ quote: 'q1 rule text', kind: 'behaviour', test: 'const x = ;', limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.dropped.syntax, 1);
  assert.deepStrictEqual(res.other, [{ id: 'R1', quote: 'q1 rule text', reason: 'syntax' }]);
  assert.deepStrictEqual(res.droppedItems.map((d) => [d.id, d.why, d.kind, d.quote]), [['R1', 'syntax', 'behaviour', 'q1 rule text']]);
  const l = acc.list()[0];
  assert.strictEqual(l.kind, 'other');
  assert.strictEqual(l.reason, 'syntax');
  assert.strictEqual(l.origNote, '');
  store.end();
});

test('a preserve test failing on the original stays as other with reason oracle and origNote', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [{ quote: 'keep sum result', kind: 'preserve', test: FAIL_ON_ORIG, limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.dropped.oracle, 1);
  assert.strictEqual(res.other[0].reason, 'oracle');
  const l = acc.list()[0];
  assert.strictEqual(l.reason, 'oracle');
  assert.strictEqual(typeof l.origNote, 'string');
  assert.ok(l.origNote.length > 0 && l.origNote.length <= 200);
  assert.strictEqual(res.droppedItems[0].origNote, l.origNote);
  assert.strictEqual(res.droppedItems[0].why, 'oracle');
  store.end();
});

test('an active test gets origNote from the run on the original, and tests lists its code', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [{ quote: 'sum adds', kind: 'behaviour', test: PASS_TEST, limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.active.length, 1);
  assert.ok(res.active[0].origNote.length <= 200);
  assert.strictEqual(acc.list()[0].origNote, res.active[0].origNote);
  assert.deepStrictEqual(res.tests, [{ id: 'R1', code: acc.script('R1') }]);
  assert.deepStrictEqual(res.droppedItems, []);
  store.end();
});

test('without origDir origNote is empty', async () => {
  const { acc, store } = setup({ withOrig: false });
  const res = await acc.install({
    requirements: [{ quote: 'sum adds', kind: 'behaviour', test: PASS_TEST, limit: null }],
    preserve: false,
  });
  assert.strictEqual(res.active[0].origNote, '');
  assert.strictEqual(acc.list()[0].origNote, '');
  store.end();
});

test('other requirements keep the reason from the filter (or null)', async () => {
  const { acc, store } = setup();
  const res = await acc.install({
    requirements: [
      { quote: 'Keep the output format as JSON', kind: 'other', test: '', limit: null, reason: 'empty' },
      { quote: 'some other rule', kind: 'other', test: '', limit: null },
    ],
    preserve: false,
  });
  assert.deepStrictEqual(res.other, [
    { id: 'R1', quote: 'Keep the output format as JSON', reason: 'empty' },
    { id: 'R2', quote: 'some other rule', reason: null },
  ]);
  store.end();
});

test('the header of .hub-accept file keeps a multi-line quote on one line; the rest is the test code only', async () => {
  const { acc, store, dir } = setup();
  await acc.install({
    requirements: [{ quote: 'sum adds\nwhen both\n\tare numbers', kind: 'behaviour', test: PASS_TEST, limit: null }],
    preserve: false,
  });
  const text = fs.readFileSync(path.join(dir, '.hub-accept', 'R1.cjs'), 'utf8');
  const lines = text.split('\n');
  assert.match(lines[0], /^\/\/ requirement R1: "sum adds when both are numbers" \(run by/);
  assert.strictEqual(text.slice(lines[0].length + 1), acc.script('R1'));
  store.end();
});

/** Fake sandbox: every runCode takes [ms] and reports ok; the timeoutSec values it was given are kept. */
function slowSandbox(ms, ok = true) {
  const calls = [];
  return {
    calls,
    runCode: async ({ timeoutSec }) => {
      calls.push(timeoutSec);
      await new Promise((r) => setTimeout(r, ms));
      return { ok, output: ok ? '' : 'boom', timedOut: false };
    },
  };
}

const BEHAVIOUR_REQS = [1, 2, 3, 4, 5].map((n) => ({ quote: `requirement number ${n} must hold`, kind: 'behaviour', test: 'assert.ok(true);', limit: null }));

test('runAll: one time limit for the whole pass; tests that find no time left are failed with timeout', async () => {
  const sb = slowSandbox(20);
  const acc = createAcceptance({ sandbox: sb, origDir: null, root: '/unused', writeFile: async () => {}, timeoutSec: 10, runAllMs: 50 });
  await acc.install({ requirements: BEHAVIOUR_REQS });
  const r = await acc.runAll();
  assert.strictEqual(r.total, 5);
  const notRun = r.failed.filter((f) => f.output.startsWith('timeout: not run, the time limit of the checks was reached'));
  assert.ok(notRun.length >= 1, 'at least one test is not run');
  assert.strictEqual(r.pass + r.failed.length, 5);
  assert.ok(sb.calls.length < 5, 'not every test was started');
  for (const f of notRun) {
    const e = acc.list().find((x) => x.id === f.id);
    assert.strictEqual(e.lastOk, false);
  }
  assert.ok(sb.calls.every((s) => Number.isInteger(s) && s >= 1 && s <= 10));
});

test('runAll: each test gets min(timeoutSec, ceil(remaining/1000)) seconds, at least 1', async () => {
  const sb = slowSandbox(1);
  const acc = createAcceptance({ sandbox: sb, origDir: null, root: '/unused', writeFile: async () => {}, timeoutSec: 10, runAllMs: 5000 });
  await acc.install({ requirements: BEHAVIOUR_REQS.slice(0, 1) });
  await acc.runAll();
  assert.deepStrictEqual(sb.calls, [5]);

  const sb2 = slowSandbox(1);
  const acc2 = createAcceptance({ sandbox: sb2, origDir: null, root: '/unused', writeFile: async () => {}, timeoutSec: 3, runAllMs: 60000 });
  await acc2.install({ requirements: BEHAVIOUR_REQS.slice(0, 1) });
  await acc2.runAll();
  assert.deepStrictEqual(sb2.calls, [3]);
});

test('runAll: a failing test keeps its output; the whole pass answers the same shape', async () => {
  const sb = slowSandbox(0, false);
  const acc = createAcceptance({ sandbox: sb, origDir: null, root: '/unused', writeFile: async () => {}, timeoutSec: 10, runAllMs: 60000 });
  await acc.install({ requirements: BEHAVIOUR_REQS.slice(0, 2) });
  const r = await acc.runAll();
  assert.deepStrictEqual(Object.keys(r).sort(), ['failed', 'pass', 'retired', 'total']);
  assert.deepStrictEqual(r.failed.map((f) => f.output), ['boom', 'boom']);
});
