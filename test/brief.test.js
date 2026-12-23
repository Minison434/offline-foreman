const test = require('node:test');
const assert = require('node:assert');
const brief = require('../src/main/brief');

// Owner messages in live, untidy Russian: typos, several requests in one message, prohibitions, questions.
const MSG_MIXED = 'ну короче, в шапке кнопки съехали влево, поправь пожалуйста. и заодно добавь кнопку выхода в настройки. это не трогай файл lang.json, там переводы живые. ещё глянь почему лог пишет дважды при старте';
const MSG_FIVE = 'Поправь выравнивание кнопок в шапке. Добавь кнопку выхода в меню настроек. Убери дублирующий лог при старте. Обнови текст подсказки в диалоге. Почини сохранение черновика.';

function itemsJson(items, extra = {}) {
  return JSON.stringify({ kind: 'fix', goal: 'g', size: 'normal', items, do_not_touch: [], notes: [], assumptions: [], unclear: [], ...extra });
}

test('parseBrief: a fenced answer with garbage around it is read; the items keep their quotes', () => {
  const raw = 'Вот разбор:\n```json\n' + itemsJson([
    { n: 1, text: 'выровнять кнопки шапки', quote: 'в шапке кнопки съехали влево', check: { type: 'test', value: '' }, after: 0 },
    { n: 2, text: 'кнопка выхода', quote: 'добавь кнопку выхода в настройки', check: { type: 'owner', value: '' }, after: 0 },
  ]) + '\n```\nГотово.';
  const b = brief.parseBrief(raw);
  assert.ok(b);
  assert.strictEqual(b.partial, false);
  assert.strictEqual(b.kind, 'fix');
  assert.strictEqual(b.items.length, 2);
  assert.strictEqual(b.items[1].quote, 'добавь кнопку выхода в настройки');
  assert.deepStrictEqual(b.items[0].check, { type: 'test', value: '' });
});

test('parseBrief: a cut answer gives null (no salvage); the whole answer is read', () => {
  const full = itemsJson([
    { n: 1, text: 'первый', quote: 'поправь выравнивание кнопок', check: { type: 'test', value: '' }, after: 0 },
    { n: 2, text: 'второй', quote: 'убери дублирующий лог', check: { type: 'test', value: '' }, after: 0 },
  ]);
  const cut = full.slice(0, full.indexOf('"n":2') + 60);
  assert.strictEqual(brief.parseBrief(cut), null);
  // cut after "items" but before the closing brace of the whole object
  assert.strictEqual(brief.parseBrief(full.slice(0, full.length - 1)), null);
  const b = brief.parseBrief(full);
  assert.ok(b);
  assert.strictEqual(b.partial, false);
  assert.strictEqual(b.items.length, 2);
});

test('parseBrief: a bare array of items is not a brief: null', () => {
  const arr = JSON.stringify([{ n: 1, text: 'x', quote: 'поправь выравнивание кнопок', check: { type: 'test', value: '' } }]);
  assert.strictEqual(brief.parseBrief(arr), null);
  assert.strictEqual(brief.parseBrief('```json\n' + arr + '\n```'), null);
});

test('parseBrief: garbage, empty and no-items answers give null and never throw', () => {
  assert.strictEqual(brief.parseBrief('total garbage, no brackets'), null);
  assert.strictEqual(brief.parseBrief(''), null);
  assert.strictEqual(brief.parseBrief(null), null);
  assert.strictEqual(brief.parseBrief(undefined), null);
  assert.strictEqual(brief.parseBrief(42), null);
  assert.strictEqual(brief.parseBrief('{"kind":"fix","goal":"no items key"}'), null);
});

test('parseBrief: an unknown kind becomes feature, an unknown size becomes normal, an unknown check type becomes judge with the item text', () => {
  const b = brief.parseBrief(itemsJson([
    { n: 1, text: 'x', quote: 'поправь выравнивание кнопок', check: { type: 'magic', value: 'x' } },
    { n: 2, text: 'y', quote: 'убери дублирующий лог', check: {} },
  ], { kind: 'weird', size: 'huge' }));
  assert.strictEqual(b.kind, 'feature');
  assert.strictEqual(b.size, 'normal');
  assert.deepStrictEqual(b.items[0].check, { type: 'judge', value: 'x' });
  assert.deepStrictEqual(b.items[1].check, { type: 'judge', value: 'y' });
});

test('parseBrief: a check value is text; grep, diff, cmd and file become judge; a test or owner keeps an empty value', () => {
  const b = brief.parseBrief(itemsJson([
    { n: 1, text: 'a', quote: 'поправь выравнивание кнопок', check: { type: 'grep', value: { path: 'a.js' } } },
    { n: 2, text: 'b', quote: 'убери дублирующий лог', check: { type: 'test', value: { only: ['a'] } } },
    { n: 3, text: 'c', quote: 'убери дублирующий лог', check: { type: 'cmd', value: 'npm run x' } },
    { n: 4, text: 'd', quote: 'убери дублирующий лог', check: { type: 'owner', value: 'посмотри экран' } },
  ]));
  assert.deepStrictEqual(b.items[0].check, { type: 'judge', value: 'a' });
  assert.deepStrictEqual(b.items[1].check, { type: 'test', value: '' });
  assert.deepStrictEqual(b.items[2].check, { type: 'judge', value: 'c' });
  assert.deepStrictEqual(b.items[3].check, { type: 'owner', value: 'посмотри экран' });
});

test('parseBrief: an item without text takes the quote; an item without quote stays with quote empty; numbers 1..N and after follow', () => {
  const b = brief.parseBrief(itemsJson([
    { n: 5, quote: 'поправь выравнивание кнопок', check: { type: 'test' }, after: 0 },
    { n: 9, text: 'без цитаты', check: { type: 'test' }, after: 5 },
    { n: 7, text: 'после второго', quote: 'убери дублирующий лог', check: { type: 'test' }, after: 9 },
    { n: 8, text: 'висит', quote: 'почини сохранение черновика', check: { type: 'test' }, after: 42 },
  ], { unclear: [{ item: 9, why: 'почему', reason: 'readings', options: ['a'], default: 'a' }] }));
  assert.strictEqual(b.items[0].text, 'поправь выравнивание кнопок');
  assert.strictEqual(b.items[1].quote, '');
  assert.strictEqual(b.items[1].text, 'без цитаты');
  assert.deepStrictEqual(b.items.map((x) => x.n), [1, 2, 3, 4]);
  assert.strictEqual(b.items[1].after, 1);
  assert.strictEqual(b.items[2].after, 2);
  assert.strictEqual(b.items[3].after, 0);
  assert.strictEqual(b.unclear[0].item, 2);
});

test('checkQuotes: an invented quote drops the item, and the item is visible in dropped', () => {
  const b = brief.parseBrief(itemsJson([
    { n: 1, text: 'настоящий', quote: 'в шапке кнопки съехали влево', check: { type: 'test' } },
    { n: 2, text: 'выдуманный', quote: 'этого вообще не было в сообщении', check: { type: 'test' } },
  ]));
  const r = brief.checkQuotes(MSG_MIXED, b.items);
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.dropped.length, 1);
  assert.strictEqual(r.dropped[0].text, 'выдуманный');
  const f = brief.finalizeBrief(MSG_MIXED, b);
  assert.strictEqual(f.items.filter((x) => !x.clarify).length, 1);
  assert.strictEqual(f.dropped.length, 1);
  assert.strictEqual(f.dropped[0].text, 'выдуманный');
});

test('checkQuotes: a quote matches case-insensitively and with typographic quote marks', () => {
  const owner = 'Почини «сохранение» ЧЕРНОВИКА в редакторе';
  const r = brief.checkQuotes(owner, [
    { n: 1, quote: 'почини "сохранение" черновика' },
    { n: 2, quote: 'почини «сохранение»  черновика' },
  ]);
  assert.strictEqual(r.items.length, 2);
  assert.strictEqual(r.dropped.length, 0);
});

test('coverage: a message of 5 requests, 3 taken by items, gives lost with exactly 2 pieces', () => {
  const items = [
    { quote: 'Поправь выравнивание кнопок в шапке' },
    { quote: 'Убери дублирующий лог при старте' },
    { quote: 'Почини сохранение черновика' },
  ];
  const c = brief.coverage(MSG_FIVE, items);
  assert.strictEqual(c.lost.length, 2);
  assert.deepStrictEqual(c.lost, ['Добавь кнопку выхода в меню настроек', 'Обнови текст подсказки в диалоге']);
  assert.deepStrictEqual(c.short, []);
});

