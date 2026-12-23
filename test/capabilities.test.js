const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { FEATURES, statusOf, indexLines, matching, detailLines, markdownDoc } = require('../src/main/capabilities');
const { selfBlock } = require('../src/main/selfinfo');
const { SCHEMA, defaults } = require('../src/main/settings');
const { MANAGER_SYSTEM } = require('../src/main/manager');

test('registry: unique ids, complete entries, every named setting exists', () => {
  assert.strictEqual(new Set(FEATURES.map((f) => f.id)).size, FEATURES.length);
  for (const f of FEATURES) {
    assert.ok(f.title && f.what && f.how && Array.isArray(f.needs) && Array.isArray(f.keywords) && f.keywords.length, f.id);
    for (const k of f.needs) assert.ok(SCHEMA.some((s) => s.key === k), `${f.id} needs unknown setting ${k}`);
  }
  for (const id of ['chat', 'plan', 'tests', 'data', 'operator', 'webread', 'skills', 'memory', 'models', 'board', 'critic', 'protection']) assert.ok(FEATURES.some((f) => f.id === id), id);
});

test('status follows the live switches and names where to change them', () => {
  const data = FEATURES.find((f) => f.id === 'data');
  assert.match(statusOf(data, { allowDataRun: false }), /^OFF: switch on "Run data scripts" \(Запускать скрипты для данных\) on the Protection \(Защита\) tab/);
  assert.strictEqual(statusOf(data, { allowDataRun: true }), 'on');
  assert.strictEqual(statusOf(FEATURES.find((f) => f.id === 'chat'), {}), 'always on');
  assert.match(statusOf(FEATURES.find((f) => f.id === 'webread'), { webSearchEnabled: false }), /^OFF: switch on "Allow web research/);
  assert.strictEqual(statusOf(FEATURES.find((f) => f.id === 'webread'), { webSearchEnabled: true }), 'on');
  assert.ok(indexLines(defaults()).length === FEATURES.length);
});

test('a question finds its features; reading web pages points to the web research switch', () => {
  assert.ok(matching('Умеешь читать страницы в интернете?').some((f) => f.id === 'webread'));
  assert.ok(matching('Как включить тесты для кода?').some((f) => f.id === 'tests'));
  assert.ok(matching('какие скилы у тебя есть').some((f) => f.id === 'skills'));
  assert.deepStrictEqual(matching('hello'), []);
  const d = detailLines('Умеешь читать страницы в интернете?', defaults()).join('\n');
  assert.match(d, /OFF: switch on "Allow web research/);
  assert.match(d, /How:/);
});

test('the block for the manager has the index, the details of the question, and stays compact', () => {
  const info = { models: [], loaded: [], gpu: null, settings: { ...defaults(), allowDataRun: false }, runnable: ['javascript'] };
  const plain = selfBlock(info, {}, [], '');
  assert.match(plain, /Features \(each with its state/);
  assert.doesNotMatch(plain, /Details for this question/);
  const asked = selfBlock(info, {}, [], 'как посчитать данные из таблицы скриптом?');
  assert.match(asked, /Details for this question[\s\S]*Data interpreter[\s\S]*OFF: switch on "Run data scripts" \(Запускать/);
  assert.ok(plain.length < 6520, `block is ${plain.length} characters`);
});

test('the manager is told to answer about itself only from the block and never to invent', () => {
  assert.match(MANAGER_SYSTEM, /ONLY from the ABOUT THE HUB block/);
  assert.match(MANAGER_SYSTEM, /Never invent features, settings or buttons/);
});

test('docs/FEATURES.md is current (run: node tools/make-features-doc.js)', () => {
  const file = path.join(__dirname, '..', 'docs', 'FEATURES.md');
  assert.ok(fs.existsSync(file), 'docs/FEATURES.md is missing');
  assert.strictEqual(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim(), markdownDoc().trim());
});

test('tasks start by themselves by default; the confirmation switch is described honestly', () => {
  const spec = SCHEMA.find((s) => s.key === 'confirmToolCalls');
  assert.strictEqual(spec.default, false);
  assert.match(spec.title, /Ask before running each task/);
  assert.match(spec.description, /Dangerous things have their own switches/);
  assert.strictEqual(defaults().confirmToolCalls, false);
});
