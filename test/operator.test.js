const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOperator, toolDefinitions } = require('../src/main/operator');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { validateTask } = require('../src/main/manager');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
function op(over = {}, confirmAnswer = true) {
  const root = tmp();
  const log = { launched: [], urls: [], opened: [], asked: [] };
  const settings = { ...defaults(), allowFileRead: true, allowedFolders: [root], ...over };
  const o = createOperator({
    getSettings: () => settings,
    deps: {
      listApps: async () => [{ name: 'Блокнот', appId: 'NOTEPAD' }, { name: 'Telegram Desktop', appId: 'TG' }, { name: 'Google Chrome', appId: 'CHROME' }],
      launchApp: (id) => log.launched.push(id),
      openUrl: async (u) => log.urls.push(u),
      openPath: async (p) => { log.opened.push(p); return ''; },
      confirm: async (m, d) => { log.asked.push(d); return confirmAnswer; },
    },
  });
  return { o, root, log, settings };
}

test('tool definitions are valid for tool calling', () => {
  const defs = toolDefinitions();
  assert.ok(defs.length >= 7);
  for (const d of defs) assert.ok(d.type === 'function' && d.function.name && d.function.parameters.type === 'object');
});

test('programs open by name, alias or part of the name; unknown names are reported', async () => {
  const { o, log } = op();
  assert.strictEqual((await o.run('open_app', { name: 'notepad' })).ok, true);
  assert.strictEqual((await o.run('open_app', { name: 'Telegram' })).ok, true);
  assert.strictEqual((await o.run('open_app', { name: 'chrome' })).ok, true);
  assert.deepStrictEqual(log.launched, ['NOTEPAD', 'TG', 'CHROME']);
  const miss = await o.run('open_app', { name: 'Photoshop' });
  assert.strictEqual(miss.ok, false);
  assert.match(miss.result, /list_apps/);
  assert.match((await o.run('list_apps', { filter: 'tele' })).result, /Telegram Desktop/);
});

test('only web addresses open in the browser; search uses the chosen engine', async () => {
  assert.strictEqual(defaults().searchEngine, 'google');
  const { o, log, settings } = op({ searchEngine: 'duckduckgo' });
  assert.strictEqual((await o.run('open_url', { url: 'https://example.org/page' })).ok, true);
  for (const bad of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'ms-settings:', 'C:\Windows']) assert.strictEqual((await o.run('open_url', { url: bad })).ok, false, bad);
  await o.run('web_search', { query: 'погода Київ' });
  settings.searchEngine = 'google';
  await o.run('web_search', { query: 'a b' });
  assert.deepStrictEqual(log.urls, ['https://example.org/page', 'https://duckduckgo.com/?q=%D0%BF%D0%BE%D0%B3%D0%BE%D0%B4%D0%B0%20%D0%9A%D0%B8%D1%97%D0%B2', 'https://www.google.com/search?q=a%20b']);
});

test('files: found and read inside the allowed folders only', async () => {
  const { o, root, settings } = op();
  fs.mkdirSync(path.join(root, 'docs', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'Business plan 2026.txt'), 'revenue 100');
  fs.writeFileSync(path.join(root, 'docs', 'node_modules', 'business plan.txt'), 'skip me');
  fs.writeFileSync(path.join(root, 'photo.bin'), Buffer.from([1, 0, 2]));
  const found = await o.run('find_files', { query: 'business PLAN' });
  assert.match(found.result, /Business plan 2026\.txt/);
  assert.doesNotMatch(found.result, /node_modules/);
  assert.strictEqual((await o.run('read_file', { path: path.join(root, 'docs', 'Business plan 2026.txt') })).result, 'revenue 100');
  assert.strictEqual((await o.run('read_file', { path: path.join(root, '..', 'elsewhere.txt') })).ok, false);
  assert.strictEqual((await o.run('read_file', { path: path.join(root, 'docs', '..', '..', 'x.txt') })).ok, false);
  assert.match((await o.run('read_file', { path: path.join(root, 'photo.bin') })).result, /not a text file/);
  settings.allowFileRead = false;
  assert.match((await o.run('find_files', { query: 'plan' })).result, /off in the protection settings/);
});