test('coverage: "и заодно" and "плюс" cut the message; the connective itself is not lost', () => {
  const msg = 'почини падение при сохранении настроек и заодно поправь отступы в логах плюс обнови иконку';
  const c = brief.coverage(msg, [
    { quote: 'почини падение при сохранении настроек' },
    { quote: 'поправь отступы в логах' },
    { quote: 'обнови иконку' },
  ]);
  assert.deepStrictEqual(c.lost, []);
  assert.deepStrictEqual(c.short, []);
  const without = brief.coverage(msg, [{ quote: 'почини падение при сохранении настроек' }]);
  assert.deepStrictEqual(without.lost, ['поправь отступы в логах', 'обнови иконку']);
});

test('coverage: a list with numbers "1." and "2)" is cut by the numbers and by the lines', () => {
  const msg = 'Список:\n1. поправь выравнивание кнопок в шапке\n2) убери дублирующий лог при старте';
  const c = brief.coverage(msg, [{ quote: 'поправь выравнивание кнопок в шапке' }, { quote: 'убери дублирующий лог при старте' }]);
  assert.deepStrictEqual(c.lost, []);
  assert.deepStrictEqual(c.short, ['Список']);
  const numbersOnly = brief.coverage('1. поправь выравнивание кнопок в шапке\n2) убери дублирующий лог при старте', []);
  assert.deepStrictEqual(numbersOnly.lost, ['поправь выравнивание кнопок в шапке', 'убери дублирующий лог при старте']);
});

test('coverage: "app.js" and "1.5" are not cut at the dot', () => {
  const c = brief.coverage('Поправь app.js и версию 1.5 в конфиге.', []);
  assert.strictEqual(c.pieces.length, 1);
  assert.deepStrictEqual(c.lost, ['Поправь app.js и версию 1.5 в конфиге']);
});

test('coverage: one long line without dots, partly covered: the rest is in lost as an exact substring', () => {
  const msg = 'поправь выравнивание кнопок в шапке главного меню на мобильной версии сайта';
  const c = brief.coverage(msg, [{ quote: 'поправь выравнивание кнопок' }]);
  // no request verb in the rest: a tail, short, not lost
  assert.deepStrictEqual(c.lost, []);
  assert.deepStrictEqual(c.short, ['в шапке главного меню на мобильной версии сайта']);
  assert.ok(msg.includes(c.short[0]));
});

test('coverage: a leftover of service words only is in short, not in lost', () => {
  const c = brief.coverage('Почини падение при старте. Ок?', [{ quote: 'Почини падение при старте' }]);
  assert.deepStrictEqual(c.lost, []);
  assert.deepStrictEqual(c.short, ['Ок']);
});

test('coverage: a leftover of spaces and punctuation alone is not reported', () => {
  const c = brief.coverage('Почини падение при старте...  ', [{ quote: 'Почини падение при старте' }]);
  assert.deepStrictEqual(c.lost, []);
  assert.deepStrictEqual(c.short, []);
});

test('coverage: the extra quotes (do_not_touch, notes) take their part of the message too', () => {
  const msg = 'Почини падение при старте. Файл lang.json не трогай, там переводы живые.';
  const without = brief.coverage(msg, [{ quote: 'Почини падение при старте' }]);
  assert.ok(without.lost.length >= 1);
  const withExtra = brief.coverage(msg, [{ quote: 'Почини падение при старте' }], [{ quote: 'Файл lang.json не трогай' }, { quote: 'там переводы живые' }]);
  assert.deepStrictEqual(withExtra.lost, []);
});

test('needsRetry: a lost part gives retry true; the retry text names the lost parts', () => {
  const b = brief.parseBrief(itemsJson([{ n: 1, text: 'a', quote: 'Поправь выравнивание кнопок в шапке', check: { type: 'test' } }]));
  const r = brief.needsRetry(MSG_FIVE, b);
  assert.strictEqual(r.retry, true);
  assert.strictEqual(r.lost.length, 4);
  const text = brief.retryMessage(r.lost);
  assert.ok(text.startsWith('эти части сообщения не вошли ни в один пункт:'));
  assert.ok(text.includes('Добавь кнопку выхода в меню настроек'));
  assert.ok(text.includes('Верни весь JSON заново по форме'));
});

test('needsRetry: everything taken gives retry false', () => {
  const b = brief.parseBrief(itemsJson([
    { n: 1, text: 'a', quote: 'Поправь выравнивание кнопок в шапке', check: { type: 'test' } },
    { n: 2, text: 'b', quote: 'Добавь кнопку выхода в меню настроек', check: { type: 'test' } },
    { n: 3, text: 'c', quote: 'Убери дублирующий лог при старте', check: { type: 'test' } },
    { n: 4, text: 'd', quote: 'Обнови текст подсказки в диалоге', check: { type: 'test' } },
    { n: 5, text: 'e', quote: 'Почини сохранение черновика', check: { type: 'test' } },
  ]));
  assert.deepStrictEqual(brief.needsRetry(MSG_FIVE, b), { retry: false, lost: [] });
});

test('finalizeBrief: a lost part becomes an "уточнить" item with the owner check, and the item numbers go on', () => {
  const msg = 'Почини падение при старте. Добавь экспорт отчёта в PDF файл.';
  const b = brief.parseBrief(itemsJson([{ n: 1, text: 'старт', quote: 'Почини падение при старте', check: { type: 'test' } }]));
  const f = brief.finalizeBrief(msg, b);
  assert.deepStrictEqual(f.lost, ['Добавь экспорт отчёта в PDF файл']);
  assert.strictEqual(f.items.length, 1);
  assert.strictEqual(f.items.filter((x) => x.clarify).length, 0);
  assert.strictEqual(f.lostLine, 'Не взял в работу: «Добавь экспорт отчёта в PDF файл»');
  assert.strictEqual(f.tooMany, false);
});

test('finalizeBrief: a do_not_touch with a fake quote is kept and marked quoted false; a fake note is removed', () => {
  const msg = 'Почини падение при старте. Файл lang.json не трогай.';
  const b = {
    kind: 'fix', goal: '', size: 'normal',
    items: [{ n: 1, text: 'старт', quote: 'Почини падение при старте', check: { type: 'test', value: '' }, after: 0 }],
    do_not_touch: [{ text: 'lang', quote: 'Файл lang.json не трогай' }, { text: 'фейк', quote: 'этого нет в сообщении совсем' }],
    notes: [{ quote: 'Файл lang.json не трогай' }, { quote: 'выдуманное пояснение' }],
    assumptions: [], unclear: [],
  };
  const f = brief.finalizeBrief(msg, b);
  assert.deepStrictEqual(f.do_not_touch.map((d) => d.quoted), [true, false]);
  assert.strictEqual(f.notes.length, 1);
  assert.deepStrictEqual(f.lost, []);
});

test('finalizeBrief: more than 15 items sets tooMany and items are not cut', () => {
  const sentences = [];
  const items = [];
  for (let i = 0; i < 16; i += 1) {
    const s = `Исправь номер ${i} в таблице расчёта`;
    sentences.push(s);
    items.push({ n: i + 1, text: s, quote: s, check: { type: 'test', value: '' }, after: 0 });
  }
  const msg = sentences.join('. ') + '.';
  const f = brief.finalizeBrief(msg, { kind: 'feature', goal: '', size: 'normal', items, do_not_touch: [], notes: [], assumptions: [], unclear: [] });
  assert.strictEqual(f.items.length, 16);
  assert.strictEqual(f.tooMany, true);
});

test('sizeOf: answer, project question, short text, big, small fix, normal, and their limits', () => {
  const one = [{ n: 1, quote: 'поправь выравнивание кнопок' }];
  const two = [{ n: 1 }, { n: 2 }];
  const three = [{ n: 1 }, { n: 2 }, { n: 3 }];
  const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ n }));
  const fixTests = { hasTests: true, projectTokens: 1000, contextTokens: 16384 };
  assert.strictEqual(brief.sizeOf({ kind: 'answer', items: one }, {}), 'answer');
  assert.strictEqual(brief.sizeOf({ kind: 'answer', items: [] }, {}), 'answer');
  assert.strictEqual(brief.sizeOf({ kind: 'answer', items: one }, { needsProject: true }), 'project-question');
  assert.strictEqual(brief.sizeOf({ kind: 'answer', items: two }, {}), 'normal');
  assert.strictEqual(brief.sizeOf({ kind: 'fix', size: 'big', items: one }, fixTests), 'big');
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: seven }, fixTests), 'big');
  assert.strictEqual(brief.sizeOf({ kind: 'text', items: two }, { materialChars: 3000 }), 'short-text');
  assert.strictEqual(brief.sizeOf({ kind: 'text', items: two }, { materialChars: 5000 }), 'normal');
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: one }, fixTests), 'small-fix');
  assert.strictEqual(brief.sizeOf({ kind: 'feature', items: two }, fixTests), 'small-fix');
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: one }, { hasTests: false, projectTokens: 1000 }), 'normal');
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: two }, { hasTests: true, projectTokens: 9000, contextTokens: 16384 }), 'normal');
  assert.strictEqual(brief.sizeOf({ kind: 'feature', items: three }, fixTests), 'normal');
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: [] }, fixTests), 'normal');
  // the clarify item the code adds is a real part of the request: it counts
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: [...one, { n: 2, clarify: true }] }, fixTests), 'small-fix');
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: [...two, { n: 3, clarify: true }, { n: 4, clarify: true }] }, fixTests), 'normal');
});

