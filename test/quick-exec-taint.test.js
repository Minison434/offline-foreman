const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOperator } = require('../src/main/operator');
const { createQuickExec } = require('../src/main/quick/exec');
const { defaults } = require('../src/main/settings');

// Реальный createOperator с подменёнными deps; быстрые команды идут через него, как в main.js.
function setup({ tainted, confirmAnswer = false }) {
  const log = { launched: [], urls: [], asked: [] };
  const settings = { ...defaults(), confirmActions: 'risky', allowedFolders: [fs.mkdtempSync(path.join(os.tmpdir(), 'qe-'))] };
  const operator = createOperator({
    getSettings: () => settings,
    deps: {
      listApps: async () => [{ name: 'Блокнот', appId: 'NOTEPAD' }],
      launchApp: (id) => log.launched.push(id),
      openUrl: async (u) => log.urls.push(u),
      openPath: async () => '',
      confirm: async (m, d) => { log.asked.push(d); return confirmAnswer; },
      isTainted: () => tainted,
    },
  });
  operator.bindTaint(null);
  return { exec: createQuickExec({ operator, browser: () => null }), log };
}

test('taint: open_app без подтверждения не запускает программу (confirm спрошен, ответ «нет»)', async () => {
  const { exec, log } = setup({ tainted: true, confirmAnswer: false });
  const r = await exec.run({ kind: 'open', name: 'Блокнот' });
  assert.strictEqual(log.asked.length, 1);
  assert.deepStrictEqual(log.launched, []);
  // текущее поведение: operator отвечает «не разрешил», exec отдаёт handled:false (команда уходит модели)
  assert.strictEqual(r.handled, false);
  assert.strictEqual(r.ok, false);
});

test('taint: open_app с подтверждением «да» запускает программу', async () => {
  const { exec, log } = setup({ tainted: true, confirmAnswer: true });
  const r = await exec.run({ kind: 'open', name: 'Блокнот' });
  assert.strictEqual(log.asked.length, 1);
  assert.deepStrictEqual(log.launched, ['NOTEPAD']);
  assert.strictEqual(r.handled, true);
});

test('taint: open_url не открывает сайт', async () => {
  const { exec, log } = setup({ tainted: true });
  const r = await exec.run({ kind: 'site', url: 'https://example.org' });
  assert.deepStrictEqual(log.urls, []);
  assert.strictEqual(r.ok, false);
});

test('taint: site github не открывает сайт', async () => {
  const { exec, log } = setup({ tainted: true });
  const r = await exec.run({ kind: 'site', url: 'https://github.com' });
  assert.deepStrictEqual(log.urls, []);
  assert.strictEqual(r.ok, false);
});

test('taint: web_search не открывает поиск', async () => {
  const { exec, log } = setup({ tainted: true });
  const r = await exec.run({ kind: 'search', query: 'кот' });
  assert.deepStrictEqual(log.urls, []);
  assert.strictEqual(r.ok, false);
});

test('без taint: open_url и web_search открывают через deps.openUrl', async () => {
  const { exec, log } = setup({ tainted: false });
  await exec.run({ kind: 'site', url: 'https://example.org' });
  await exec.run({ kind: 'search', query: 'кот' });
  assert.strictEqual(log.urls.length, 2);
  assert.strictEqual(log.urls[0], 'https://example.org');
  assert.strictEqual(log.asked.length, 0);
});

test('без taint: open_app запускает без подтверждения', async () => {
  const { exec, log } = setup({ tainted: false });
  const r = await exec.run({ kind: 'open', name: 'Блокнот' });
  assert.deepStrictEqual(log.launched, ['NOTEPAD']);
  assert.strictEqual(log.asked.length, 0);
  assert.strictEqual(r.handled, true);
});
