// the cards of the attempt that was not kept lose their "undo" buttons.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const DropUndo = require('../src/renderer/dropundo');

const dir = path.join(__dirname, '..', 'src', 'renderer');
const button = (id) => ({ dataset: { edit: id }, removed: false, remove() { this.removed = true; } });

test('only the buttons of the dropped checkpoints are removed', () => {
  const buttons = [button('a-1'), button('b-2'), button('c-3')];
  DropUndo.drop(buttons, ['a-1', 'c-3', 'gone']);
  assert.deepStrictEqual(buttons.map((b) => b.removed), [true, false, true]);
  DropUndo.drop(buttons.slice(1, 2), undefined);
  assert.strictEqual(buttons[1].removed, false);
});

test('the page loads it before renderer.js, which marks the buttons and drops them on the choice', () => {
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.ok(html.indexOf('dropundo.js') > 0 && html.indexOf('dropundo.js') < html.indexOf('renderer.js'));
  const src = fs.readFileSync(path.join(dir, 'renderer.js'), 'utf8');
  assert.ok(src.includes('undo.dataset.edit = e.id'));
  // the chat card and the card of a mission
  assert.strictEqual(src.split('DropUndo.drop(').length - 1, 2);
});