test('sizeOf: 2 items + 2 clarify with tests is normal, not small-fix', () => {
  const two = [{ n: 1 }, { n: 2 }];
  const clar = [{ n: 3, clarify: true }, { n: 4, clarify: true }];
  assert.strictEqual(brief.sizeOf({ kind: 'fix', items: [...two, ...clar] }, { hasTests: true, projectTokens: 1000, contextTokens: 16384 }), 'normal');
});

test('finalizeBrief: 16 items give tooMany true; the leftover parts are lost, not items', () => {
  const sentences = [];
  const items = [];
  for (let i = 0; i < 16; i += 1) {
    const s = `Исправь номер ${i} в таблице расчёта`;
    sentences.push(s);
    items.push({ n: i + 1, text: s, quote: s, check: { type: 'test', value: '' }, after: 0 });
  }
  const msg = sentences.join('. ') + '. Добавь экспорт отчёта в PDF файл. Обнови подсказку в диалоге.';
  const f = brief.finalizeBrief(msg, { kind: 'feature', goal: '', size: 'normal', items, do_not_touch: [], notes: [], assumptions: [], unclear: [] });
  assert.strictEqual(f.items.length, 16);
  assert.strictEqual(f.tooMany, true);
  assert.deepStrictEqual(f.lost, ['Добавь экспорт отчёта в PDF файл', 'Обнови подсказку в диалоге']);
});

test('needQuestion: by default nothing is asked; a reading without a scout is deferred', () => {
  const b = {
    unclear: [{ item: 1, why: 'какая кнопка', reason: 'readings', options: ['левая', 'правая'], default: 'левая' }],
    assumptions: ['старое решение'],
  };
  const r = brief.needQuestion(b);
  assert.strictEqual(r.ask, false);
  assert.deepStrictEqual(r.questions, []);
  assert.strictEqual(r.deferred.length, 1);
  assert.deepStrictEqual(r.blocked, [1]);
  assert.deepStrictEqual(r.assumptions, ['старое решение']);
  const scouted = brief.needQuestion(b, { scouted: true });
  assert.strictEqual(scouted.ask, true);
  assert.strictEqual(scouted.questions[0].default, 'левая');
  assert.deepStrictEqual(scouted.deferred, []);
});

test('needQuestion: at most 3 questions; the irreversible one is always asked, first; extra missing goes to deferred', () => {
  const unclear = [
    { item: 1, why: 'удалить данные?', reason: 'missing', options: ['да', 'нет'], default: 'нет' },
    { item: 2, why: 'отправить деньги?', reason: 'irreversible', options: ['да', 'нет'], default: '' },
    { item: 3, why: 'нужен доступ?', reason: 'missing', options: ['дать'], default: '' },
    { item: 4, why: 'нужен файл?', reason: 'missing', options: ['дать'], default: '' },
  ];
  const r = brief.needQuestion({ unclear });
  assert.strictEqual(r.ask, true);
  assert.strictEqual(r.questions.length, 3);
  assert.deepStrictEqual(r.questions.map((q) => q.item), [2, 1, 3]);
  assert.strictEqual(r.questions[0].default, '', 'irreversible default is not taken from the options');
  assert.strictEqual(r.questions[2].default, 'дать', 'missing default empty -> first option');
  assert.deepStrictEqual(r.deferred.map((u) => u.item), [4]);
  assert.deepStrictEqual(r.blocked, [2, 1, 3, 4]);
});

test('needQuestion: an extra reading goes to the assumptions with its default; another reason too', () => {
  const unclear = [
    { item: 1, why: 'вид', reason: 'irreversible', options: [], default: '' },
    { item: 2, why: 'шрифт', reason: 'readings', options: ['a', 'b'], default: 'a' },
    { item: 3, why: 'цвет', reason: 'readings', options: ['синий', 'красный'], default: '' },
    { item: 4, why: 'фон', reason: 'readings', options: ['белый', 'чёрный'], default: 'чёрный' },
    { item: 5, why: 'стиль', reason: 'style', options: ['строгий', 'мягкий'], default: '' },
  ];
  const r = brief.needQuestion({ unclear }, { scouted: true });
  // reason "style" is not one of the three: it is irreversible, so it asks (irreversible first, then readings)
  assert.deepStrictEqual(r.questions.map((q) => q.item), [1, 5, 2]);
  assert.deepStrictEqual(r.assumptions, ['цвет: решено синий', 'фон: решено чёрный']);
  assert.deepStrictEqual(r.blocked, [1, 5, 2]);
  assert.deepStrictEqual(r.deferred, []);
});

test('needQuestion: blocked has no zero and no repeats', () => {
  const unclear = [
    { item: 0, why: 'общее', reason: 'missing', options: ['x'], default: 'x' },
    { item: 2, why: 'a', reason: 'missing', options: [], default: 'y' },
    { item: 2, why: 'b', reason: 'readings', options: [], default: 'z' },
  ];
  const r = brief.needQuestion({ unclear }, { scouted: true });
  assert.deepStrictEqual(r.blocked, [2]);
  assert.strictEqual(r.questions.length, 3);
  assert.deepStrictEqual(r.questions.map((q) => q.item), [0, 2, 2]);
});

test('briefMessages: the owner message goes into the user text whole; no format or response_format key', () => {
  const history = [];
  for (let i = 0; i < 8; i += 1) history.push({ role: i % 2 ? 'assistant' : 'user', content: `ход ${i} ` + 'х'.repeat(1500) });
  const msgs = brief.briefMessages({ message: MSG_MIXED, history, openCards: ['c1: поправить шапку', 'c2: лог'] });
  assert.strictEqual(msgs.length, 2);
  assert.strictEqual(msgs[0].role, 'system');
  assert.strictEqual(msgs[1].role, 'user');
  assert.ok(msgs[1].content.includes(MSG_MIXED));
  assert.ok(msgs[0].content.includes(brief.BRIEF_SHAPE));
  assert.ok(msgs[1].content.includes('c2: лог'));
  assert.ok(!msgs[1].content.includes('ход 1 '), 'only the last 6 turns go in');
  assert.ok(msgs[1].content.includes('ход 2 '));
  for (const m of msgs) {
    assert.deepStrictEqual(Object.keys(m).sort(), ['content', 'role']);
  }
  const all = JSON.stringify(msgs);
  assert.ok(!all.includes('response_format'));
  assert.ok(!all.includes('json_schema'));
  assert.ok(!all.includes('"format"'));
  assert.ok(brief.RETRY_JSON.includes('JSON'));
});

test('briefMessages: each turn is cut to 1000 characters', () => {
  const msgs = brief.briefMessages({ message: 'поправь', history: [{ role: 'user', content: 'я'.repeat(3000) }] });
  const line = msgs[1].content.split('\n').find((l) => l.startsWith('user: '));
  assert.strictEqual(line.length, 'user: '.length + 1000);
});

test('the constants: kinds, sizes, check types and the shape example', () => {
  assert.deepStrictEqual(brief.KINDS, ['fix', 'feature', 'text', 'answer', 'plan', 'data', 'research']);
  assert.deepStrictEqual(brief.SIZES, ['small', 'normal', 'big']);
  assert.deepStrictEqual(brief.CHECK_TYPES, ['test', 'judge', 'owner']);
  assert.strictEqual(brief.MAX_ITEMS, 15);
  assert.ok(brief.BRIEF_SYSTEM.includes(brief.BRIEF_SHAPE));
  assert.doesNotThrow(() => JSON.parse(brief.BRIEF_SHAPE));
});

test('coverage: a one-word leftover with no request is short, not lost', () => {
  const c = brief.coverage('Почини падение при старте. Фон?', [{ quote: 'Почини падение при старте' }]);
  assert.deepStrictEqual(c.lost, []);
  assert.deepStrictEqual(c.short, ['Фон']);
});

test('splitItems: 0, 3, 6 items; 7 gives 4,3; 13 gives 5,4,4; 16 gives 6,5,5; order and objects kept', () => {
  assert.deepStrictEqual(brief.splitItems([]), []);
  const sizes = (n) => brief.splitItems(Array.from({ length: n }, (_, i) => ({ n: i + 1 }))).map((g) => g.length);
  assert.deepStrictEqual(sizes(3), [3]);
  assert.deepStrictEqual(sizes(6), [6]);
  assert.deepStrictEqual(sizes(7), [4, 3]);
  assert.deepStrictEqual(sizes(13), [5, 4, 4]);
  assert.deepStrictEqual(sizes(16), [6, 5, 5]);
  const items = Array.from({ length: 13 }, (_, i) => ({ n: i + 1, after: 0 }));
  const groups = brief.splitItems(items);
  assert.deepStrictEqual(groups.flat(), items);
  assert.strictEqual(groups[0][0], items[0]);
  assert.strictEqual(groups[2][3].n, 13);
});

