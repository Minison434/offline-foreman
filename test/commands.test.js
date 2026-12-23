const test = require('node:test');
const assert = require('node:assert');
const Commands = require('../src/renderer/commands');

test('known commands are parsed, text commands need text', () => {
  assert.deepStrictEqual(Commands.parse('/new'), { name: 'new', arg: '' });
  assert.deepStrictEqual(Commands.parse('/plan  make a site'), { name: 'plan', arg: 'make a site' });
  assert.deepStrictEqual(Commands.parse('/plan'), { name: 'plan', arg: '', missing: true });
  assert.deepStrictEqual(Commands.parse('/AUTO'), { name: 'auto', arg: '' });
  assert.strictEqual(Commands.parse('/unknown thing'), null);
  assert.strictEqual(Commands.parse('hello /new'), null);
  assert.strictEqual(Commands.parse('/home/user/file.txt is here'), null);
});

test('suggestions appear only while the first word is typed', () => {
  assert.ok(Commands.suggest('/').length === Commands.LIST.length);
  assert.deepStrictEqual(Commands.suggest('/pl').map((c) => c.name), ['plan', 'planmode']);
  assert.deepStrictEqual(Commands.suggest('/plan x'), []);
  assert.deepStrictEqual(Commands.suggest('hello'), []);
});

test('every command has a description in both languages', () => {
  const fs = require('fs');
  const src = fs.readFileSync(require('path').join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');
  for (const c of Commands.LIST) assert.strictEqual((src.match(new RegExp("'cmd\\." + c.name + "':", 'g')) || []).length, 2, c.name);
});
