// Theme choice: normalize, apply (root and storage stubs), load.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Theme = require('../src/renderer/themepick.js');

function storageStub(initial) {
  const store = { ...(initial || {}) };
  return {
    store,
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = v; },
  };
}

test('MODES are system, dark, light', () => {
  assert.deepStrictEqual(Theme.MODES, ['system', 'dark', 'light']);
});

test('normalize keeps the known modes and gives system for anything else', () => {
  assert.strictEqual(Theme.normalize('dark'), 'dark');
  assert.strictEqual(Theme.normalize('light'), 'light');
  assert.strictEqual(Theme.normalize('system'), 'system');
  assert.strictEqual(Theme.normalize('purple'), 'system');
  assert.strictEqual(Theme.normalize(''), 'system');
  assert.strictEqual(Theme.normalize(null), 'system');
  assert.strictEqual(Theme.normalize(undefined), 'system');
});

test('apply sets data-theme for dark and light and saves the choice', () => {
  const root = { dataset: {} };
  const st = storageStub();
  assert.strictEqual(Theme.apply('dark', root, st), 'dark');
  assert.strictEqual(root.dataset.theme, 'dark');
  assert.strictEqual(st.store['hub.theme'], 'dark');
  Theme.apply('light', root, st);
  assert.strictEqual(root.dataset.theme, 'light');
  assert.strictEqual(st.store['hub.theme'], 'light');
});

test('apply removes data-theme for system and saves system', () => {
  const root = { dataset: { theme: 'dark' } };
  const st = storageStub();
  assert.strictEqual(Theme.apply('system', root, st), 'system');
  assert.ok(!('theme' in root.dataset));
  assert.strictEqual(st.store['hub.theme'], 'system');
});

test('apply normalizes an unknown mode to system', () => {
  const root = { dataset: { theme: 'light' } };
  const st = storageStub();
  assert.strictEqual(Theme.apply('blue', root, st), 'system');
  assert.ok(!('theme' in root.dataset));
  assert.strictEqual(st.store['hub.theme'], 'system');
});

test('apply works without root or storage', () => {
  assert.strictEqual(Theme.apply('dark', null, null), 'dark');
  assert.strictEqual(Theme.apply('light', {}, undefined), 'light');
});

test('apply ignores a storage that throws', () => {
  const root = { dataset: {} };
  const bad = { setItem: () => { throw new Error('quota'); } };
  assert.strictEqual(Theme.apply('dark', root, bad), 'dark');
  assert.strictEqual(root.dataset.theme, 'dark');
});

test('load reads the saved choice and normalizes it', () => {
  assert.strictEqual(Theme.load(storageStub({ 'hub.theme': 'dark' })), 'dark');
  assert.strictEqual(Theme.load(storageStub({ 'hub.theme': 'light' })), 'light');
  assert.strictEqual(Theme.load(storageStub({ 'hub.theme': 'junk' })), 'system');
  assert.strictEqual(Theme.load(storageStub()), 'system');
});

test('load without storage or with a throwing storage gives system', () => {
  assert.strictEqual(Theme.load(null), 'system');
  assert.strictEqual(Theme.load(undefined), 'system');
  assert.strictEqual(Theme.load({ getItem: () => { throw new Error('denied'); } }), 'system');
});

test('apply then load gives back the same mode', () => {
  const st = storageStub();
  Theme.apply('light', { dataset: {} }, st);
  assert.strictEqual(Theme.load(st), 'light');
});

test('themepick.js is loaded in index.html after setsections.js', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.indexOf('src="themepick.js"') > html.indexOf('src="setsections.js"'));
});
