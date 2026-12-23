'use strict';
// Проводка голоса в main.js и preload.js: читаем исходники как текст (Electron в тестах не поднимаем).
// Проверяем, что контроллер подключён, каналы зарегистрированы, Esc дважды и выход гасят голос.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'src', 'main');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');

test('разрешения микрофона: listening берётся из контроллера, а не захардкожен в false', () => {
  assert.ok(!/listening:\s*false/.test(main), 'в main.js не должно остаться listening: false');
  assert.ok(main.includes('voiceRuntime.micAllowed()'), 'есть voiceRuntime.micAllowed()');
});

test('IPC голоса: start, stop, status и приём отрезков зарегистрированы', () => {
  assert.ok(main.includes("handle('voice:start'"), 'handle voice:start');
  assert.ok(main.includes("handle('voice:stop'"), 'handle voice:stop');
  assert.ok(main.includes("handle('voice:status'"), 'handle voice:status');
  assert.ok(main.includes("listen('voice:segment'"), 'listen voice:segment');
  assert.ok(main.includes("listen('voice:state'"), 'listen voice:state (игнор)');
});

test('контроллер создан и получает настройки при старте и при записи', () => {
  assert.ok(main.includes('createVoiceRuntime({'), 'createVoiceRuntime создан');
  assert.ok(main.includes('voiceRuntime.applySettings(current.values)'), 'applySettings с текущими настройками');
  assert.ok(main.includes('if (voiceRuntime) voiceRuntime.applySettings(current.values);'), 'writeSettings защищён от раннего вызова');
});

test('Esc дважды: createDoubleEsc в окне, hardStop по сработыванию, Esc не блокируется', () => {
  assert.ok(main.includes('before-input-event'), 'есть before-input-event');
  assert.ok(main.includes('createDoubleEsc'), 'есть createDoubleEsc');
  assert.ok(main.includes('voiceRuntime?.hardStop()'), 'при двойном Esc — hardStop');
  const at = main.indexOf("'before-input-event'");
  const body = main.slice(at, main.indexOf('});', at) + 3);
  assert.ok(!/preventDefault\(\)/.test(body), 'обработчик Esc не блокирует (нет preventDefault)');
});

test('выход: before-quit гасит голос через applySettings({ voiceEnabled: false })', () => {
  const quit = main.slice(main.indexOf("app.on('before-quit'"));
  assert.ok(quit.includes('applySettings({ voiceEnabled: false })'), 'есть applySettings({ voiceEnabled: false })');
  assert.ok(quit.includes('stopServer()'), 'stopServer на месте');
});

test('preload: onStatus, onBeep и status в блоке voice', () => {
  assert.ok(preload.includes('onStatus:'), 'onStatus');
  assert.ok(preload.includes('onBeep:'), 'onBeep');
  assert.ok(preload.includes("invoke('voice:status')"), 'status через voice:status');
});

test('глобальные клавиши: Escape не регистрируется напрямую в main.js', () => {
  assert.ok(!main.includes("globalShortcut.register('Escape'"), 'globalShortcut.register(\'Escape\' в main.js нет');
});
test('модельная фраза голоса видна в чате: main шлёт voice:model-text и voice:model-reply', () => {
  assert.ok(main.includes("'voice:model-text'"), "main.js шлёт 'voice:model-text'");
  assert.ok(main.includes("'voice:model-reply'"), "main.js шлёт 'voice:model-reply'");
});
test('preload отдаёт onModelText и onModelReply', () => {
  assert.ok(preload.includes('onModelText'), 'preload.js: onModelText');
  assert.ok(preload.includes('onModelReply'), 'preload.js: onModelReply');
});
