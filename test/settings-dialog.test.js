// Settings as a dialog: show('security') and show('samples') open it without hiding the chat,
// a second open does not call showModal again, the voice section is picked for samples; plus static checks of the page and CSS.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const SettingsNav = require('../src/renderer/setnav.js');

const dir = path.join(__dirname, '..', 'src', 'renderer');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');

/** A stub <dialog>: open flag, showModal() sets it and counts the calls. */
function stubDialog() {
  return {
    open: false,
    showCalls: 0,
    showModal() {
      this.showCalls++;
      this.open = true;
    },
    close() {
      this.open = false;
    },
  };
}

/** A page stub: the chat view and the dialog; route(view) decides what show() does with the chat. */
function stubPage() {
  const dialog = stubDialog();
  const selected = [];
  const views = { chat: { hidden: false } };
  const nav = SettingsNav.createSettingsNav({ dialog, select: (id) => selected.push(id) });
  return { dialog, selected, views, nav };
}

test('show(security) opens the dialog and does not hide the chat', () => {
  const p = stubPage();
  assert.strictEqual(p.nav.route('security'), true);
  assert.strictEqual(p.dialog.showCalls, 1);
  assert.strictEqual(p.dialog.open, true);
  assert.strictEqual(p.views.chat.hidden, false, 'view-chat stays on screen');
});

test('show(security) without a section picks general at first', () => {
  const p = stubPage();
  p.nav.route('security');
  assert.deepStrictEqual(p.selected, ['general']);
});

test('show(samples) opens the dialog on the voice section', () => {
  const p = stubPage();
  assert.strictEqual(p.nav.route('samples'), true);
  assert.strictEqual(p.dialog.showCalls, 1);
  assert.deepStrictEqual(p.selected, ['voice']);
});

test('a second open while the dialog is open selects the section and does not call showModal again', () => {
  const p = stubPage();
  p.nav.route('security');
  p.nav.route('samples');
  p.nav.open('models');
  assert.strictEqual(p.dialog.showCalls, 1, 'showModal once');
  assert.deepStrictEqual(p.selected, ['general', 'voice', 'models']);
});

test('the next plain open without a section shows the last section opened', () => {
  const p = stubPage();
  p.nav.open('network');
  p.dialog.close();
  p.nav.route('security');
  assert.deepStrictEqual(p.selected, ['network', 'network']);
  assert.strictEqual(p.dialog.showCalls, 2);
});

test('other views are not settings views: route() returns false and the dialog stays closed', () => {
  const p = stubPage();
  for (const v of ['chat', 'models', 'memory', 'skills']) assert.strictEqual(p.nav.route(v), false, v);
  assert.strictEqual(p.dialog.showCalls, 0);
  assert.deepStrictEqual(p.selected, []);
});

test('renderer.show() hands security and samples to the dialog and keeps the chat view', () => {
  const src = read('renderer.js');
  const m = src.match(/function show\(view\) \{([\s\S]*?)\n\}\n/);
  assert.ok(m, 'show() exists');
  assert.match(m[1], /if \(settingsNav\.route\(view\)\) return;/);
  assert.doesNotMatch(m[1], /view-security/);
  assert.doesNotMatch(m[1], /'security'|'samples'/, 'the loop no longer lists the settings views');
});

test('index.html: a dialog #settingsdlg, no view-security, no id="save"', () => {
  const html = read('index.html');
  assert.match(html, /<dialog id="settingsdlg"[^>]*aria-labelledby="settitle"/);
  assert.doesNotMatch(html, /id="save"/);
  assert.doesNotMatch(html, /id="view-security"/);
  assert.match(html, /<nav id="setnav" role="tablist"/);
  assert.match(html, /<input id="setsearch" class="setsearch" type="search"/);
});

test('design.css has the red dot and the risky row', () => {
  const css = read('design.css');
  assert.match(css, /\.riskdot\s*\{/);
  assert.match(css, /\.row\.risky-now\s*\{/);
  assert.match(css, /#settingsdlg\s*\{[^}]*width:\s*min\(920px/);
});
