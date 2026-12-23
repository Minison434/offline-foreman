// The board's node state after a mission: failures show "error", stops show "stopped", done changes nothing.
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

test('stateForMission: failed, error and blocked show error; stopped and budget show stopped; done changes nothing', () => {
  const B = loadBoard();
  for (const s of ['failed', 'error', 'blocked']) assert.strictEqual(B.stateForMission(s), 'error', s);
  for (const s of ['stopped', 'budget']) assert.strictEqual(B.stateForMission(s), 'stopped', s);
  assert.strictEqual(B.stateForMission('done'), 'done');
});
