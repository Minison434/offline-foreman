'use strict';
// Тесты горячих клавиш голосового режима (src/main/voice/shortcuts.js) с подменённым globalShortcut.
const test = require('node:test');
const assert = require('node:assert');
const { createShortcuts, createDoubleEsc } = require('../src/main/voice/shortcuts');

// Подменённый globalShortcut: Map обработчиков. failAccels — комбинации, которые «заняты» (register вернёт false);
// throwAccels — при регистрации кидают исключение.
function fakeGlobalShortcut({ failAccels = [], throwAccels = [] } = {}) {
  const handlers = new Map();
  const unregistered = [];
  return {
    handlers,
    unregistered,
    register(accel, cb) {
      if (throwAccels.includes(accel)) throw new Error('boom');
      if (failAccels.includes(accel)) return false;
      handlers.set(accel, cb);
      return true;
    },
    unregister(accel) {
      unregistered.push(accel);
      handlers.delete(accel);
    },
  };
}

test('обе комбинации зарегистрированы, по умолчанию Shift+Alt+Z и Ctrl+Alt+Backspace', () => {
  const gs = fakeGlobalShortcut();
  const sc = createShortcuts({ globalShortcut: gs, onForce() {}, onStop() {}, onFail() {} });
  const r = sc.register();
  assert.deepStrictEqual(r, { force: true, stop: true });
  assert.ok(gs.handlers.has('Shift+Alt+Z'));
  assert.ok(gs.handlers.has('Ctrl+Alt+Backspace'));
  assert.strictEqual(sc.isRegistered(), true);
});

test('отказ занять первую комбинацию — onFail с текстом, вторая всё равно регистрируется', () => {
  const gs = fakeGlobalShortcut({ failAccels: ['Shift+Alt+Z'] });
  const fails = [];
  const sc = createShortcuts({ globalShortcut: gs, onFail: (m) => fails.push(m) });
  const r = sc.register();
  assert.deepStrictEqual(r, { force: false, stop: true });
  assert.deepStrictEqual(fails, ['Не удалось занять Shift+Alt+Z']);
  assert.ok(gs.handlers.has('Ctrl+Alt+Backspace'));
});

test('отказ занять вторую комбинацию — onFail, первая работает', () => {
  const gs = fakeGlobalShortcut({ failAccels: ['Ctrl+Alt+Backspace'] });
  const fails = [];
  const sc = createShortcuts({ globalShortcut: gs, onFail: (m) => fails.push(m) });
  assert.deepStrictEqual(sc.register(), { force: true, stop: false });
  assert.deepStrictEqual(fails, ['Не удалось занять Ctrl+Alt+Backspace']);
  assert.ok(gs.handlers.has('Shift+Alt+Z'));
});

test('исключение при регистрации — onFail, без падения, вторая пробуется', () => {
  const gs = fakeGlobalShortcut({ throwAccels: ['Shift+Alt+Z'] });
  const fails = [];
  const sc = createShortcuts({ globalShortcut: gs, onFail: (m) => fails.push(m) });
  let r;
  assert.doesNotThrow(() => { r = sc.register(); });
  assert.deepStrictEqual(r, { force: false, stop: true });
  assert.deepStrictEqual(fails, ['Не удалось занять Shift+Alt+Z']);
});

test('обе отказали — onFail дважды, isRegistered false', () => {
  const gs = fakeGlobalShortcut({ failAccels: ['Shift+Alt+Z', 'Ctrl+Alt+Backspace'] });
  const fails = [];
  const sc = createShortcuts({ globalShortcut: gs, onFail: (m) => fails.push(m) });
  assert.deepStrictEqual(sc.register(), { force: false, stop: false });
  assert.strictEqual(fails.length, 2);
  assert.strictEqual(sc.isRegistered(), false);
});

test('unregister снимает только свои комбинации', () => {
  const gs = fakeGlobalShortcut({ failAccels: ['Ctrl+Alt+Backspace'] });
  const sc = createShortcuts({ globalShortcut: gs, onFail() {} });
  sc.register();
  sc.unregister();
  assert.deepStrictEqual(gs.unregistered, ['Shift+Alt+Z']);
  assert.strictEqual(sc.isRegistered(), false);
});