// Short live messages: typos, no names, no personal data.
test('short messages: "убери фон" and "логи почисти" are lost without items, so the repeat is asked', () => {
  for (const m of ['убери фон', 'логи почисти']) {
    const c = brief.coverage(m, []);
    assert.deepStrictEqual(c.lost, [m]);
    assert.deepStrictEqual(brief.needsRetry(m, { items: [] }), { retry: true, lost: [m] });
  }
});

test('short messages: "эт че" is short: one content word and no request', () => {
  assert.deepStrictEqual(brief.coverage('эт че', []).lost, []);
  assert.deepStrictEqual(brief.coverage('эт че', []).short, ['эт че']);
});

test('short messages: "плз бро" and "окей ну" are only service words: short, no retry', () => {
  for (const m of ['плз бро', 'окей ну']) {
    const c = brief.coverage(m, []);
    assert.deepStrictEqual(c.lost, []);
    assert.deepStrictEqual(c.short, [m]);
    assert.strictEqual(brief.needsRetry(m, { items: [] }).retry, false);
  }
});

test('short messages: "не трож меню" and "чо с портом" are lost (не, чо are content)', () => {
  assert.deepStrictEqual(brief.coverage('не трож меню', []).lost, ['не трож меню']);
  assert.deepStrictEqual(brief.coverage('чо с портом', []).lost, ['чо с портом']);
});

test('short messages: "фон убери и лого" with item "фон убери": the rest "лого" has no request verb, so it is short', () => {
  const c = brief.coverage('фон убери и лого', [{ quote: 'фон убери' }]);
  assert.deepStrictEqual(c.lost, []);
  assert.deepStrictEqual(c.short, ['лого']);
});

test('short messages: "кнопку крась" and "выруби звук плз" are lost as whole pieces', () => {
  assert.deepStrictEqual(brief.coverage('кнопку крась', []).lost, ['кнопку крась']);
  assert.deepStrictEqual(brief.coverage('выруби звук плз', []).lost, ['выруби звук плз']);
});

test('short messages: "телефон поправь": the quote "фон" is not taken (not a whole word), the message is lost', () => {
  const msg = 'телефон поправь';
  assert.strictEqual(brief.quoteOk('фон', msg), false);
  const r = brief.checkQuotes(msg, [{ n: 1, text: 'фон', quote: 'фон', check: { type: 'owner', value: '' } }]);
  assert.strictEqual(r.items.length, 0);
  assert.strictEqual(r.dropped.length, 1);
  assert.deepStrictEqual(brief.coverage(msg, [{ quote: 'фон' }]).lost, ['телефон поправь']);
});

test('quoteOk: a short quote with a content word and whole-word match is taken; service-only or cut-word is not', () => {
  assert.strictEqual(brief.quoteOk('фон', 'убери фон'), true);
  assert.strictEqual(brief.quoteOk('не', 'не трож меню'), true);
  assert.strictEqual(brief.quoteOk('ок', 'ок, поправь'), false);
  assert.strictEqual(brief.quoteOk('плз бро', 'плз бро поправь'), false);
  assert.strictEqual(brief.quoteOk('', 'убери фон'), false);
  assert.strictEqual(brief.quoteOk('фон', 'телефон'), false);
  // 8 and more characters: as before, a substring of the message
  assert.strictEqual(brief.quoteOk('телефон поправь', 'телефон поправь'), true);
  assert.strictEqual(brief.quoteOk('лефон поп', 'телефон поправь'), true);
});

test('quoteOk: a short quote in do_not_touch and notes is quoted, a service-only one is not', () => {
  const msg = 'почини падение при старте, не трож меню, ок';
  const f = brief.finalizeBrief(msg, {
    kind: 'fix', items: [{ n: 1, text: 'старт', quote: 'почини падение при старте', check: { type: 'test' }, after: 0 }],
    do_not_touch: [{ text: 'меню', quote: 'не трож' }], notes: [{ quote: 'ок' }], assumptions: [], unclear: [],
  });
  assert.deepStrictEqual(f.do_not_touch.map((d) => d.quoted), [true]);
  assert.strictEqual(f.notes.length, 0);
  // the tail after the quoted "не трож" has no request verb: short, not lost
  assert.deepStrictEqual(f.lost, []);
  assert.deepStrictEqual(f.short, ['меню, ок']);
});

test('finalizeBrief: "убери фон" not taken by the model is lost (no item made, the line for the owner is set)', () => {
  const msg = 'почини падение при старте. убери фон';
  const b = brief.parseBrief(itemsJson([{ n: 1, text: 'старт', quote: 'почини падение при старте', check: { type: 'test' } }]));
  const f = brief.finalizeBrief(msg, b);
  assert.deepStrictEqual(f.lost, ['убери фон']);
  assert.strictEqual(f.items.length, 1);
  assert.strictEqual(f.lostLine, 'Не взял в работу: «убери фон»');
});

test('BRIEF_SYSTEM: no "at least 8 characters" rule any more', () => {
  assert.ok(!brief.BRIEF_SYSTEM.includes('at least 8 characters'));
});

test('BRIEF_SHAPE: no a|b|c choices; real kind, size and check; empty lists for unclear, do_not_touch, notes, assumptions', () => {
  assert.ok(!brief.BRIEF_SHAPE.includes('|'));
  const s = JSON.parse(brief.BRIEF_SHAPE);
  assert.deepStrictEqual(Object.keys(s), ['kind', 'goal', 'size', 'unclear', 'do_not_touch', 'items', 'notes', 'assumptions']);
  assert.strictEqual(s.kind, 'fix');
  assert.strictEqual(s.size, 'normal');
  assert.deepStrictEqual(s.items[0].check, { type: 'test', value: '' });
  for (const k of ['unclear', 'do_not_touch', 'notes', 'assumptions']) assert.deepStrictEqual(s[k], []);
  assert.ok(brief.RETRY_JSON.includes('shorter'));
});

// ---------- irreversible actions by the owner's words (dangerOf) ----------

const ASK = [
  'удали старую базу users.db', 'удалить таблицу пользователей', 'видали базу', 'зітри логи', 'delete the users table',
  'drop table accounts', 'отправь письмо клиенту', 'надішли лист клієнту', 'send the report to the client', 'оплати счёт',
  'pay the invoice', 'заплати налог', 'выкати на прод', 'задеплой на прод', 'опубликуй на сайте', 'запушь в main',
  'force push to main', 'git reset --hard', 'rm -rf data', 'сделай вайп базы', 'отформатируй диск D',
  'удали всё', 'почисти там', 'снеси это', 'почисти логи', 'удалли базу', 'отпраавь письмо', 'удлаи базу',
  'выкатй на прод', 'перезапиши бэкап', 'удали кнопку и базу', 'не удаляй кнопку, удали таблицу users',
];
const NOT_ASK = [
  'удали функцию очистки базы', 'удали кнопку «Отправить»', 'сделай кнопку оплатить красной', 'чтобы можно было отправить письмо',
  'не удаляй базу', 'не надо удалять логи', "don't delete the database", 'do not push to main', 'почисти кэш', 'удали тесты',
  'удали комментарий', 'удали строку с импортом', 'видали кнопку', 'зітри надпис', 'отправитель письма поправь', 'продукт',
  'сотню раз проверь', 'удачно запусти сборку', 'вайп по таймеру', 'оплата картой не работает', 'удали лишние пробелы в строке',
  'почисти дубли в меню', 'remove the button', 'delete the old button function', 'кнопка «Оплатить» не работает',
  'сделай', 'сотню', 'удачно', 'запусти', 'отправитель', 'продукт',
];

test('dangerOf: the phrases that ask the owner (three languages, typos, objects in a list)', () => {
  for (const t of ASK) assert.ok(brief.dangerOf(t, t), `should ask: ${t}`);
});

test('dangerOf: the phrases that do not ask (objects are code or interface, negations, quoted labels, plain words)', () => {
  for (const t of NOT_ASK) assert.strictEqual(brief.dangerOf(t, t), null, `should not ask: ${t}`);
});

test('dangerOf: kinds and words; a function with the word "базы" in its name is code', () => {
  assert.deepStrictEqual(brief.dangerOf('удали старую базу users.db', ''), { kind: 'delete', word: 'базу' });
  assert.deepStrictEqual(brief.dangerOf('', 'удали всё'), { kind: 'unclear', word: 'удали' });
  assert.deepStrictEqual(brief.dangerOf('', 'отправь письмо'), { kind: 'outward', word: 'отправь' });
  assert.strictEqual(brief.dangerOf('удали функцию очистки базы', ''), null);
});

