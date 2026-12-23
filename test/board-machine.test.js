// The machine card as data: two lines (video memory bar with caption, queue state) and the details under "More".
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = path.join(__dirname, '..', 'src', 'renderer');

/** Loads board.js and modelview.js in a window without a page; t() shows the key and its values. */
function loadBoard() {
  const ctx = {
    t: (k, v) => (v ? `${k}${JSON.stringify(v)}` : k),
    document: { getElementById: () => null },
    window: { hub: { onNode: () => {}, onSys: () => {} } },
    setInterval: () => 0,
    clearInterval: () => {},
    Date,
    Math,
    Map,
  };
  vm.createContext(ctx);
  const modelview = fs.readFileSync(path.join(dir, 'modelview.js'), 'utf8');
  const board = fs.readFileSync(path.join(dir, 'board.js'), 'utf8');
  return vm.runInContext(`${modelview}\n${board}\n;Board`, ctx);
}

const gpu = (usedMb, totalMb = 16384) => ({ name: 'RTX test', usedMb, totalMb, utilPct: 40 });
const sysOf = (over = {}) => ({ gpu: gpu(6656, 16281), loaded: [], holder: null, mainModel: null, ...over });

test('no card data: no bar, the caption says so, nothing loaded is listed', () => {
  const B = loadBoard();
  const p = B.machinePlan({ gpu: null, loaded: [], holder: null, mainModel: null }, 'en', 0);
  assert.strictEqual(p.vram.pct, null);
  assert.strictEqual(p.vram.caption, 'machine.card: machine.nodata');
  assert.strictEqual(p.queue, 'machine.lock: machine.free');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p.details)), [{ k: 'machine.card', v: 'machine.nodata' }, { k: 'machine.mem', v: 'machine.nothing' }]);
});

test('caption in Russian uses a comma and the main loaded model', () => {
  const B = loadBoard();
  const sys = sysOf({ loaded: [{ name: 'qwen4', display: 'Qwen4' }], mainModel: { loaded: true, display: 'Qwen4' } });
  const p = B.machinePlan(sys, 'ru', 0);
  assert.strictEqual(p.vram.caption, '6,5 / 15,9 unit.gb · machine.model{"name":"Qwen4"}');
});

test('caption in English keeps the dot and drops the model part when nothing is loaded', () => {
  const B = loadBoard();
  const p = B.machinePlan(sysOf({ gpu: gpu(8192, 16384) }), 'en', 0);
  assert.strictEqual(p.vram.caption, '8.0 / 16.0 unit.gb');
  assert.strictEqual(p.vram.pct, 50);
});

test('the bar colour: accent up to 85, yellow above 85, red above 97', () => {
  const B = loadBoard();
  const level = (usedMb) => B.machinePlan(sysOf({ gpu: gpu(usedMb, 10000) }), 'en', 0).vram.level;
  assert.strictEqual(level(8500), '');
  assert.strictEqual(level(8501), 'warn');
  assert.strictEqual(level(9700), 'warn');
  assert.strictEqual(level(9701), 'hot');
});

test('the queue line shows who holds the lock, or free', () => {
  const B = loadBoard();
  const busy = B.machinePlan(sysOf({ holder: { purpose: 'build', since: 0 } }), 'en', 5000);
  assert.ok(busy.queue.startsWith('machine.lock: build'), busy.queue);
  const free = B.machinePlan(sysOf({ holder: null }), 'en', 5000);
  assert.strictEqual(free.queue, 'machine.lock: machine.free');
});

test('the details keep the rest of the card and a kill target for every loaded model', () => {
  const B = loadBoard();
  const sys = sysOf({ loaded: [{ name: 'coder', display: 'Coder', vramGb: 9.5 }, { name: 'general', vramGb: null }] });
  const p = B.machinePlan(sys, 'en', 0);
  const keys = p.details.map((d) => d.k);
  assert.ok(keys.includes('machine.load'));
  assert.ok(keys.includes('machine.vramModels'));
  assert.ok(keys.includes('machine.vramOther'));
  const kills = p.details.filter((d) => d.kill).map((d) => d.kill);
  assert.strictEqual(kills.join(','), 'coder,general');
});

test('the context card has nothing to show without a known limit', () => {
  const B = loadBoard();
  assert.strictEqual(B.contextShown(), false);
});
