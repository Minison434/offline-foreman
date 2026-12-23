// UI голоса: текст плашки по состоянию (RU/EN), ошибка, выключено, сигналы, i18n-ключи и разметка окна.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = path.join(__dirname, '..', 'src', 'renderer');
const MISSING = '__missing__';

// i18n.js читает localStorage/navigator/document при загрузке; грузим его как окно и отдаём voice-ui.js через global.I18N
function loadI18n() {
  const store = {};
  const ctx = {
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    navigator: { language: 'en-US' },
    document: { documentElement: {}, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  return vm.runInContext(fs.readFileSync(path.join(dir, 'i18n.js'), 'utf8') + '\n;I18N', ctx);
}
global.I18N = loadI18n();
const VoiceUi = require('../src/renderer/voice-ui.js');
const { plateModel, beepFor } = VoiceUi;
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');

const on = (extra) => Object.assign({ enabled: true, listening: true, state: 'idle', error: null }, extra);

test('voice off: the plate says so and the mic is disabled', () => {
  const ru = plateModel({ enabled: false, listening: false, state: 'idle', error: null }, 'ru');
  assert.strictEqual(ru.text, 'Голос выключен');
  assert.strictEqual(ru.cls, 'off');
  assert.strictEqual(ru.micDisabled, true);
  assert.strictEqual(ru.micOn, false);
  const en = plateModel({ enabled: false, listening: false }, 'en');
  assert.strictEqual(en.text, 'Voice is off');
  assert.strictEqual(en.micDisabled, true);
});

test('enabled, microphone closed: the plate says the microphone is off', () => {
  const m = plateModel({ enabled: true, listening: false, state: 'idle' }, 'en');
  assert.strictEqual(m.text, 'Microphone off');
  assert.strictEqual(m.cls, 'off');
  assert.strictEqual(m.micOn, false);
  assert.strictEqual(m.micDisabled, false);
  assert.strictEqual(plateModel({ enabled: true, listening: false }, 'ru').text, 'Микрофон выключен');
});

test('listening: "Слушаю" in RU and "Listening" in EN, mic on', () => {
  const ru = plateModel(on({ state: 'listening' }), 'ru');
  assert.strictEqual(ru.text, 'Слушаю');
  assert.strictEqual(ru.cls, 'listening');
  assert.strictEqual(ru.micOn, true);
  assert.strictEqual(ru.micDisabled, false);
  assert.strictEqual(plateModel(on({ state: 'listening' }), 'en').text, 'Listening');
});

test('recognizing: "Распознаю" / "Recognizing"', () => {
  assert.strictEqual(plateModel(on({ state: 'recognizing' }), 'ru').text, 'Распознаю');
  const en = plateModel(on({ state: 'recognizing' }), 'en');
  assert.strictEqual(en.text, 'Recognizing');
  assert.strictEqual(en.cls, 'recognizing');
});

test('waiting: "Слушаю команду" / "Waiting for a command"', () => {
  assert.strictEqual(plateModel(on({ state: 'waiting' }), 'ru').text, 'Слушаю команду');
  assert.strictEqual(plateModel(on({ state: 'waiting' }), 'en').text, 'Waiting for a command');
  assert.strictEqual(plateModel(on({ state: 'waiting' }), 'en').cls, 'waiting');
});

test('executing: "Выполняю" / "Working"', () => {
  assert.strictEqual(plateModel(on({ state: 'executing' }), 'ru').text, 'Выполняю');
  const en = plateModel(on({ state: 'executing' }), 'en');
  assert.strictEqual(en.text, 'Working');
  assert.strictEqual(en.cls, 'executing');
});

test('listening with the idle state shows "Слушаю", not a blank plate', () => {
  const m = plateModel(on({ state: 'idle' }), 'ru');
  assert.strictEqual(m.text, 'Слушаю');
  assert.strictEqual(m.cls, 'listening');
});

test('an error replaces the state text and gets the err class', () => {
  const m = plateModel(on({ state: 'listening', error: 'model file not found' }), 'ru');
  assert.strictEqual(m.text, 'model file not found');
  assert.strictEqual(m.cls, 'err');
  assert.strictEqual(m.micOn, true);
});

test('the mic button title follows the mic state in both languages', () => {
  assert.strictEqual(plateModel(on({}), 'en').title, 'Turn the microphone off');
  assert.strictEqual(plateModel(on({ listening: false }), 'en').title, 'Turn the microphone on');
  assert.strictEqual(plateModel(on({ listening: false }), 'ru').title, 'Включить микрофон');
  assert.strictEqual(plateModel(on({}), 'ru').title, 'Выключить микрофон');
});

test('no status at all: the voice is off', () => {
  const m = plateModel(undefined, 'en');
  assert.strictEqual(m.text, 'Voice is off');
  assert.strictEqual(m.micDisabled, true);
});

test('beepFor: wake 880 Hz 120 ms, forced 660/120, stop 330/200', () => {
  assert.deepStrictEqual(beepFor('wake'), { freq: 880, ms: 120 });
  assert.deepStrictEqual(beepFor('forced'), { freq: 660, ms: 120 });
  assert.deepStrictEqual(beepFor('stop'), { freq: 330, ms: 200 });
});

test('beepFor: an unknown kind makes no sound', () => {
  assert.strictEqual(beepFor('other'), null);
  assert.strictEqual(beepFor(undefined), null);
});

test('every voice.* key has both an English and a Russian text', () => {
  const keys = [...html.matchAll(/data-i18n-title="(voice\.[\w.]+)"/g)].map((m) => m[1]);
  const src = fs.readFileSync(path.join(dir, 'voice-ui.js'), 'utf8');
  for (const m of src.matchAll(/'(voice\.[\w.]+)'/g)) keys.push(m[1]);
  assert.ok(keys.length >= 9);
  for (const k of new Set(keys)) {
    for (const lang of ['en', 'ru']) {
      assert.notStrictEqual(I18N.tIn(lang, k, null, MISSING), MISSING, `${lang}: ${k}`);
    }
  }
});

test('index.html has the plate and the mic button, hidden until voice is on', () => {
  assert.match(html, /<span id="voiceplate" class="vplate" hidden><\/span>/);
  assert.match(html, /<button id="voicemic" class="vmic" type="button" hidden /);
});

test('index.html loads voice.js before voice-ui.js', () => {
  const a = html.indexOf('<script src="voice.js"></script>');
  const b = html.indexOf('<script src="voice-ui.js"></script>');
  assert.ok(a > 0 && b > 0, 'both scripts are present');
  assert.ok(a < b, 'voice.js comes first');
});

test('the window has no inline scripts or styles (CSP script-src self, style-src self)', () => {
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/);
  assert.doesNotMatch(html, /<style[\s>]/);
  assert.doesNotMatch(html, /\sstyle="/);
});

test('attachVoiceChat: фраза в чат, ожидание, ответ модели в handleManagerReply', () => {
  const cbs = {};
  const hub = { voice: { onModelText: (cb) => { cbs.text = cb; }, onModelReply: (cb) => { cbs.reply = cb; } } };
  const calls = { addMsg: [], setSendBusy: [], handleManagerReply: [], stopWait: 0 };
  const ui = {
    label: 'голос',
    addMsg: (kind, text) => calls.addMsg.push([kind, text]),
    waitLine: () => () => { calls.stopWait += 1; },
    setSendBusy: (v) => calls.setSendBusy.push(v),
    handleManagerReply: (res) => calls.handleManagerReply.push(res),
  };
  VoiceUi.attachVoiceChat(hub, ui);
  cbs.text({ text: 'открой блокнот' });
  assert.deepStrictEqual(calls.addMsg[0][0], 'user');
  assert.ok(calls.addMsg[0][1].includes('голос') && calls.addMsg[0][1].includes('открой блокнот'));
  assert.deepStrictEqual(calls.setSendBusy, [true]);
  const res = { reply: 'ok' };
  cbs.reply(res);
  assert.strictEqual(calls.stopWait, 1);
  assert.deepStrictEqual(calls.setSendBusy, [true, false]);
  assert.strictEqual(calls.handleManagerReply[0], res);
});

test('attachVoiceChat: без hub.voice.onModelText ничего не делает и не падает', () => {
  const calls = [];
  const ui = { label: 'voice', addMsg: () => calls.push('addMsg'), waitLine: () => () => {}, setSendBusy: () => calls.push('busy'), handleManagerReply: () => calls.push('reply') };
  assert.doesNotThrow(() => VoiceUi.attachVoiceChat({}, ui));
  assert.doesNotThrow(() => VoiceUi.attachVoiceChat(undefined, ui));
  assert.deepStrictEqual(calls, []);
});

test('attachVoiceChat: новая фраза до ответа гасит старое ожидание', () => {
  const cbs = {};
  const hub = { voice: { onModelText: (cb) => { cbs.text = cb; }, onModelReply: (cb) => { cbs.reply = cb; } } };
  const log = [];
  let n = 0;
  const ui = {
    label: 'голос',
    addMsg: () => {},
    waitLine: () => { const id = ++n; log.push('wait' + id); return () => log.push('stop' + id); },
    setSendBusy: () => {},
    handleManagerReply: () => {},
  };
  VoiceUi.attachVoiceChat(hub, ui);
  cbs.text({ text: 'первая' });
  cbs.text({ text: 'вторая' });
  assert.deepStrictEqual(log, ['wait1', 'stop1', 'wait2']);
  cbs.reply({ reply: 'ok' });
  assert.deepStrictEqual(log, ['wait1', 'stop1', 'wait2', 'stop2']);
});