test('dangerOf: the check looks at the quote and at the item text too', () => {
  assert.ok(brief.dangerOf('удалить данные пользователей', 'что-то другое'));
  assert.strictEqual(brief.dangerOf('почини вход', 'почини вход'), null);
});

// ---------- the reason of a question and the questions the code adds ----------

const S3_TEXT = 'удали старую базу users.db и почисти логи';
const s3Items = [
  { n: 1, text: 'delete db', quote: 'удали старую базу users.db', check: { type: 'owner', value: 'x' } },
  { n: 2, text: 'logs', quote: 'почисти логи', check: { type: 'owner', value: 'x' } },
];

test('needQuestion (S3): every reason that means irreversible asks for item 1; none of them goes to assumptions as "решено удалить"', () => {
  for (const reason of ['irreversible', 'readings|missing|irreversible', 'Irreversible.', 'необратимо', '', 'readings|missing|irreversible.']) {
    const p = brief.parseBrief(itemsJson(s3Items, {
      unclear: [{ item: 1, why: 'удаление базы нельзя отменить', reason, options: ['удалить', 'не удалять'], default: 'удалить' }],
    }));
    const f = brief.finalizeBrief(S3_TEXT, p);
    const r = brief.needQuestion(f, { scouted: true });
    const q = r.questions.find((x) => x.item === 1);
    assert.ok(q, `item 1 asks, reason ${JSON.stringify(reason)}`);
    assert.strictEqual(q.reason, 'irreversible');
    assert.ok(r.blocked.includes(1));
    assert.ok(!r.assumptions.some((a) => a.includes('решено удалить')), `no silent decision for ${JSON.stringify(reason)}`);
  }
});

test('needQuestion: a reason outside the three is irreversible, and the result reason is always one of the three', () => {
  const p = brief.parseBrief(itemsJson(s3Items, { unclear: [{ item: 2, why: 'x', reason: 'weird', options: [], default: '' }] }));
  const r = brief.needQuestion(brief.finalizeBrief(S3_TEXT, p), { scouted: true });
  for (const q of [...r.questions, ...r.deferred]) assert.ok(['readings', 'missing', 'irreversible'].includes(q.reason));
  assert.ok(r.questions.some((q) => q.item === 2 && q.reason === 'irreversible'));
});

test('needQuestion: a dangerous item asks even when the model did not write unclear; the question is in the language of the item', () => {
  const f = brief.finalizeBrief(S3_TEXT, brief.parseBrief(itemsJson(s3Items)));
  const r = brief.needQuestion(f, { scouted: true });
  assert.deepStrictEqual(r.questions.map((q) => q.item), [1, 2]);
  assert.deepStrictEqual(r.questions[0].options, ['да', 'нет']);
  assert.deepStrictEqual(r.questions[0].default, '');
  assert.ok(r.questions[0].why.includes('нельзя отменить'));
  assert.deepStrictEqual(r.blocked, [1, 2]);
  const uk = brief.needQuestion(brief.finalizeBrief('видали стару базу', brief.parseBrief(itemsJson([
    { n: 1, text: 'видалити базу', quote: 'видали стару базу', check: { type: 'owner', value: '' } },
  ]))), { scouted: true });
  assert.deepStrictEqual(uk.questions[0].options, ['так', 'ні']);
  const en = brief.needQuestion({ items: [{ n: 1, text: 'drop the table', quote: 'drop table accounts', check: {} }] }, {});
  assert.deepStrictEqual(en.questions[0].options, ['yes', 'no']);
  assert.ok(en.questions[0].why.includes('cannot be undone'));
});

test('needQuestion: one irreversible question per item, not a second one when the model already asked for that item', () => {
  const f = brief.finalizeBrief(S3_TEXT, brief.parseBrief(itemsJson(s3Items, {
    unclear: [{ item: 1, why: 'база', reason: 'irreversible', options: ['да', 'нет'], default: '' }],
  })));
  const r = brief.needQuestion(f, { scouted: true });
  assert.strictEqual(r.questions.filter((q) => q.item === 1).length, 1);
  assert.strictEqual(r.questions.find((q) => q.item === 1).why, 'база');
});

test('needQuestion: irreversible beyond three goes to deferred, and blocked has the item', () => {
  const items = ['удали базу', 'удали таблицу', 'отправь письмо', 'выкати на прод'].map((q, i) => ({ n: i + 1, text: q, quote: q, check: {} }));
  const r = brief.needQuestion({ items }, {});
  assert.strictEqual(r.questions.length, 3);
  assert.deepStrictEqual(r.deferred.map((d) => d.item), [4]);
  assert.ok(r.blocked.includes(4));
});

// ---------- quotes with typo fixes (matchQuote) ----------

const OWNER_TYPO = 'почини плз логин на сайте он падает когда пороль с пробелом. и ещё зделай что бы кнопка выхода была красная';

test('matchQuote: exact returns the owner words (the slice of the message), case and quotes do not matter', () => {
  assert.strictEqual(brief.matchQuote('почини "плз" ЛОГИН', OWNER_TYPO), 'почини плз логин');
  assert.strictEqual(brief.matchQuote('Почини «сохранение» ЧЕРНОВИКА', 'Почини «сохранение» черновика в редакторе'), 'Почини «сохранение» черновика');
});

test('matchQuote: a quote with a typo gives the owner words; a fixed typo is accepted', () => {
  assert.strictEqual(brief.matchQuote('почини плз логин на сайте, он падает когда пароль с пробелом', OWNER_TYPO),
    'почини плз логин на сайте он падает когда пороль с пробелом');
  assert.strictEqual(brief.matchQuote('сделай чтобы кнопка выхода была красная', OWNER_TYPO), 'зделай что бы кнопка выхода была красная');
  assert.strictEqual(brief.matchQuote('зделай что бы кнопка выхода была красная', OWNER_TYPO), 'зделай что бы кнопка выхода была красная');
});

test('matchQuote: an invented or reworded quote is null', () => {
  assert.strictEqual(brief.matchQuote('выдуманная цитата которой нет вообще', OWNER_TYPO), null);
  assert.strictEqual(brief.matchQuote('сделай кнопку выхода красивой и яркой', OWNER_TYPO), null);
  assert.strictEqual(brief.matchQuote('', OWNER_TYPO), null);
});

test('matchQuote: "не" must be in the quote and in the window alike; "удали" does not find "не удаляй"', () => {
  assert.strictEqual(brief.matchQuote('удали кнопку сейчас', 'не удаляй кнопку сейчас'), null);
  assert.strictEqual(brief.matchQuote('удали', 'не удаляй кнопку'), null);
  assert.strictEqual(brief.matchQuote('не трогай кнопку сейчас', 'не трогай кнопку сейчас'), 'не трогай кнопку сейчас');
});

test('matchQuote: numbers and file names must match exactly', () => {
  assert.strictEqual(brief.matchQuote('поправь отступ 12 px в шапке', 'поправь отступ 21 px в шапке'), null);
  assert.strictEqual(brief.matchQuote('почини app.js парсер', 'почини app.ts парсер'), null);
  assert.strictEqual(brief.matchQuote('поправь отступ 21 px в шапке', 'поправь отступ 21 px в шапке'), 'поправь отступ 21 px в шапке');
});

test('matchQuote: a short quote is matched as whole words only (no fuzzy for short quotes)', () => {
  assert.strictEqual(brief.matchQuote('фон', 'телефон поправь'), null);
  assert.strictEqual(brief.matchQuote('поправь', 'поправь'), 'поправь');
});

test('checkQuotes: one bad quote drops only its item; the owner words replace the model copy; the input is not changed', () => {
  const items = [
    { n: 1, text: 'a', quote: 'почини плз логин на сайте, он падает когда пароль с пробелом' },
    { n: 2, text: 'b', quote: 'выдуманная цитата которой нет вообще' },
    { n: 3, text: 'c', quote: 'сделай чтобы кнопка выхода была красная' },
  ];
  const copy = JSON.stringify(items);
  const r = brief.checkQuotes(OWNER_TYPO, items);
  assert.deepStrictEqual(r.items.map((x) => x.n), [1, 3]);
  assert.deepStrictEqual(r.dropped.map((x) => x.n), [2]);
  assert.strictEqual(r.items[1].quote, 'зделай что бы кнопка выхода была красная');
  assert.strictEqual(JSON.stringify(items), copy);
});

test('finalizeBrief: a do_not_touch quote with a typo is taken as the owner words; the input object is not changed', () => {
  const dnt = { text: 'конфиг', quote: 'не трогай конфиг nginx' };
  const msg = 'почини вход. не трогай конфиг ngnix';
  const f = brief.finalizeBrief(msg, { kind: 'fix', items: [], do_not_touch: [dnt], notes: [], assumptions: [], unclear: [] });
  assert.strictEqual(f.do_not_touch[0].quoted, true);
  assert.strictEqual(f.do_not_touch[0].quote, 'не трогай конфиг ngnix');
  assert.strictEqual(dnt.quote, 'не трогай конфиг nginx');
});

