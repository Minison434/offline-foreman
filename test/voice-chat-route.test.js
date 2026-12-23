const test = require('node:test');
const assert = require('node:assert');
const { createChatRoute } = require('../src/main/voice/chat-route');
const { createMatcher } = require('../src/main/quick/match');
const { assess, parseConfirmReply } = require('../src/main/voice/risk');
const WAKE = require('../src/main/voice/wake-words.json');

// Подменённые deps: счётчики вызовов, фиксированное время, подтверждение по умолчанию false.
function make({ confirmAnswer = false, execReply = { ok: true, handled: true, reply: 'Открыл notepad.' } } = {}) {
  const calls = { exec: [], confirm: [], cancel: 0, log: [] };
  let clock = 1000;
  const exec = {
    async run(intent) { calls.exec.push(intent); return typeof execReply === 'function' ? execReply(intent) : execReply; },
  };
  const route = createChatRoute({
    wakeWords: WAKE,
    matcher: createMatcher({ now: () => clock }),
    exec,
    assess,
    parseConfirmReply,
    confirm: async (message, detail) => { calls.confirm.push({ message, detail }); return confirmAnswer; },
    cancelConfirms: () => { calls.cancel++; },
    log: (e) => calls.log.push(e),
    now: () => clock,
  });
  return { route, calls, tick: (ms) => { clock += ms; } };
}

test('нет слова активации — route none', async () => {
  const { route, calls } = make();
  assert.deepStrictEqual(await route.handle('открой блокнот'), { route: 'none' });
  assert.strictEqual(calls.exec.length, 0);
  assert.strictEqual(calls.log.length, 0);
});

test('пустая строка — route none', async () => {
  const { route } = make();
  assert.strictEqual((await route.handle('')).route, 'none');
});

test('не строка (null) — route none', async () => {
  const { route } = make();
  assert.strictEqual((await route.handle(null)).route, 'none');
});

test('обычная фраза про модель (notWake) — route none', async () => {
  const { route } = make();
  assert.strictEqual((await route.handle('модель создана')).route, 'none');
});

test('слово без команды — «Слушаю.»', async () => {
  const { route } = make();
  const r = await route.handle('Джарвис');
  assert.strictEqual(r.route, 'quick');
  assert.strictEqual(r.reply, 'Слушаю.');
});

test('слово с запятой и пробелами без команды — «Слушаю.»', async () => {
  const { route } = make();
  const r = await route.handle('Джарвис,  ');
  assert.strictEqual(r.reply, 'Слушаю.');
});

test('«Слушаю.» не вызывает exec и не логируется как модель', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис');
  assert.strictEqual(calls.exec.length, 0);
  assert.strictEqual(calls.log[0].route, 'quick');
});

test('«Джарвис, открой блокнот» — quick без вызова модели', async () => {
  const { route, calls } = make();
  const r = await route.handle('Джарвис, открой блокнот');
  assert.strictEqual(r.route, 'quick');
  assert.strictEqual(r.reply, 'Открыл notepad.');
  assert.strictEqual(calls.exec.length, 1);
  assert.strictEqual(calls.exec[0].kind, 'open');
});

test('вариант слова активации (жарвис) тоже работает', async () => {
  const { route } = make();
  const r = await route.handle('жарвис открой блокнот');
  assert.strictEqual(r.route, 'quick');
});

test('jarvis по-английски тоже работает', async () => {
  const { route } = make();
  const r = await route.handle('Jarvis, open notepad');
  assert.strictEqual(r.route, 'quick');
});

test('не совпало с командой — model с text=rest', async () => {
  const { route, calls } = make();
  const r = await route.handle('Джарвис, сколько будет дважды два');
  assert.strictEqual(r.route, 'model');
  assert.strictEqual(r.text, 'сколько будет дважды два');
  assert.strictEqual(calls.exec.length, 0);
});

test('model: text без лишних знаков препинания в начале', async () => {
  const { route } = make();
  const r = await route.handle('Джарвис, — расскажи анекдот');
  assert.strictEqual(r.route, 'model');
  assert.strictEqual(r.text, 'расскажи анекдот');
});

test('exec вернул handled:false — model с text=rest', async () => {
  const { route, calls } = make({ execReply: { ok: false, handled: false, reply: '' } });
  const r = await route.handle('Джарвис, открой xyzzy');
  assert.strictEqual(r.route, 'model');
  assert.strictEqual(r.text, 'открой xyzzy');
  assert.strictEqual(calls.log[0].route, 'model');
});

