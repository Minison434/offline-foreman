const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-'));

function setup(deps = {}) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha 1\nalpha 2\nalpha 3\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'bravo 1\nbravo 2\n');
  fs.writeFileSync(path.join(dir, 'big.txt'), Array.from({ length: 3000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n'));
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=abc\n');
  const runs = tmp();
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true };
  const ws = createWorkspace({ getSettings: () => settings, deps: { runsDir: runs, ...deps }, checkpointDir: path.join(tmp(), 'cp') });
  return { ws, dir, runs };
}

test('ws_read reads: two files and a failed item, each under its own header', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_read', { reads: [{ path: 'a.txt', start: 2, end: 2 }, { path: 'missing.txt' }, { path: 'b.txt' }] });
  assert.strictEqual(r.ok, true);
  assert.match(r.result, /=== a\.txt ===\n {4}2  alpha 2/);
  assert.match(r.result, /=== missing\.txt ===\nno such file or folder: missing\.txt/);
  assert.match(r.result, /=== b\.txt ===\n {4}1  bravo 1/);
  assert.ok(r.result.indexOf('=== a.txt ===') < r.result.indexOf('=== missing.txt ===') && r.result.indexOf('=== missing.txt ===') < r.result.indexOf('=== b.txt ==='));
});

test('ws_read reads: a secret file in the list fails alone; the others are read', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_read', { reads: [{ path: '.env' }, { path: 'b.txt' }] });
  assert.match(r.result, /=== \.env ===\nthis file looks like it holds secrets/);
  assert.match(r.result, /bravo 2/);
});

test('ws_read reads: the total limit of 12000 characters skips the rest and names where to go on', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_read', { reads: [{ path: 'big.txt', start: 1 }, { path: 'big.txt', start: 500 }, { path: 'a.txt' }] });
  assert.ok(r.result.length <= 12000, `answer is ${r.result.length} characters`);
  assert.match(r.result, /=== big\.txt ===/);
  assert.match(r.result, /\(skipped: total limit reached, ask again for: big\.txt start=500\)/);
  assert.match(r.result, /\(skipped: total limit reached, ask again for: a\.txt start=1\)/);
});

test('ws_read: more than 8 items is refused; path or reads is required', async () => {
  const { ws } = setup();
  const nine = Array.from({ length: 9 }, () => ({ path: 'a.txt' }));
  assert.strictEqual((await ws.run('ws_read', { reads: nine })).ok, false);
  assert.strictEqual((await ws.run('ws_read', {})).result, 'path or reads is required');
});

test('ws_read without reads works as before', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_read', { path: 'a.txt', start: '1', end: '1' });
  assert.match(r.result, /alpha 1/);
});

test('ws_read_result reads a window of a saved file and says where to go on', async () => {
  const { ws, runs } = setup();
  fs.mkdirSync(path.join(runs, 'run1'));
  fs.writeFileSync(path.join(runs, 'run1', '1-ws_read.txt'), 'abcdefghij');
  const first = await ws.run('ws_read_result', { path: 'run1/1-ws_read.txt', start: '0', length: '4' });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.result, 'abcd\n(characters 0-4 of 10; next part start=4)');
  const last = await ws.run('ws_read_result', { path: 'run1/1-ws_read.txt', start: '8', length: '6' });
  assert.strictEqual(last.result, 'ij\n(characters 8-10 of 10; end)');
  // an absolute path inside the runs folder is what the hint gives, so it is allowed
  const abs = await ws.run('ws_read_result', { path: path.join(runs, 'run1', '1-ws_read.txt'), start: 0, length: 3 });
  assert.match(abs.result, /^abc\n/);
});

test('ws_read_result refuses paths outside the runs folder: "..", absolute and links out', async (t) => {
  const { ws, runs, dir } = setup();
  fs.mkdirSync(path.join(runs, 'run1'));
  fs.writeFileSync(path.join(runs, 'run1', 'ok.txt'), 'inside');
  assert.strictEqual((await ws.run('ws_read_result', { path: '../a.txt' })).ok, false);
  assert.strictEqual((await ws.run('ws_read_result', { path: path.join(dir, 'a.txt') })).ok, false);
  assert.strictEqual((await ws.run('ws_read_result', { path: 'run1/../../a.txt' })).ok, false);
  const link = path.join(runs, 'run1', 'outlink.txt');
  try {
    fs.symlinkSync(path.join(dir, 'a.txt'), link);
  } catch {
    t.skip('symlinks cannot be created here');
    return;
  }
  const r = await ws.run('ws_read_result', { path: 'run1/outlink.txt' });
  assert.strictEqual(r.ok, false);
  assert.doesNotMatch(r.result, /alpha/);
});

test('ws_read_result without a runs folder says there are no saved results', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
  assert.strictEqual((await ws.run('ws_read_result', { path: 'x.txt' })).result, 'no saved results');
});