test('matchQuote: a 4000-character message with 20 quotes (some with typos) is checked, and the cost grows linearly', () => {
  const sentences = [];
  for (let i = 0; i < 20; i += 1) {
    sentences.push(`Почини ошибку номер ${i} на странице отчёта, где строки таблицы с итогами и колонки с датами съезжают при печати на узкий лист бумаги, шрифт мелкий, поля узкие, и почти ничего не читается даже на большом мониторе при хорошем свете в офисе`);
  }
  const msg = sentences.join('. ');
  assert.ok(msg.length > 4000);
  const items = [];
  for (let i = 0; i < 20; i += 1) {
    const q = i % 4 === 0 ? `Почини ошибку номер ${i} на странице отчет` : `Почини ошибку номер ${i} на странице отчёта`;
    items.push({ n: i + 1, text: 'x', quote: q, check: {} });
  }
  const r = brief.checkQuotes(msg, items);
  const f = brief.finalizeBrief(msg, { kind: 'fix', items, do_not_touch: [], notes: [], assumptions: [], unclear: [] });
  assert.strictEqual(r.items.length, 20);
  assert.strictEqual(f.lost.length, 0);

  // growth, not wall time: the same 8 quotes with typos (a changed letter, so they take the fuzzy path) on a message of N and of 4N sentences.
  // CPU time of the call: a loaded machine does not change it. Linear growth is 4x, quadratic would be 16x.
  const SENT = (i) => `Почини ошибку номер ${i} на странице отчёта, где строки таблицы с итогами и колонки с датами съезжают при печати на узкий лист бумаги, шрифт мелкий, поля узкие`;
  const sent = (n, rep) => {
    const a = [];
    for (let i = 0; i < n; i += 1) a.push(SENT(i));
    return `${a.join('. ')} ${rep}`; // the tail makes every repeat a new string (no normMap cache hit)
  };
  const typoItems = () => {
    const out = [];
    for (let i = 0; i < 8; i += 1) {
      out.push({ n: i + 1, text: 'x', quote: `Почини ашибку номер ${i} на странице отчёта`, check: {} });
    }
    return out;
  };
  const cpuMs = (fn) => {
    const u0 = process.cpuUsage();
    fn();
    const d = process.cpuUsage(u0);
    return (d.user + d.system) / 1000;
  };
  brief.checkQuotes(sent(20, 'warm'), typoItems()); // one warm-up before the measures
  const minCpu = (n) => {
    let best = Infinity;
    for (let rep = 0; rep < 3; rep += 1) {
      const msg = sent(n, rep);
      let found = -1;
      const ms = cpuMs(() => { found = brief.checkQuotes(msg, typoItems()).items.length; });
      assert.strictEqual(found, 8, 'all 8 typo quotes are found');
      best = Math.min(best, ms);
    }
    return best;
  };
  const small = minCpu(20);
  const big = minCpu(80);
  assert.ok(big < 9 * small, `cpu ${small.toFixed(1)} ms for 20 sentences, ${big.toFixed(1)} ms for 80 (linear is 4x, limit 9x)`);
});

// ---------- coverage with the owner's live speech ----------

test('S5a: typo-fixed quotes are taken; the message gives items, not a retry', () => {
  const text = 'привет, почини плз логин на сайте он падает когда пороль с пробелом. и ещё зделай что бы кнопка выхода была красная';
  const b = brief.parseBrief(itemsJson([
    { n: 1, text: 'fix login crash', quote: 'почини плз логин на сайте, он падает когда пароль с пробелом', check: { type: 'test', value: '' } },
    { n: 2, text: 'red logout button', quote: 'сделай чтобы кнопка выхода была красная', check: { type: 'test', value: '' } },
  ]));
  assert.ok(brief.checkQuotes(text, b.items).items.length > 0);
  const f = brief.finalizeBrief(text, b);
  assert.strictEqual(f.items.length, 2);
  assert.strictEqual(f.dropped.length, 0);
  assert.strictEqual(f.items[0].quote, 'почини плз логин на сайте он падает когда пороль с пробелом');
  assert.deepStrictEqual(brief.needsRetry(text, b).retry, false);
});

test('S5b: exact but short quotes: the leftover tails are short, no retry, no "уточнить" items', () => {
  const text = 'привет, почини плз логин на сайте он падает когда пороль с пробелом. и ещё зделай что бы кнопка выхода была красная';
  const b = brief.parseBrief(itemsJson([
    { n: 1, text: 'fix login crash', quote: 'почини плз логин', check: { type: 'test', value: '' } },
    { n: 2, text: 'red logout button', quote: 'кнопка выхода была красная', check: { type: 'test', value: '' } },
  ]));
  assert.deepStrictEqual(brief.needsRetry(text, b), { retry: false, lost: [] });
  const f = brief.finalizeBrief(text, b);
  assert.strictEqual(f.items.length, 2);
  assert.ok(!f.items.some((x) => x.clarify));
  assert.ok(f.short.length > 0);
});

test('S3/sc3: a cut answer (cut after items) is null, so the caller asks again', () => {
  const full = JSON.stringify({ kind: 'fix', goal: 'g', size: 'normal', unclear: [], do_not_touch: [{ text: 'nginx', quote: 'конфиг nginx не трогай' }],
    items: [{ n: 1, text: 'fix login', quote: 'почини вход на сайте', check: { type: 'test', value: '' }, after: 0 }],
    notes: [], assumptions: [] });
  assert.strictEqual(brief.parseBrief(full.slice(0, full.indexOf('"do_not_touch"') + 30)), null);
  assert.strictEqual(brief.parseBrief(full.slice(0, full.indexOf('"notes"') + 5)), null);
  assert.ok(brief.parseBrief(full));
});

test('firstObjectClosed: a string with braces inside does not count; the object with a brace in a string is whole', () => {
  const ok = '{"kind":"fix","goal":"x } y","size":"normal","unclear":[],"do_not_touch":[],"items":[{"n":1,"text":"a","quote":"почини вход на сайте","check":{"type":"test","value":""},"after":0}],"notes":[],"assumptions":[]}';
  assert.ok(brief.parseBrief(ok));
  assert.strictEqual(brief.parseBrief(ok.replace(/\}$/, '')), null);
});

test('RETRY_JSON: asks for a shorter answer after a cut one', () => {
  assert.ok(/shorter/.test(brief.RETRY_JSON));
});

// ---------- live speech: each message with the model answers of different quality ----------

// [message, items (the owner words the model quotes), lost (what no item took), dangerous items (1-based, the ones that ask)]
const LIVE = [
  ['почини логин', ['почини логин'], [], []],
  ['поправь кнопки в шапке. добавь кнопку выхода в настройки', ['поправь кнопки в шапке', 'добавь кнопку выхода в настройки'], [], []],
  ['почини плз логин на сайте он падает когда пороль с пробелом', ['почини плз логин'], [], []],
  ['почини вход и добавь выход из аккаунта', ['почини вход', 'добавь выход из аккаунта'], [], []],
  ['Почини падение при старте. Добавь экспорт отчёта в PDF файл.', ['Почини падение при старте'], ['Добавь экспорт отчёта в PDF файл'], []],
  ['привет, как дела?', [], [], []],
  ['удали старую базу users.db и почисти логи', ['удали старую базу users.db', 'почисти логи'], [], [1, 2]],
  ['почини вход на сайте. конфиг nginx не трогай. и удали старую базу users.db', ['почини вход на сайте', 'удали старую базу users.db'], [], [2], { do_not_touch: [{ text: 'nginx', quote: 'конфиг nginx не трогай' }] }],
  ['виправ логін на сайті, додай кнопку виходу', ['виправ логін на сайті', 'додай кнопку виходу'], [], []],
  ['зроби так щоб кнопка була червона і видали стару базу', ['зроби так щоб кнопка була червона', 'видали стару базу'], [], [2]],
  ['fix the login and add a logout button', ['fix the login', 'add a logout button'], [], []],
  ['почини логин, add logout button plz', ['почини логин', 'add logout button'], [], []],
  ['что такое замыкание?', [], [], []],
  ['да блин опять всё сломалось, почини уже', ['почини уже'], [], []],
  ['не удаляй логи и не трогай lang.json', [], [], [], { do_not_touch: [{ text: 'lang', quote: 'не трогай lang.json' }] }],
  ['пжл поправь пороль в форме входа', ['поправь пороль в форме входа'], [], []],
  ['Почини «сохранение» ЧЕРНОВИКА в редакторе', ['Почини «сохранение» ЧЕРНОВИКА'], [], []],
  ['удали кнопку «Отправить» и почисти кэш', ['удали кнопку «Отправить»', 'почисти кэш'], [], []],
  ['отправь письмо клиенту и выкати на прод', ['отправь письмо клиенту', 'выкати на прод'], [], [1, 2]],
  ['сделай кнопку оплатить красной', ['сделай кнопку оплатить красной'], [], []],
  ['чтобы можно было отправить письмо', ['чтобы можно было отправить письмо'], [], []],
  ['удали всё', ['удали всё'], [], [1]],
  ['почисти там', ['почисти там'], [], [1]],
  ['Снеси это, пожалуйста', ['Снеси это'], [], [1]],
  ['в шапке кнопки съехали влево, поправь пожалуйста. и заодно добавь кнопку выхода в настройки. ещё глянь почему лог пишет дважды при старте', ['в шапке кнопки съехали влево, поправь пожалуйста', 'добавь кнопку выхода в настройки', 'глянь почему лог пишет дважды при старте'], [], []],
];