test('unregister идемпотентен: повторный вызов ничего не снимает', () => {
  const gs = fakeGlobalShortcut();
  const sc = createShortcuts({ globalShortcut: gs, onFail() {} });
  sc.register();
  sc.unregister();
  sc.unregister();
  assert.deepStrictEqual(gs.unregistered, ['Shift+Alt+Z', 'Ctrl+Alt+Backspace']);
  assert.strictEqual(gs.handlers.size, 0);
});

test('unregister до register — ничего не снимает и не падает', () => {
  const gs = fakeGlobalShortcut();
  const sc = createShortcuts({ globalShortcut: gs, onFail() {} });
  assert.doesNotThrow(() => sc.unregister());
  assert.deepStrictEqual(gs.unregistered, []);
});

test('callback комбинации дёргает onForce и onStop', () => {
  const gs = fakeGlobalShortcut();
  let force = 0;
  let stop = 0;
  const sc = createShortcuts({ globalShortcut: gs, onForce: () => force++, onStop: () => stop++, onFail() {} });
  sc.register();
  gs.handlers.get('Shift+Alt+Z')();
  gs.handlers.get('Shift+Alt+Z')();
  gs.handlers.get('Ctrl+Alt+Backspace')();
  assert.strictEqual(force, 2);
  assert.strictEqual(stop, 1);
});

test('свои комбинации можно задать параметрами', () => {
  const gs = fakeGlobalShortcut();
  const sc = createShortcuts({ globalShortcut: gs, forceAccel: 'F7', stopAccel: 'F8', onFail() {} });
  assert.deepStrictEqual(sc.register(), { force: true, stop: true });
  assert.ok(gs.handlers.has('F7') && gs.handlers.has('F8'));
});

test('повторный register не регистрирует занятое заново', () => {
  const gs = fakeGlobalShortcut();
  let regs = 0;
  const orig = gs.register;
  gs.register = (a, c) => { regs++; return orig(a, c); };
  const sc = createShortcuts({ globalShortcut: gs, onFail() {} });
  sc.register();
  sc.register();
  assert.strictEqual(regs, 2);
});

test('double Esc: быстрый второй нажим — true', () => {
  let t = 0;
  const d = createDoubleEsc({ windowMs: 600, now: () => t });
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), false);
  t = 300;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), true);
});

test('double Esc: медленный второй нажим — false, и он становится новым первым', () => {
  let t = 0;
  const d = createDoubleEsc({ windowMs: 600, now: () => t });
  d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false });
  t = 700;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), false);
  t = 900;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), true);
});

test('double Esc: после срабатывания счёт сбрасывается — третий быстрый нажим не true', () => {
  let t = 0;
  const d = createDoubleEsc({ now: () => t });
  d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false });
  t = 100;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), true);
  t = 200;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), false);
});

test('double Esc: auto-repeat не считается вторым нажимом', () => {
  let t = 0;
  const d = createDoubleEsc({ now: () => t });
  d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false });
  t = 50;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: true }), false);
  t = 100;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), true);
});

test('double Esc: другая клавиша сбрасывает счёт', () => {
  let t = 0;
  const d = createDoubleEsc({ now: () => t });
  d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false });
  t = 100;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'A', isAutoRepeat: false }), false);
  t = 200;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), false);
});

test('double Esc: keyUp не влияет на счёт', () => {
  let t = 0;
  const d = createDoubleEsc({ now: () => t });
  d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false });
  t = 50;
  assert.strictEqual(d.feed({ type: 'keyUp', key: 'Escape', isAutoRepeat: false }), false);
  t = 100;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), true);
});

test('double Esc: окно по умолчанию 600 мс', () => {
  let t = 0;
  const d = createDoubleEsc({ now: () => t });
  d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false });
  t = 601;
  assert.strictEqual(d.feed({ type: 'keyDown', key: 'Escape', isAutoRepeat: false }), false);
});

test('double Esc: мусорный ввод не падает', () => {
  const d = createDoubleEsc();
  assert.strictEqual(d.feed(null), false);
  assert.strictEqual(d.feed({}), false);
});
