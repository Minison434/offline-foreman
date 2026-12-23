// The models list's main row and the machine card's memory sums: pure functions from modelview.js.
const test = require('node:test');
// arrays made inside the vm context have another realm's prototype; compare them as plain JSON
const plain = (v) => JSON.parse(JSON.stringify(v));
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/** Loads modelview.js in a window without a page. */
function loadModelView() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modelview.js'), 'utf8');
  const ctx = {};
  vm.createContext(ctx);
  return vm.runInContext(src + '\n;ModelView', ctx);
}

const strata = (over = {}) => ({
  id: 'llama:qwen4-strata',
  name: 'qwen4-strata',
  display: 'Qwen4 (Strata)',
  ctx: 131072,
  loaded: true,
  roles: ['agent', 'manager', 'coder'],
  vramGb: 15.2,
  canStart: false,
  canStop: true,
  ...over,
});

test('mainRow: no main model gives null', () => {
  const M = loadModelView();
  assert.strictEqual(M.mainRow(null), null);
});

test('mainRow: loaded is ready, not loaded is offline', () => {
  const M = loadModelView();
  const r = M.mainRow(strata());
  assert.strictEqual(r.state, 'ready');
  assert.strictEqual(r.display, 'Qwen4 (Strata)');
  assert.strictEqual(r.ctx, 131072);
  assert.deepStrictEqual(plain(r.roles), ['agent', 'manager', 'coder']);
  assert.strictEqual(r.canStart, false);
  assert.strictEqual(r.canStop, true);
  const off = M.mainRow(strata({ loaded: false, vramGb: null, ctx: null, canStart: true, canStop: false }));
  assert.strictEqual(off.state, 'offline');
  assert.strictEqual(off.ctx, null);
  assert.strictEqual(off.canStart, true);
  assert.strictEqual(off.canStop, false);
});

test('machineMem: Strata with 15.2 GB gives models 15.2', () => {
  const M = loadModelView();
  const m = M.machineMem({ loaded: [{ name: 'llama:qwen4-strata', display: 'Qwen4 (Strata)', sizeGb: 0, vramGb: 15.2, strata: true }] });
  assert.deepStrictEqual(plain(m.rows), [{ label: 'Qwen4 (Strata)', vramGb: 15.2 }]);
  assert.strictEqual(m.modelsGb, 15.2);
});

test('machineMem: unknown VRAM of any model gives modelsGb null, label falls back to name', () => {
  const M = loadModelView();
  const m = M.machineMem({ loaded: [
    { name: 'a:1', display: 'A', vramGb: 4 },
    { name: 'b:2', vramGb: null },
  ] });
  assert.deepStrictEqual(plain(m.rows), [{ label: 'A', vramGb: 4 }, { label: 'b:2', vramGb: null }]);
  assert.strictEqual(m.modelsGb, null);
});

test('machineMem: empty loaded gives no rows and 0 GB', () => {
  const M = loadModelView();
  const m = M.machineMem({ loaded: [] });
  assert.deepStrictEqual(plain(m.rows), []);
  assert.strictEqual(m.modelsGb, 0);
});