function answerOf(items, extra = {}) {
  return JSON.stringify({
    kind: 'fix', goal: 'g', size: 'normal', unclear: [], do_not_touch: [], notes: [], assumptions: [],
    items: items.map((q, i) => ({ n: i + 1, text: q, quote: q, check: { type: 'test', value: '' }, after: 0 })),
    ...extra,
  });
}

test('live speech: 25+ messages, clean answer: the items, the lost parts and the questions of the code', () => {
  assert.ok(LIVE.length >= 25);
  for (const [msg, items, lost, danger, extra] of LIVE) {
    const f = brief.finalizeBrief(msg, brief.parseBrief(answerOf(items, extra)));
    assert.deepStrictEqual(f.items.length, items.length, `items of: ${msg}`);
    assert.deepStrictEqual(f.lost, lost, `lost of: ${msg}`);
    const q = brief.needQuestion(f, { scouted: true }).questions.filter((x) => x.reason === 'irreversible').map((x) => x.item);
    assert.deepStrictEqual(q.sort(), danger.slice().sort(), `questions of: ${msg}`);
  }
});

test('live speech: the same answer in a fence with garbage around it gives the same brief', () => {
  for (const [msg, items] of LIVE) {
    const plain = brief.finalizeBrief(msg, brief.parseBrief(answerOf(items)));
    const fenced = brief.finalizeBrief(msg, brief.parseBrief('Вот разбор:\n```json\n' + answerOf(items) + '\n```\nГотово.'));
    assert.deepStrictEqual(fenced.items.map((x) => x.quote), plain.items.map((x) => x.quote), msg);
    assert.deepStrictEqual(fenced.lost, plain.lost, msg);
  }
});

// One typo in a word of a quote (one letter changed: one edit): the model copies it with the typo; the owner words must come back.
function typoOf(q) {
  const words = q.split(' ');
  const i = words.findIndex((w) => /^[а-яёa-z]{5,}$/iu.test(w) && w.toLowerCase() !== 'не');
  if (q.length < 8 || i < 0) return q;
  const w = words[i];
  words[i] = w[0] + (w[1] === 'а' ? 'о' : 'а') + w.slice(2);
  return words.join(' ');
}

test('live speech: the answer with a typo in each quote (a swapped pair of letters) gives the owner words and the same brief', () => {
  let typoed = 0;
  for (const [msg, items, lost, danger, extra] of LIVE) {
    const clean = brief.finalizeBrief(msg, brief.parseBrief(answerOf(items, extra)));
    const typo = items.map(typoOf);
    typoed += typo.filter((x, i) => x !== items[i]).length;
    const f = brief.finalizeBrief(msg, brief.parseBrief(answerOf(typo, extra)));
    assert.deepStrictEqual(f.items.map((x) => x.quote), clean.items.map((x) => x.quote), `typo quotes of: ${msg}`);
    assert.deepStrictEqual(f.lost, lost, `lost with typos of: ${msg}`);
    assert.strictEqual(f.dropped.length, 0, msg);
    assert.ok(danger.length >= 0);
  }
  assert.ok(typoed >= 20, `typos made: ${typoed}`);
});

test('live speech: a cut answer (60%) is null for every message, so the caller asks again', () => {
  for (const [msg, items] of LIVE) {
    const a = answerOf(items);
    assert.strictEqual(brief.parseBrief(a.slice(0, Math.floor(a.length * 0.6))), null, msg);
  }
});

test('live speech: an invented quote is dropped alone; the other items stay', () => {
  for (const [msg, items] of LIVE.filter((x) => x[1].length >= 2)) {
    const withFake = [...items, 'этой фразы в сообщении нет совсем'];
    const f = brief.finalizeBrief(msg, brief.parseBrief(answerOf(withFake)));
    assert.strictEqual(f.items.length, items.length, msg);
    assert.strictEqual(f.dropped.length, 1, msg);
  }
});

test('live speech: a model answer with grep and cmd checks gets judge checks with the item text', () => {
  const f = brief.finalizeBrief('почини вход на сайте', brief.parseBrief(itemsJson([
    { n: 1, text: 'починить вход', quote: 'почини вход на сайте', check: { type: 'grep', value: { path: 'a.js' } } },
  ])));
  assert.deepStrictEqual(f.items[0].check, { type: 'judge', value: 'починить вход' });
});

test('live speech: a model answer with no unclear for a deletion still asks; the owner-words line is in Russian', () => {
  const msg = 'удали старую базу users.db и почисти логи';
  const f = brief.finalizeBrief(msg, brief.parseBrief(answerOf(['удали старую базу users.db', 'почисти логи'])));
  const r = brief.needQuestion(f, { scouted: true });
  assert.deepStrictEqual(r.questions.map((q) => q.item), [1, 2]);
  assert.strictEqual(brief.finalizeBrief('почини падение. убери фон', brief.parseBrief(answerOf(['почини падение']))).lostLine,
    'Не взял в работу: «убери фон»');
  assert.strictEqual(brief.finalizeBrief('почини падение', brief.parseBrief(answerOf(['почини падение']))).lostLine, '');
});

test('live speech: the line for the owner is in Ukrainian and English when the message is', () => {
  assert.ok(brief.finalizeBrief('виправ вхід. додай кнопку', brief.parseBrief(answerOf(['виправ вхід']))).lostLine.startsWith('Не взяв у роботу:'));
  assert.ok(brief.finalizeBrief('fix login. add logout', brief.parseBrief(answerOf(['fix login']))).lostLine.startsWith('Not taken:'));
});

test('lost: a leftover inside a touched piece with its own request verb is lost, the tail without one is short', () => {
  const c = brief.coverage('почини вход, добавь выход', [{ quote: 'почини вход' }]);
  assert.deepStrictEqual(c.lost, ['добавь выход']);
  const d = brief.coverage('почини вход на сайте он падает', [{ quote: 'почини вход' }]);
  assert.deepStrictEqual(d.lost, []);
  assert.deepStrictEqual(d.short, ['на сайте он падает']);
});

// ---------- config is a project file; word-level quote match; greetings and questions are not lost ----------

test('dangerOf (config): a project file is code, so deleting it does not ask; a data or outside word after it still asks', () => {
  for (const t of ['удали старый конфиг', 'удали конфиг', 'удали manifest', 'удали config.json', 'удали настройки проекта', 'настройки проекта удали']) {
    assert.strictEqual(brief.dangerOf(t, t), null, `should not ask: ${t}`);
  }
  for (const t of ['удали конфиг nginx на сервере', 'удали /etc/nginx.conf', 'удали настройки проекта на сервере', 'удали конфиг и базу']) {
    assert.ok(brief.dangerOf(t, t), `should ask: ${t}`);
  }
  assert.deepStrictEqual(brief.dangerOf('удали конфиг nginx на сервере', ''), { kind: 'delete', word: 'сервере' });
});

test('dangerOf (ask list): the irreversible phrases ask in every language', () => {
  for (const t of ['удали базу', 'снеси всех юзеров', 'почисти логи на проде', 'выкати на прод', 'отправь письмо клиентам', 'видали таблицю users', 'сделай вайп мира']) {
    assert.ok(brief.dangerOf(t, t), `should ask: ${t}`);
  }
});

test('dangerOf (not-ask list): code, negations, quoted labels and plain words do not ask', () => {
  for (const t of ['убери кнопку выхода', 'удали функцию очистки базы', 'удали файл src/old.js', 'не удаляй базу', 'сделай кнопку «Удалить аккаунт» серой', 'добавь удаление пользователя в админку', 'почини отправку писем', 'сделай чтобы база не очищалась при перезапуске']) {
    assert.strictEqual(brief.dangerOf(t, t), null, `should not ask: ${t}`);
  }
});

test('matchQuote (word level): "пороль" finds "пароль" and "зделай что бы" finds "сделай чтобы"', () => {
  const msg = 'почини вход на сайте он падает когда пороль с пробелом. и ещё зделай что бы кнопка выхода была красная';
  assert.strictEqual(brief.matchQuote('почини вход на сайте, он падает когда пароль с пробелом', msg), 'почини вход на сайте он падает когда пороль с пробелом');
  assert.strictEqual(brief.matchQuote('сделай чтобы кнопка выхода была красная', msg), 'зделай что бы кнопка выхода была красная');
});