test('opening: documents open without a question, programs and scripts ask, "all" asks every time', async () => {
  const { o, root, log } = op({}, false);
  const doc = path.join(root, 'a.pdf');
  const exe = path.join(root, 'setup.exe');
  fs.writeFileSync(doc, 'x');
  fs.writeFileSync(exe, 'x');
  assert.strictEqual((await o.run('open_path', { path: doc })).ok, true);
  const r = await o.run('open_path', { path: exe });
  assert.deepStrictEqual([r.ok, log.opened.includes(exe), log.asked.includes(exe)], [false, false, true]);
  const all = op({ confirmActions: 'all' }, false);
  assert.strictEqual((await all.o.run('open_app', { name: 'notepad' })).ok, false);
  assert.strictEqual(all.log.launched.length, 0);
});

test('engine: the operator role calls tools step by step and reports; off in the settings it says so', async () => {
  const task = validateTask({ title: 'Open notepad', role: 'operator', goal: 'Open Notepad for the person', inputs: [], constraints: [], acceptance: [], output_format: 'short report' });
  assert.strictEqual(task.role, 'operator');
  const { o, log } = op();
  const seen = [];
  let step = 0;
  const mk = (settings) => createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, ...settings }),
    dataDir: tmp(),
    operator: o,
    chat: async (req) => {
      seen.push(req);
      step += 1;
      if (step === 1) return { content: '', toolCalls: [{ function: { name: 'open_app', arguments: { name: 'notepad' } } }] };
      return { content: 'Opened Notepad.' };
    },
  });
  const events = [];
  await mk({ allowComputerActions: true }).run(task, (e) => events.push(e));
  assert.deepStrictEqual(log.launched, ['NOTEPAD']);
  assert.ok(seen[0].tools && seen[0].tools.some((x) => x.function.name === 'open_app'));
  assert.strictEqual(seen[1].messages.at(-1).role, 'tool');
  const done = events.at(-1);
  assert.deepStrictEqual([done.type, done.content, done.verified], ['done', 'Opened Notepad.', true]);
  assert.ok(events.some((e) => e.type === 'action' && e.name === 'open_app'));
  const off = [];
  await mk({ allowComputerActions: false }).run(task, (e) => off.push(e));
  assert.match(off.at(-1).message, /acting on the computer is off/);
});

test('file search folds Russian and Ukrainian spellings together', async () => {
  const { o, root } = op();
  fs.writeFileSync(path.join(root, 'Бізнес-план_2026.xlsx'), 'x');
  assert.match((await o.run('find_files', { query: 'бизнес план' })).result, /Бізнес-план_2026\.xlsx/);
  assert.match((await o.run('find_files', { query: 'бізнес-план' })).result, /Бізнес-план_2026\.xlsx/);
});

test('open_app finds a Store program by its list name, Russian alias and AppID tail', async () => {
  const storeId = 'TelegramMessengerLLP.TelegramDesktop_t4vj0pshhgkwm!Telegram.TelegramDesktop.Store';
  const log = { launched: [] };
  const settings = { ...defaults(), allowFileRead: true, allowedFolders: [tmp()] };
  const o = createOperator({
    getSettings: () => settings,
    deps: {
      listApps: async () => [{ name: 'Telegram Desktop', appId: storeId }],
      launchApp: (id) => log.launched.push(id),
      openUrl: async () => {},
      openPath: async () => '',
      confirm: async () => true,
    },
  });
  assert.strictEqual((await o.run('open_app', { name: 'телеграм' })).ok, true);
  assert.strictEqual((await o.run('open_app', { name: 'Telegram' })).ok, true);
  assert.deepStrictEqual(log.launched, [storeId, storeId]);
});

test('open_app does not launch anything for a program that is not in the list', async () => {
  const all = op();
  const r = await all.o.run('open_app', { name: 'Photoshop' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(all.log.launched.length, 0);
});

test('open_app does not launch anything for a name with shell substitution characters', async () => {
  const all = op();
  const r = await all.o.run('open_app', { name: 'x & calc' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(all.log.launched.length, 0);
});