test('опасная команда «открой оплату» — confirm вызван, без подтверждения exec не вызван', async () => {
  const { route, calls } = make({ confirmAnswer: false });
  const r = await route.handle('Джарвис, открой оплату');
  assert.strictEqual(calls.confirm.length, 1);
  assert.strictEqual(calls.confirm[0].message, 'Голосовая команда требует подтверждения. Выполнить?');
  assert.strictEqual(calls.confirm[0].detail, 'открой оплату');
  assert.strictEqual(r.route, 'quick');
  assert.strictEqual(r.reply, 'Отменено.');
  assert.strictEqual(calls.exec.length, 0);
});

test('опасная команда, confirm=true — выполнено', async () => {
  const { route, calls } = make({ confirmAnswer: true });
  const r = await route.handle('Джарвис, открой оплату');
  assert.strictEqual(calls.confirm.length, 1);
  assert.strictEqual(calls.exec.length, 1);
  assert.strictEqual(r.route, 'quick');
  assert.strictEqual(r.reply, 'Открыл notepad.');
});

test('безопасная команда не вызывает confirm', async () => {
  const { route, calls } = make({ confirmAnswer: false });
  await route.handle('Джарвис, открой блокнот');
  assert.strictEqual(calls.confirm.length, 0);
});

test('опасная команда, confirm=false — log route quick с intent open', async () => {
  const { route, calls } = make({ confirmAnswer: false });
  await route.handle('Джарвис, открой оплату');
  assert.strictEqual(calls.log.length, 1);
  assert.strictEqual(calls.log[0].route, 'quick');
  assert.strictEqual(calls.log[0].intent, 'open');
});

test('«Джарвис, нет» — cancelConfirms вызван, reply «Отменил.»', async () => {
  const { route, calls } = make();
  const r = await route.handle('Джарвис, нет');
  assert.strictEqual(calls.cancel, 1);
  assert.strictEqual(r.route, 'quick');
  assert.strictEqual(r.reply, 'Отменил.');
  assert.strictEqual(calls.exec.length, 0);
});

test('«Джарвис, отмена» — cancelConfirms вызван', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис, отмена');
  assert.strictEqual(calls.cancel, 1);
});

test('«Джарвис, стоп» — cancelConfirms вызван', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис, стоп');
  assert.strictEqual(calls.cancel, 1);
});

test('«Джарвис, no» — cancelConfirms вызван', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис, no');
  assert.strictEqual(calls.cancel, 1);
});

test('отказ не вызывает confirm и exec', async () => {
  const { route, calls } = make({ confirmAnswer: true });
  await route.handle('Джарвис, нет');
  assert.strictEqual(calls.confirm.length, 0);
  assert.strictEqual(calls.exec.length, 0);
});

test('отказ логируется quick', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис, нет');
  assert.strictEqual(calls.log[0].route, 'quick');
  assert.strictEqual(calls.log[0].intent, null);
});

test('«Джарвис, да» не подтверждает опасную команду: confirm вызван, ответ голоса не учтён', async () => {
  const { route, calls } = make({ confirmAnswer: false });
  const r = await route.handle('Джарвис, да');
  assert.strictEqual(calls.cancel, 0);
  assert.strictEqual(calls.exec.length, 0);
  assert.strictEqual(r.route, 'model');
  assert.strictEqual(r.text, 'да');
});

test('«Джарвис, да, открой оплату» — команды нет (слово «да» мешает), уходит модели, confirm не вызван', async () => {
  const { route, calls } = make({ confirmAnswer: true });
  const r = await route.handle('Джарвис, да, открой оплату');
  assert.strictEqual(r.route, 'model');
  assert.strictEqual(r.text, 'да, открой оплату');
  assert.strictEqual(calls.confirm.length, 0);
  assert.strictEqual(calls.exec.length, 0);
});

test('«Джарвис, ок» — не подтверждение, model', async () => {
  const { route, calls } = make();
  const r = await route.handle('Джарвис, ок');
  assert.strictEqual(calls.confirm.length, 0);
  assert.strictEqual(r.route, 'model');
});

test('ответ «да» в опасной команде не вызывает exec без кнопки', async () => {
  const { route, calls } = make({ confirmAnswer: false });
  await route.handle('Джарвис, удали файл да');
  assert.strictEqual(calls.exec.length, 0);
});

