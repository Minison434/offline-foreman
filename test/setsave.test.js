// Instant settings save: the outcome of one settings:set, the reset plan, and the field wiring (stub element, no DOM).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SetSave = require('../src/renderer/setsave.js');

/** Loads setsave.js the way the window does (no module, sets window.SetSave). */
function loadSetSave() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'setsave.js'), 'utf8');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx.window.SetSave;
}

test('saved: main kept the value as sent', () => {
  const out = SetSave.outcome('voiceEnabled', true, { ok: true, key: 'voiceEnabled', value: true, values: { voiceEnabled: true }, declined: [], problems: [] });
  assert.deepStrictEqual(out, { status: 'saved', value: true });
});

test('saved with a cut number: the value is the one main returned', () => {
  const out = SetSave.outcome('maxSteps', 5000, { ok: true, key: 'maxSteps', value: 200, values: { maxSteps: 200 }, declined: [], problems: [] });
  assert.deepStrictEqual(out, { status: 'saved', value: 200 });
});

test('declined: the old value comes back', () => {
  const out = SetSave.outcome('shellAllowed', true, { ok: true, key: 'shellAllowed', value: false, values: { shellAllowed: false }, declined: ['shellAllowed'], problems: [] });
  assert.deepStrictEqual(out, { status: 'declined', value: false });
});

test('error by problems: a problem that starts with key: is the reason', () => {
  const res = { ok: true, key: 'maxSteps', value: 3, values: { maxSteps: 3 }, declined: [], problems: ['other: x', 'maxSteps: must be a number'] };
  assert.deepStrictEqual(SetSave.outcome('maxSteps', 'abc', res), { status: 'error', value: 3, reason: 'maxSteps: must be a number' });
});

test('a problem of another key is not an error of this key', () => {
  const res = { ok: true, key: 'a', value: 1, values: { a: 1 }, declined: [], problems: ['b: broken'] };
  assert.deepStrictEqual(SetSave.outcome('a', 1, res), { status: 'saved', value: 1 });
});

test('error by ok:false: no value, the reason is the error text', () => {
  const out = SetSave.outcome('x', 1, { ok: false, key: 'x', error: 'unknown setting' });
  assert.strictEqual(out.status, 'error');
  assert.strictEqual(out.value, undefined);
  assert.strictEqual(out.reason, 'unknown setting');
});

test('error without any answer', () => {
  const out = SetSave.outcome('x', 1, undefined);
  assert.strictEqual(out.status, 'error');
  assert.strictEqual(out.value, undefined);
});

test('resetPlan: only the keys that differ from the default, with the default value', () => {
  const values = { a: 1, b: 'x', c: [1, 2], d: true };
  const defaults = { a: 0, b: 'x', c: [], d: true, e: 5 };
  // e is not in values (undefined), so it differs from its default 5
  assert.deepStrictEqual(SetSave.resetPlan(values, defaults, ['a', 'b', 'c', 'd', 'e']), [['a', 0], ['c', []], ['e', 5]]);
  assert.deepStrictEqual(SetSave.resetPlan(values, defaults, ['b']), []);
});

test('resetPlan: keys outside the list are not touched', () => {
  assert.deepStrictEqual(SetSave.resetPlan({ a: 1, b: 2 }, { a: 0, b: 0 }, ['a']), [['a', 0]]);
});

/** A stub element: addEventListener stores the handlers, fire() calls them like the browser does. */
function stubEl(tagName, extra) {
  const handlers = {};
  return Object.assign({
    tagName,
    addEventListener: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); },
    fire: (ev, e) => Promise.all((handlers[ev] || []).map((fn) => fn(e))),
  }, extra);
}

test('bindInput: a change on a checkbox calls setSetting once, with its key only', async () => {
  const SS = loadSetSave();
  const el = stubEl('INPUT', { checked: true });
  const calls = [];
  const statuses = [];
  const setSetting = async (key, value) => {
    calls.push([key, value]);
    return { ok: true, key, value, values: { voiceEnabled: value }, declined: [], problems: [] };
  };
  SS.bindInput(el, { key: 'voiceEnabled' }, () => el.checked, () => {}, {
    setSetting,
    setStatus: (key, st) => statuses.push([key, st.status]),
    getValue: () => false,
  });
  await el.fire('change');
  assert.deepStrictEqual(calls, [['voiceEnabled', true]]);
  assert.deepStrictEqual(statuses, [['voiceEnabled', 'saving'], ['voiceEnabled', 'saved']]);
});

