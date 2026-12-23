// Raw network errors are shown as a plain sentence; other texts are kept as they are.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ErrText = require('../src/renderer/errtext');

const dir = path.join(__dirname, '..', 'src', 'renderer');
/** The translator t of the window, loaded from i18n.js in the given language. */
function translator(lang) {
  const store = { 'hub.lang': lang };
  const ctx = {
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    navigator: { language: lang === 'ru' ? 'ru-RU' : 'en-US' },
    document: { documentElement: {}, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  return vm.runInContext(fs.readFileSync(path.join(dir, 'i18n.js'), 'utf8') + '\n;I18N', ctx).t;
}

test('a network failure of the model becomes the plain sentence in both languages', () => {
  assert.strictEqual(ErrText.friendlyError('fetch failed', translator('ru')), 'Модель не отвечает: сервер Strata/Ollama выключен');
  assert.strictEqual(ErrText.friendlyError('connect ECONNREFUSED 127.0.0.1:11434', translator('en')), 'Model not responding: the Strata/Ollama server is off');
  assert.strictEqual(ErrText.friendlyError('read ECONNRESET', translator('en')), 'Model not responding: the Strata/Ollama server is off');
  assert.strictEqual(ErrText.friendlyError('getaddrinfo ENOTFOUND localhost', translator('ru')), 'Модель не отвечает: сервер Strata/Ollama выключен');
});

test('a mission report that ends with a network failure is shown in plain words', () => {
  const report = 'Исправь ошибку EISDIR : failed - fetch failed. Steps: 7.';
  assert.strictEqual(ErrText.friendlyError(report, translator('ru')), 'Модель не отвечает: сервер Strata/Ollama выключен');
});

test('other texts come back unchanged, and an empty value gives an empty text', () => {
  const tr = translator('ru');
  assert.strictEqual(ErrText.friendlyError('tests are red: 2 failed', tr), 'tests are red: 2 failed');
  assert.strictEqual(ErrText.friendlyError('Миссия остановлена', tr), 'Миссия остановлена');
  assert.strictEqual(ErrText.friendlyError(undefined, tr), '');
  assert.strictEqual(ErrText.friendlyError(null, tr), '');
});
