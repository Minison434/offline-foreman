// The board of an empty chat shows "free"; live nodes keep counting while an archived chat is on screen.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/** Loads board.js in a window without a page: no board element, a stub hub. */
function loadBoard() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'board.js'), 'utf8');
  const ctx = {
    t: (k) => k,
    document: { getElementById: () => null },
    window: { hub: { onNode: () => {}, onSys: () => {} } },
    setInterval: () => 0,
    clearInterval: () => {},
    Date,
    Math,
    Map,
  };
  vm.createContext(ctx);
  return vm.runInContext(src + '\n;Board', ctx);
}

test('a new board is empty and free', () => {
  const B = loadBoard();
  assert.strictEqual(B.isEmpty(), true);
  assert.strictEqual(B.viewState(), 'free');
});

test('a working node makes the board live', () => {
  const B = loadBoard();
  B.onNode({ id: 'manager', state: 'working' });
  assert.strictEqual(B.isEmpty(), false);
  assert.strictEqual(B.viewState(), 'live');
});

test('viewing an archived chat shows free, the nodes stay; leaving it shows live again', () => {
  const B = loadBoard();
  B.onNode({ id: 'manager', state: 'working' });
  B.setViewing(true);
  assert.strictEqual(B.viewState(), 'free');
  assert.strictEqual(B.isEmpty(), false);
  B.onNode({ id: 'w1', parent: 'manager', state: 'working' });
  B.setViewing(false);
  assert.strictEqual(B.viewState(), 'live');
});

test('clear() makes the board free again', () => {
  const B = loadBoard();
  B.onNode({ id: 'manager', state: 'working' });
  B.clear();
  assert.strictEqual(B.isEmpty(), true);
  assert.strictEqual(B.viewState(), 'free');
});