test('bindInput: declined puts the old value back and shows cancelled', async () => {
  const SS = loadSetSave();
  const el = stubEl('INPUT', { checked: true });
  let written;
  const statuses = [];
  SS.bindInput(el, { key: 'shellAllowed' }, () => el.checked, (v) => { written = v; }, {
    setSetting: async (key) => ({ ok: true, key, value: false, values: { shellAllowed: false }, declined: [key], problems: [] }),
    setStatus: (key, st) => statuses.push(st.status),
    getValue: () => false,
  });
  await el.fire('change');
  assert.strictEqual(written, false);
  assert.deepStrictEqual(statuses, ['saving', 'cancelled']);
});

test('bindInput: a cut number is written back with the value main kept', async () => {
  const SS = loadSetSave();
  const el = stubEl('INPUT', { value: '5000' });
  let written;
  const statuses = [];
  SS.bindInput(el, { key: 'maxSteps' }, () => 5000, (v) => { written = v; }, {
    setSetting: async (key) => ({ ok: true, key, value: 200, values: { maxSteps: 200 }, declined: [], problems: [] }),
    setStatus: (key, st) => statuses.push(st.status),
    getValue: () => 10,
  });
  await el.fire('change');
  assert.strictEqual(written, 200);
  assert.deepStrictEqual(statuses, ['saving', 'saved']);
});

test('bindInput: error by problems writes the value on disk and keeps the reason', async () => {
  const SS = loadSetSave();
  const el = stubEl('INPUT', { value: 'abc' });
  let written;
  let last;
  SS.bindInput(el, { key: 'maxSteps' }, () => 'abc', (v) => { written = v; }, {
    setSetting: async (key) => ({ ok: true, key, value: 10, values: { maxSteps: 10 }, declined: [], problems: ['maxSteps: must be a number'] }),
    setStatus: (key, st) => { last = st; },
    getValue: () => 10,
  });
  await el.fire('change');
  assert.strictEqual(written, 10);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(last)), { status: 'error', reason: 'maxSteps: must be a number' });
});

test('bindInput: a failed call falls back to the last known value', async () => {
  const SS = loadSetSave();
  const el = stubEl('INPUT', { checked: true });
  let written;
  let last;
  SS.bindInput(el, { key: 'x' }, () => true, (v) => { written = v; }, {
    setSetting: async () => { throw new Error('ipc down'); },
    setStatus: (key, st) => { last = st; },
    getValue: () => false,
  });
  await el.fire('change');
  assert.strictEqual(written, false);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(last)), { status: 'error', reason: 'ipc down' });
});

test('bindInput: a textarea sends on Ctrl+Enter and not a second time on the change that follows', async () => {
  const SS = loadSetSave();
  const el = stubEl('TEXTAREA', { value: 'a\nb' });
  const calls = [];
  SS.bindInput(el, { key: 'list' }, () => el.value.split('\n'), () => {}, {
    setSetting: async (key, value) => { calls.push([key, value]); return { ok: true, key, value, values: { list: value }, declined: [], problems: [] }; },
    setStatus: () => {},
    getValue: () => [],
  });
  await el.fire('keydown', { key: 'Enter', ctrlKey: true });
  await el.fire('change');
  assert.deepStrictEqual(calls, [['list', ['a', 'b']]]);
});

test('modelsChanged: true on a model-related key (cloud, server, role model)', () => {
  assert.strictEqual(SetSave.modelsChanged({ cloudEnabled: false }, { cloudEnabled: true }), true);
  assert.strictEqual(SetSave.modelsChanged({ coderModel: 'a' }, { coderModel: 'b' }), true);
  assert.strictEqual(SetSave.modelsChanged({ llamaServerUrl: 'http://x' }, { llamaServerUrl: 'http://y' }), true);
});

test('modelsChanged: false on a non-model key and on equal values', () => {
  assert.strictEqual(SetSave.modelsChanged({ planOnly: false }, { planOnly: true }), false);
  assert.strictEqual(SetSave.modelsChanged({ coderModel: 'a', planOnly: false }, { coderModel: 'a', planOnly: false }), false);
});

test('modelsChanged: prev null and next without model keys is false', () => {
  assert.strictEqual(SetSave.modelsChanged(null, { planOnly: true }), false);
  assert.strictEqual(SetSave.modelsChanged(undefined, {}), false);
});

test('modelsChanged: prev null and next with a model key is true', () => {
  assert.strictEqual(SetSave.modelsChanged(null, { keepAlive: 5 }), true);
});

test('renderer: the settings:changed handler reloads the models when they changed', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'), 'utf8');
  const at = src.indexOf('onSettingsChanged(');
  assert.ok(at > 0);
  const body = src.slice(at, at + 300);
  assert.ok(body.includes('modelsChanged'), 'modelsChanged in handler');
  assert.ok(body.includes('loadModels'), 'loadModels in handler');
});