test('log получает route, text, intent, at и ms для quick', async () => {
  const { route, calls, tick } = make();
  const r = await route.handle('Джарвис, открой блокнот');
  assert.strictEqual(calls.log.length, 1);
  const e = calls.log[0];
  assert.strictEqual(e.route, 'quick');
  assert.strictEqual(e.text, 'открой блокнот');
  assert.strictEqual(e.intent, 'open');
  assert.strictEqual(typeof e.ms, 'number');
  assert.strictEqual(typeof e.at, 'string');
  assert.strictEqual(r.ms, e.ms);
  tick(0);
});

test('log для model: route model, intent null', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис, расскажи что-нибудь');
  assert.strictEqual(calls.log[0].route, 'model');
  assert.strictEqual(calls.log[0].intent, null);
  assert.strictEqual(calls.log[0].text, 'расскажи что-нибудь');
});

test('log ms считает задержку: exec растянул время', async () => {
  let clock = 0;
  const log = [];
  const route = createChatRoute({
    wakeWords: WAKE,
    matcher: createMatcher({ now: () => clock }),
    exec: { async run() { clock += 250; return { ok: true, handled: true, reply: 'ok' }; } },
    assess,
    parseConfirmReply,
    confirm: async () => false,
    log: (e) => log.push(e),
    now: () => clock,
  });
  await route.handle('Джарвис, открой блокнот');
  assert.strictEqual(log[0].ms, 250);
});

test('log не вызывается для route none', async () => {
  const { route, calls } = make();
  await route.handle('просто текст');
  assert.strictEqual(calls.log.length, 0);
});

test('сбой log не ломает маршрут', async () => {
  const route = createChatRoute({
    wakeWords: WAKE,
    matcher: createMatcher(),
    exec: { async run() { return { ok: true, handled: true, reply: 'Открыл notepad.' }; } },
    assess,
    parseConfirmReply,
    confirm: async () => false,
    log: () => { throw new Error('disk full'); },
  });
  const r = await route.handle('Джарвис, открой блокнот');
  assert.strictEqual(r.route, 'quick');
});

test('cancelConfirms по умолчанию — no-op, отказ всё равно отвечает «Отменил.»', async () => {
  const route = createChatRoute({
    wakeWords: WAKE,
    matcher: createMatcher(),
    exec: { async run() { throw new Error('not called'); } },
    assess,
    parseConfirmReply,
    confirm: async () => false,
  });
  const r = await route.handle('Джарвис, нет');
  assert.strictEqual(r.reply, 'Отменил.');
});

test('слово активации в середине фразы не срабатывает', async () => {
  const { route } = make();
  assert.strictEqual((await route.handle('скажи джарвис привет')).route, 'none');
});

test('«Эй, Джарвис, открой блокнот» — вводное «эй» пропускается', async () => {
  const { route } = make();
  const r = await route.handle('Эй, Джарвис, открой блокнот');
  assert.strictEqual(r.route, 'quick');
});

test('«Джарвис, открой блокнот» с опасной фразой в хвосте «пожалуйста» — confirm по rest', async () => {
  const { route, calls } = make({ confirmAnswer: false });
  await route.handle('Джарвис, открой оплату пожалуйста');
  assert.strictEqual(calls.confirm[0].detail, 'открой оплату пожалуйста');
});

test('quick: ms есть в ответе', async () => {
  const { route } = make();
  const r = await route.handle('Джарвис, назад');
  assert.strictEqual(typeof r.ms, 'number');
});

test('model: ms есть в ответе', async () => {
  const { route } = make();
  const r = await route.handle('Джарвис, как дела');
  assert.strictEqual(typeof r.ms, 'number');
});

test('none: ровно { route: "none" }', async () => {
  const { route } = make();
  assert.deepStrictEqual(await route.handle('без слова'), { route: 'none' });
});

test('exec получает intent из matcher (kind search)', async () => {
  const { route, calls } = make({ execReply: { ok: true, handled: true, reply: 'Ищу: котики.' } });
  const r = await route.handle('Джарвис, найди в интернете котики');
  assert.strictEqual(calls.exec[0].kind, 'search');
  assert.strictEqual(r.reply, 'Ищу: котики.');
});