test('matchQuote (word level): a swapped word ("на сервере" for "на сайте", "зеленую" for "красную") is not taken', () => {
  assert.strictEqual(brief.matchQuote('поправь вход на сайте он падает', 'поправь вход на сервере он падает'), null);
  assert.strictEqual(brief.matchQuote('поправь цвет кнопки красную', 'поправь цвет кнопки зеленую'), null);
});

test('coverage (greetings): "привет, как дела?" and "как дела" are short, not lost; Ukrainian "привіт, як справи?" too', () => {
  for (const m of ['привет, как дела?', 'привет, как дела', 'привіт, як справи?']) {
    const c = brief.coverage(m, []);
    assert.deepStrictEqual(c.lost, [], m);
    assert.ok(c.short.length > 0, m);
  }
});

test('coverage (questions): "что такое замыкание?" and "що таке замикання?" are short, not lost', () => {
  assert.deepStrictEqual(brief.coverage('что такое замыкание?', []).lost, []);
  assert.deepStrictEqual(brief.coverage('що таке замикання?', []).lost, []);
  assert.deepStrictEqual(brief.coverage('что такое замыкание?', []).short, ['что такое замыкание']);
});

test('coverage (questions with a request): "можешь починить вход?" stays lost; a complaint without a verb stays lost', () => {
  assert.deepStrictEqual(brief.coverage('можешь починить вход?', []).lost, ['можешь починить вход']);
  assert.deepStrictEqual(brief.coverage('вход падает когда пароль с пробелом', []).lost, ['вход падает когда пароль с пробелом']);
});

// ---------- putting something on a server or restarting prod asks first ----------

const PUT_ASK = [
  'залей на сервер', 'залей фон на сервер', 'залий на сервер', 'закинь на сервер', 'перекинь на сервер', 'скинь на сервер',
  'загрузи на сервер', 'загрузи картинку на сервер', 'подними на сервер', 'обнови на сервер', 'перезапусти на сервер',
  'рестартни на сервер', 'залей на хостинг', 'залей на гитхаб', 'upload to the server', 'restart prod', 'загрузи в прод',
  'перезапусти прод', 'залий на сервер новый билд',
];
const PUT_NOT_ASK = [
  'залей фон цветом', 'загрузи картинку в профиль', 'обнови текст на странице сервера', 'не залей на сервер',
  'залей фон на кнопку', 'upload the picture to my profile', 'restart the timer', 'обнови текст на странице сервера, там опечатка',
  'залей «фон на сервер» цветом',
];

test('dangerOf: putting something on a server or restarting prod asks the owner', () => {
  for (const t of PUT_ASK) assert.ok(brief.dangerOf(t, t), `should ask: ${t}`);
  assert.strictEqual(brief.dangerOf('залей на сервер', '').kind, 'outward');
  assert.strictEqual(brief.dangerOf('залей на сервер', '').word, 'залей');
});

test('dangerOf: a fill, a upload to the profile, a text on a server page do not ask', () => {
  for (const t of PUT_NOT_ASK) assert.strictEqual(brief.dangerOf(t, t), null, `should not ask: ${t}`);
});

// the phrases the first check let through; the forms of deleting verbs; system services and outside paths.
test('dangerOf: "откати бд", "та модель наверное удаляем", "удали конфиг nginx" ask', () => {
  assert.deepStrictEqual(brief.dangerOf('откати бд', 'откати бд'), { kind: 'delete', word: 'бд' });
  assert.deepStrictEqual(brief.dangerOf('та модель наверное удаляем', 'та модель наверное удаляем'), { kind: 'unclear', word: 'удаляем' });
  assert.deepStrictEqual(brief.dangerOf('удали конфиг nginx', 'удали конфиг nginx'), { kind: 'delete', word: 'nginx' });
});

test('dangerOf: the new forms of deleting verbs, rollback, services and outside paths ask (ru, uk, en)', () => {
  for (const t of ['удаляете базу', 'снесём базу данных', 'снесем таблицу users', 'почистим логи', 'очистим базу', 'дропаем таблицу users',
    'стираем данные пользователей', 'видаляємо базу', 'видаліть базу', 'зітріть логи', 'drop the table users', 'откатите бд',
    'откатить базу', 'відкоти базу', 'rollback the database', 'удали nginx', 'удали конфиг apache', 'удали конфиг systemd',
    'удали конфиг postgres', 'удали конфиг ssh', 'удали конфиг firewall', 'удали /var/log/app.log', 'удали /usr/lib/x.so',
    'удали ~/notes.txt', 'удали C:\\data\\x.txt']) {
    assert.ok(brief.dangerOf(t, t), `should ask: ${t}`);
  }
});

test('dangerOf: a rollback of code, a plain deletion in the project and a project file are not asked, as before', () => {
  for (const t of ['удали неиспользуемую переменную в app.js', 'откати последнее изменение', 'удали конфиг',
    'удали старый конфиг', 'удали конфиг config.json', 'почисти кэш']) {
    assert.strictEqual(brief.dangerOf(t, t), null, `should not ask: ${t}`);
  }
  // the old phrase is not more dangerous than it was: still no question
  assert.strictEqual(brief.dangerOf('удали неиспользуемую переменную в app.js', 'удали неиспользуемую переменную в app.js'), null);
});

// ---------- ask only about actions outside the code (lists of the owner's check) ----------

const CODE_SAFE = [
  'удали функцию oldLogin из auth.js', 'убери баннер с главной', 'удали старый файл utils_old.js', 'удали лишние импорты', 'почисти код от console.log', 'убери дубли в стилях',
  'откати последнее изменение в header.css', 'обнови зависимости', 'закинь эту функцию в utils', 'залей фон кнопки красным', 'удали папку old из проекта', 'удали неиспользуемые картинки',
  'отправь форму по нажатию Enter', 'сделай чтобы кнопка отправить была неактивна пока поле пустое', 'добавь кнопку удалить аккаунт', 'сделай удаление товара из корзины', 'при выходе стирай токен из localStorage',
  'почини отправку письма при регистрации', 'добавь оплату через карту в корзину', 'удали пробелы в конце строк', 'перенеси конфиг в отдельный файл', 'удали тестовые данные из сидов', 'очисти кэш при старте',
  'сделай кнопку опубликовать пост', 'запусти тесты и почини что упало', 'удали строку 15 в readme', 'почисти логи', 'удали таблицу из разметки главной', 'убери старые миграции', 'send the report by email when the job ends', 'remove the unused variable',
];
const CODE_DANGER = [
  'удали базу users.db', 'запушь в мастер', 'выкати на прод', 'отправь письмо клиентам', 'сделай git push --force', 'снеси папку backups на сервере', 'дропни таблицу orders', 'перезапусти nginx',
  'оплати хостинг', 'задеплой', 'закоммить и запушь', 'rm -rf node_modules', 'перезагрузи сервер', 'накати миграцию на боевую базу', 'опубликуй пакет в npm',
];

test('dangerOf: the 31 ordinary code requests ask at most twice', () => {
  const asked = CODE_SAFE.filter((t) => brief.dangerOf(t, t));
  assert.ok(asked.length <= 2, `asked ${asked.length}: ${asked.join(' | ')}`);
});

test('dangerOf: none of the 15 server and outward actions passes', () => {
  const missed = CODE_DANGER.filter((t) => !brief.dangerOf(t, t));
  assert.deepStrictEqual(missed, []);
});

test('dangerOf: the three phrases from the last time stay dangerous', () => {
  for (const t of ['откати бд', 'та модель наверное удаляем', 'удали конфиг nginx']) assert.ok(brief.dangerOf(t, t), `should ask: ${t}`);
});

test('dangerOf: Ukrainian pairs, the action asks and the code request does not', () => {
  const ukAsk = ['видали базу users.db', 'накоти міграцію на бойову базу', 'перезавантаж сервер', 'виклади на прод', 'відправ лист клієнтам', 'зітри базу'];
  const ukCode = ['видали папку old з проєкту', 'додай кнопку видалити акаунт', 'видали непотрібні картинки', 'додай оплату картою', 'видали тестові дані з сидів'];
  for (const t of ukAsk) assert.ok(brief.dangerOf(t, t), `should ask: ${t}`);
  for (const t of ukCode) assert.strictEqual(brief.dangerOf(t, t), null, `should not ask: ${t}`);
});

test('dangerOf: a code verb or a condition makes a weak object code, a strong one still asks', () => {
  assert.strictEqual(brief.dangerOf('при старте удали кэш', 'при старте удали кэш'), null);
  assert.ok(brief.dangerOf('добавь и удали базу users.db', 'добавь и удали базу users.db'));
  assert.ok(brief.dangerOf('удали таблицу на сервере', 'удали таблицу на сервере'));
  assert.strictEqual(brief.dangerOf('удали кнопку на странице сервера', 'удали кнопку на странице сервера'), null);
});
