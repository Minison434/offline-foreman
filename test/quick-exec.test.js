const test = require('node:test');
const assert = require('node:assert');
const { createQuickExec } = require('../src/main/quick/exec');

// Подменённый operator: пишет вызовы, отвечает по карте (по имени инструмента) или ok:true.
function fakeOperator(replies = {}) {
  const calls = [];
  return {
    calls,
    async execute(name, args) {
      calls.push({ name, args });
      const r = replies[name];
      if (r instanceof Error) throw r;
      return r || { ok: true, result: 'done' };
    },
  };
}

// Подменённый браузер: счётчики вызовов.
function fakeBrowser() {
  const log = [];
  return {
    log,
    scroll(dir) { log.push(['scroll', dir]); },
    newTab() { log.push(['newTab']); },
    back() { log.push(['back']); },
  };
}

const make = ({ op = fakeOperator(), b = fakeBrowser() } = {}) => ({
  exec: createQuickExec({ operator: op, browser: () => b }),
  op,
  b,
});

test('open: известная программа по алиасу открывает через open_app', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'open', name: 'блокнот', app: 'notepad' });
  assert.deepStrictEqual(op.calls, [{ name: 'open_app', args: { name: 'notepad' } }]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.reply, 'Открыл notepad.');
});

test('open: калькулятор по алиасу', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'open', name: 'калькулятор', app: 'calculator' });
  assert.deepStrictEqual(op.calls[0].args, { name: 'calculator' });
  assert.strictEqual(r.handled, true);
});

test('open: explorer по алиасу', async () => {
  const { exec, op } = make();
  await exec.run({ kind: 'open', name: 'проводник', app: 'explorer' });
  assert.deepStrictEqual(op.calls[0].args, { name: 'file explorer' });
});

test('open: браузер по алиасу', async () => {
  const { exec, op } = make();
  await exec.run({ kind: 'open', name: 'хром', app: 'browser' });
  assert.deepStrictEqual(op.calls[0].args, { name: 'chrome' });
});

test('open: без алиаса берётся name как есть', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'open', name: 'paint', app: null });
  assert.deepStrictEqual(op.calls[0].args, { name: 'paint' });
  assert.strictEqual(r.reply, 'Открыл paint.');
});

test('open: неизвестная программа (ok:false) — отдать модели', async () => {
  const { exec } = make({ op: fakeOperator({ open_app: { ok: false, result: 'no' } }) });
  const r = await exec.run({ kind: 'open', name: 'xyzzy', app: null });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.handled, false);
});

test('close: закрытие программ не умеем — handled:false, operator не вызван', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'close', name: 'блокнот', app: 'notepad' });
  assert.strictEqual(r.handled, false);
  assert.strictEqual(op.calls.length, 0);
});

test('site с url: open_url', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'site', url: 'https://example.com' });
  assert.deepStrictEqual(op.calls, [{ name: 'open_url', args: { url: 'https://example.com' } }]);
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.ok, true);
});

test('site без url — handled:false, operator не вызван', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'site', name: 'ютуб' });
  assert.strictEqual(r.handled, false);
  assert.strictEqual(op.calls.length, 0);
});

test('site: open_url вернул ok:false — handled с ответом', async () => {
  const { exec } = make({ op: fakeOperator({ open_url: { ok: false, result: 'bad' } }) });
  const r = await exec.run({ kind: 'site', url: 'https://example.com' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.handled, true);
});

test('search: web_search с запросом', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'search', query: 'погода в Киеве' });
  assert.deepStrictEqual(op.calls, [{ name: 'web_search', args: { query: 'погода в Киеве' } }]);
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.ok, true);
  assert.match(r.reply, /погода в Киеве/);
});