test('exec получает intent scroll для «прокрути вниз 3»', async () => {
  const { route, calls } = make({ execReply: { ok: true, handled: true, reply: 'Прокрутил вниз.' } });
  await route.handle('Джарвис, прокрути вниз 3 страницы');
  assert.strictEqual(calls.exec[0].kind, 'scroll');
  assert.strictEqual(calls.exec[0].amount, 3);
});

test('close — exec вызван, а при handled:false уходит модели', async () => {
  const { route, calls } = make({ execReply: { ok: false, handled: false, reply: '' } });
  const r = await route.handle('Джарвис, закрой блокнот');
  assert.strictEqual(calls.exec[0].kind, 'close');
  assert.strictEqual(r.route, 'model');
});

test('несколько вызовов подряд: каждый лог отдельный', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис');
  await route.handle('Джарвис, открой блокнот');
  await route.handle('Джарвис, нет');
  assert.strictEqual(calls.log.length, 3);
});

test('пустой rest после подтверждения — не вызывает confirm', async () => {
  const { route, calls } = make();
  await route.handle('Джарвис');
  assert.strictEqual(calls.confirm.length, 0);
});

test('нет слова, но опасная фраза — route none, confirm не вызван', async () => {
  const { route, calls } = make();
  const r = await route.handle('открой оплату');
  assert.strictEqual(r.route, 'none');
  assert.strictEqual(calls.confirm.length, 0);
});

test('опасная фраза без совпадения команды — model, confirm не вызван', async () => {
  const { route, calls } = make();
  const r = await route.handle('Джарвис, удали все файлы из папки');
  assert.strictEqual(r.route, 'model');
  assert.strictEqual(calls.confirm.length, 0);
});

// routeChat: голосовой маршрут включается только настройкой voiceEnabled === true.
const { routeChat } = require('../src/main/voice/chat-route');

test('routeChat: voiceEnabled выключен — route.handle не вызывается даже для «Джарвис, открой блокнот»', async () => {
  const { route, calls } = make();
  const handle = route.handle;
  let asked = 0;
  const spy = { handle: async (t) => { asked++; return handle(t); } };
  const r = await routeChat({ enabled: false, route: spy, text: 'Джарвис, открой блокнот' });
  assert.deepStrictEqual(r, { route: 'none' });
  assert.strictEqual(asked, 0);
  assert.strictEqual(calls.exec.length, 0);
});

test('routeChat: enabled не === true (undefined, «true», 1) — как выключено', async () => {
  for (const enabled of [undefined, 'true', 1]) {
    let asked = 0;
    const spy = { handle: async () => { asked++; return { route: 'quick' }; } };
    assert.deepStrictEqual(await routeChat({ enabled, route: spy, text: 'Джарвис, открой блокнот' }), { route: 'none' });
    assert.strictEqual(asked, 0, String(enabled));
  }
});

test('routeChat: voiceEnabled включен — route.handle вызван, команда выполнена', async () => {
  const { route, calls } = make();
  const r = await routeChat({ enabled: true, route, text: 'Джарвис, открой блокнот' });
  assert.strictEqual(r.route, 'quick');
  assert.strictEqual(r.reply, 'Открыл notepad.');
  assert.strictEqual(calls.exec.length, 1);
});

// noWake: слово активации не ищется, вся фраза — команда.
test('noWake: «открой блокнот» без слова — команда выполняется', async () => {
  const { route, calls } = make();
  const r = await route.handle('открой блокнот', { noWake: true });
  assert.strictEqual(r.route, 'quick');
  assert.strictEqual(r.reply, 'Открыл notepad.');
  assert.strictEqual(calls.exec.length, 1);
});

test('noWake: пустая фраза — route none', async () => {
  const { route, calls } = make();
  assert.deepStrictEqual(await route.handle('   ', { noWake: true }), { route: 'none' });
  assert.strictEqual(calls.log.length, 0);
});

test('noWake: фраза, не подошедшая под команду, уходит в model целиком', async () => {
  const { route } = make();
  const r = await route.handle('  расскажи анекдот  ', { noWake: true });
  assert.deepStrictEqual(r.route, 'model');
  assert.strictEqual(r.text, 'расскажи анекдот');
});

test('noWake: слово активации без noWake в тексте не срезается и не мешает', async () => {
  const { route } = make();
  const r = await route.handle('Джарвис, расскажи', { noWake: true });
  assert.strictEqual(r.route, 'model');
  assert.strictEqual(r.text, 'Джарвис, расскажи');
});