test('search: web_search вернул ok:false — handled с ответом', async () => {
  const { exec } = make({ op: fakeOperator({ web_search: { ok: false, result: 'x' } }) });
  const r = await exec.run({ kind: 'search', query: 'котики' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.handled, true);
});

test('scroll вниз ×3: b.scroll вызван 3 раза с down', async () => {
  const { exec, b } = make();
  const r = await exec.run({ kind: 'scroll', dir: 'down', amount: 3 });
  assert.deepStrictEqual(b.log, [['scroll', 'down'], ['scroll', 'down'], ['scroll', 'down']]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.handled, true);
});

test('scroll вверх ×2: b.scroll вызван 2 раза с up', async () => {
  const { exec, b } = make();
  await exec.run({ kind: 'scroll', dir: 'up', amount: 2 });
  assert.deepStrictEqual(b.log, [['scroll', 'up'], ['scroll', 'up']]);
});

test('scroll без amount — один раз', async () => {
  const { exec, b } = make();
  await exec.run({ kind: 'scroll', dir: 'down' });
  assert.strictEqual(b.log.length, 1);
});

test('scroll amount больше 10 — не больше 10 вызовов', async () => {
  const { exec, b } = make();
  await exec.run({ kind: 'scroll', dir: 'down', amount: 50 });
  assert.strictEqual(b.log.length, 10);
});

test('scroll: браузер выключен (null) — «Браузер OfflineForeman выключен.»', async () => {
  const exec = createQuickExec({ operator: fakeOperator(), browser: () => null });
  const r = await exec.run({ kind: 'scroll', dir: 'down', amount: 2 });
  assert.deepStrictEqual(r, { ok: false, handled: true, reply: 'Браузер OfflineForeman выключен.' });
});

test('repeat: повторяет прокрутку по dir и amount', async () => {
  const { exec, b } = make();
  const r = await exec.run({ kind: 'repeat', dir: 'up', amount: 2 });
  assert.deepStrictEqual(b.log, [['scroll', 'up'], ['scroll', 'up']]);
  assert.strictEqual(r.handled, true);
});

test('repeat: браузер выключен — «Браузер OfflineForeman выключен.»', async () => {
  const exec = createQuickExec({ operator: fakeOperator(), browser: () => null });
  const r = await exec.run({ kind: 'repeat', dir: 'down', amount: 1 });
  assert.strictEqual(r.reply, 'Браузер OfflineForeman выключен.');
  assert.strictEqual(r.handled, true);
});

test('back: b.back() вызван', async () => {
  const { exec, b } = make();
  const r = await exec.run({ kind: 'back' });
  assert.deepStrictEqual(b.log, [['back']]);
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.ok, true);
});

test('back: браузер выключен — «Браузер OfflineForeman выключен.»', async () => {
  const exec = createQuickExec({ operator: fakeOperator(), browser: () => null });
  const r = await exec.run({ kind: 'back' });
  assert.strictEqual(r.reply, 'Браузер OfflineForeman выключен.');
});

test('newtab: b.newTab() вызван', async () => {
  const { exec, b } = make();
  const r = await exec.run({ kind: 'newtab' });
  assert.deepStrictEqual(b.log, [['newTab']]);
  assert.strictEqual(r.handled, true);
});

test('newtab: браузер выключен — «Браузер OfflineForeman выключен.»', async () => {
  const exec = createQuickExec({ operator: fakeOperator(), browser: () => null });
  const r = await exec.run({ kind: 'newtab' });
  assert.strictEqual(r.reply, 'Браузер OfflineForeman выключен.');
});

test('исключение в operator — «Не получилось: <message>», не бросает', async () => {
  const { exec } = make({ op: fakeOperator({ open_app: new Error('boom') }) });
  const r = await exec.run({ kind: 'open', name: 'блокнот', app: 'notepad' });
  assert.deepStrictEqual(r, { ok: false, handled: true, reply: 'Не получилось: boom' });
});

test('исключение в браузере — «Не получилось: <message>»', async () => {
  const b = { scroll() { throw new Error('dead page'); }, newTab() {}, back() {} };
  const exec = createQuickExec({ operator: fakeOperator(), browser: () => b });
  const r = await exec.run({ kind: 'scroll', dir: 'down', amount: 1 });
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reply, 'Не получилось: dead page');
});

test('исключение в browser() — «Не получилось: <message>»', async () => {
  const exec = createQuickExec({ operator: fakeOperator(), browser: () => { throw new Error('no browser api'); } });
  const r = await exec.run({ kind: 'back' });
  assert.strictEqual(r.reply, 'Не получилось: no browser api');
});

test('неизвестный kind — handled:false', async () => {
  const { exec, op } = make();
  const r = await exec.run({ kind: 'weather' });
  assert.strictEqual(r.handled, false);
  assert.strictEqual(op.calls.length, 0);
});

test('пустой intent — handled:false', async () => {
  const { exec } = make();
  assert.strictEqual((await exec.run(null)).handled, false);
  assert.strictEqual((await exec.run(undefined)).handled, false);
});

test('run всегда возвращает поля ok, reply, handled', async () => {
  const { exec } = make();
  const r = await exec.run({ kind: 'back' });
  assert.deepStrictEqual(Object.keys(r).sort(), ['handled', 'ok', 'reply']);
});

test('open: reply по-русски для успеха', async () => {
  const { exec } = make();
  const r = await exec.run({ kind: 'open', name: 'telegram', app: 'telegram' });
  assert.match(r.reply, /^Открыл /);
});

test('search: operator получает только query, без лишних полей', async () => {
  const { exec, op } = make();
  await exec.run({ kind: 'search', query: 'тест' });
  assert.deepStrictEqual(Object.keys(op.calls[0].args), ['query']);
});

test('scroll: вызов operator не происходит', async () => {
  const { exec, op } = make();
  await exec.run({ kind: 'scroll', dir: 'down', amount: 1 });
  assert.strictEqual(op.calls.length, 0);
});
