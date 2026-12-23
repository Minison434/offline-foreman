const test = require('node:test');
const assert = require('node:assert');
const { createMatcher, stripPolite, norm, ALIASES } = require('../src/main/quick/match');

// Every row is one test case: [phrase, expected Intent or null]. A fresh matcher with a fixed clock per case.
const fresh = () => createMatcher({ now: () => 0 });
const cases = (group, table) => {
  for (const [phrase, expected] of table) {
    test(`${group}: ${JSON.stringify(phrase)}`, () => {
      assert.deepStrictEqual(fresh().match(phrase), expected);
    });
  }
};
const open = (name, app) => ({ kind: 'open', name, app });
const close = (name, app) => ({ kind: 'close', name, app });
const site = (url) => ({ kind: 'site', url });
const scroll = (dir, amount) => ({ kind: 'scroll', dir, amount });
const search = (query) => ({ kind: 'search', query });

cases('open', [
  ['открой блокнот', open('блокнот', 'notepad')],
  ['открой блокнота', open('блокнота', 'notepad')],
  ['открыть блокнот', open('блокнот', 'notepad')],
  ['запусти калькулятор', open('калькулятор', 'calculator')],
  ['включи калькулятор', open('калькулятор', 'calculator')],
  ['открой проводник', open('проводник', 'explorer')],
  ['открой хром', open('хром', 'browser')],
  ['открой хроме', open('хроме', 'browser')],
  ['открой гугл хром', open('гугл хром', 'browser')],
  ['открой приложение блокнот', open('блокнот', 'notepad')],
  ['открой программу калькулятор', open('калькулятор', 'calculator')],
  ['Открой Блокнот', open('блокнот', 'notepad')],
  ['open notepad', open('notepad', 'notepad')],
  ['open calculator', open('calculator', 'calculator')],
  ['launch notepad', open('notepad', 'notepad')],
  ['start calculator', open('calculator', 'calculator')],
  ['open file explorer', open('file explorer', 'explorer')],
  ['open visual studio code', open('visual studio code', 'code')],
  ['open vs code', open('vs code', 'code')],
  ['open google chrome', open('google chrome', 'browser')],
  ['open telegram', open('telegram', 'telegram')],
  ['open notes.txt', open('notes.txt', null)],
  ['відкрий блокнот', open('блокнот', 'notepad')],
  ['запусти провідник', open('провидник', 'explorer')],
  ['відкрий калькулятор', open('калькулятор', 'calculator')],
  ['пожалуйста, открой блокнот', open('блокнот', 'notepad')],
  ['открой блокнот, пожалуйста', open('блокнот', 'notepad')],
  ['please open notepad', open('notepad', 'notepad')],
  ['can you open calculator', open('calculator', 'calculator')],
  ['давай запусти калькулятор', open('калькулятор', 'calculator')],
  ['open Telegram.', open('telegram', 'telegram')],
]);

cases('close', [
  ['закрой блокнот', close('блокнот', 'notepad')],
  ['закрой блокнота', close('блокнота', 'notepad')],
  ['закрыть блокнот', close('блокнот', 'notepad')],
  ['закрой калькулятор', close('калькулятор', 'calculator')],
  ['закрий калькулятор', close('калькулятор', 'calculator')],
  ['закрити блокнот', close('блокнот', 'notepad')],
  ['close notepad', close('notepad', 'notepad')],
  ['close calculator', close('calculator', 'calculator')],
  ['close visual studio code', close('visual studio code', 'code')],
  ['закрой проводник', close('проводник', 'explorer')],
  ['close telegram', close('telegram', 'telegram')],
  ['закрой приложение блокнот', close('блокнот', 'notepad')],
  ['закрой хром', close('хром', 'browser')],
  ['пожалуйста закрой калькулятор', close('калькулятор', 'calculator')],
]);

cases('site', [
  ['открой сайт youtube.com', site('https://youtube.com')],
  ['открой сайт github.com', site('https://github.com')],
  ['open site github.com', site('https://github.com')],
  ['открой youtube.com', site('https://youtube.com')],
  ['open youtube.com', site('https://youtube.com')],
  ['open website example.com', site('https://example.com')],
  ['открой сайт wikipedia.org', site('https://wikipedia.org')],
  ['открой сайт youtube.com.', site('https://youtube.com')],
  ['открой сайт example.com/a/b', site('https://example.com/a/b')],
  ['открой сайт https://example.org/page', site('https://example.org/page')],
  ['открой сайт my-site.dev', site('https://my-site.dev')],
  ['открой сайт ютуб', { kind: 'site', name: 'ютуб' }],
  ['открой сайт гугл', { kind: 'site', name: 'гугл' }],
  ['відкрий сайт ютуб', { kind: 'site', name: 'ютуб' }],
]);

cases('search', [
  ['найди в интернете погоду в Киеве', search('погоду в киеве')],
  ['поищи в интернете рецепт борща', search('рецепт борща')],
  ['найди в гугле новости', search('новости')],
  ['найди в интернете котов', search('котов')],
  ['поищи в интернете курс доллара', search('курс доллара')],
  ['найди в яндексе котов', search('котов')],
  ['найди в интернете погоду пожалуйста', search('погоду')],
  ['найди в интернете погоду и курс', search('погоду и курс')],
  ['знайди в інтернеті погоду у Києві', search('погоду у киеви')],
  ['пошукай в інтернеті новини', search('новини')],
  ['загугли погоду', search('погоду')],
  ['погугли рецепт пиццы', search('рецепт пиццы')],
  ['search the web for cats', search('cats')],
  ['search for cats on the web', search('cats')],
  ['search the internet for weather in Paris', search('weather in paris')],
  ['google weather in London', search('weather in london')],
  ['google cats', search('cats')],
  ['search for dogs on the internet', search('dogs')],
  ['please search the web for cats', search('cats')],
]);

cases('scroll', [
  ['прокрути вниз', scroll('down', 1)],
  ['прокрути вверх', scroll('up', 1)],
  ['прокрутить вниз', scroll('down', 1)],
  ['прокрутити вгору', scroll('up', 1)],
  ['пролистай вниз', scroll('down', 1)],
  ['пролистай вверх', scroll('up', 1)],
  ['скролл вниз', scroll('down', 1)],
  ['скролл вверх', scroll('up', 1)],
  ['гортай вниз', scroll('down', 1)],
  ['гортай вгору', scroll('up', 1)],
  ['прокрути вниз на две страницы', scroll('down', 2)],
  ['прокрути вверх на три страницы', scroll('up', 3)],
  ['пролистай вниз на одну страницу', scroll('down', 1)],
  ['прокрути вниз на страницу', scroll('down', 1)],
  ['прокрути вниз 2 страницы', scroll('down', 2)],
  ['прокрути вниз на 5 страниц', scroll('down', 5)],
  ['прокрути вниз на десять страниц', scroll('down', 10)],
  ['прокрути вниз, пожалуйста', scroll('down', 1)],
  ['можешь прокрутить вниз', scroll('down', 1)],
  ['Scroll Down', scroll('down', 1)],
  ['scroll down', scroll('down', 1)],
  ['scroll up', scroll('up', 1)],
  ['scroll down 2 pages', scroll('down', 2)],
  ['scroll up 3 pages', scroll('up', 3)],
  ['scroll down a page', scroll('down', 1)],
  ['scroll down five pages', scroll('down', 5)],
  ['page down', scroll('down', 1)],
  ['page up', scroll('up', 1)],
  ['please scroll down', scroll('down', 1)],
  ['can you scroll up', scroll('up', 1)],
]);

cases('back', [
  ['назад', { kind: 'back' }],
  ['вернись назад', { kind: 'back' }],
  ['вернись', { kind: 'back' }],
  ['вернуться назад', { kind: 'back' }],
  ['повернися назад', { kind: 'back' }],
  ['поверніться назад', { kind: 'back' }],
  ['go back', { kind: 'back' }],
  ['Go Back', { kind: 'back' }],
  ['back', { kind: 'back' }],
  ['назад!', { kind: 'back' }],
]);

cases('newtab', [
  ['новая вкладка', { kind: 'newtab' }],
  ['новую вкладку', { kind: 'newtab' }],
  ['открой новую вкладку', { kind: 'newtab' }],
  ['открой новую вкладку пожалуйста', { kind: 'newtab' }],
  ['создай новую вкладку', { kind: 'newtab' }],
  ['сделай новую вкладку', { kind: 'newtab' }],
  ['нова вкладка', { kind: 'newtab' }],
  ['відкрий нову вкладку', { kind: 'newtab' }],
  ['створи нову вкладку', { kind: 'newtab' }],
  ['new tab', { kind: 'newtab' }],
  ['open new tab', { kind: 'newtab' }],
  ['open a new tab', { kind: 'newtab' }],
]);

// "ещё" repeats the last scroll if it was at most 15 s ago. Each row: the phrase after a scroll at t=0 and a repeat at t=5 s.
const REPEAT_PHRASES = ['ещё', 'еще', 'ещё раз', 'еще раз', 'ще раз', 'чуть ещё', 'чуть еще', 'ещё немного', 'еще немного', 'more', 'another one', 'one more'];
for (const phrase of REPEAT_PHRASES) {
  test(`repeat: ${JSON.stringify(phrase)} within 15 s`, () => {
    let t = 0;
    const m = createMatcher({ now: () => t });
    m.match('прокрути вниз на две страницы');
    t = 5000;
    assert.deepStrictEqual(m.match(phrase), { kind: 'repeat', dir: 'down', amount: 2 });
  });
}

test('repeat: 10 repeats in a row work, the 11th gives null', () => {
  const m = createMatcher({ now: () => 0 });
  m.match('прокрути вниз');
  for (let i = 0; i < 10; i++) {
    assert.deepStrictEqual(m.match('ещё'), { kind: 'repeat', dir: 'down', amount: 1 }, `repeat ${i + 1}`);
  }
  assert.strictEqual(m.match('ещё'), null);
});

test('repeat: a new scroll resets the repeat count', () => {
  const m = createMatcher({ now: () => 0 });
  m.match('прокрути вниз');
  for (let i = 0; i < 10; i++) m.match('ещё');
  assert.strictEqual(m.match('ещё'), null);
  m.match('прокрути вверх');
  assert.deepStrictEqual(m.match('ещё'), { kind: 'repeat', dir: 'up', amount: 1 });
});

test('repeat: 10 s after the scroll works', () => {
  let t = 0;
  const m = createMatcher({ now: () => t });
  m.match('scroll up');
  t = 10000;
  assert.deepStrictEqual(m.match('ещё'), { kind: 'repeat', dir: 'up', amount: 1 });
});

test('repeat: exactly 15 s after the scroll still works', () => {
  let t = 0;
  const m = createMatcher({ now: () => t });
  m.match('scroll down');
  t = 15000;
  assert.deepStrictEqual(m.match('ещё'), { kind: 'repeat', dir: 'down', amount: 1 });
});

test('repeat: 20 s after the scroll gives null', () => {
  let t = 0;
  const m = createMatcher({ now: () => t });
  m.match('прокрути вниз');
  t = 20000;
  assert.strictEqual(m.match('ещё'), null);
});

test('repeat: just over 15 s gives null', () => {
  let t = 0;
  const m = createMatcher({ now: () => t });
  m.match('прокрути вниз');
  t = 15001;
  assert.strictEqual(m.match('ещё раз'), null);
});

test('repeat: no scroll before gives null', () => {
  assert.strictEqual(fresh().match('ещё'), null);
  assert.strictEqual(fresh().match('еще раз'), null);
  assert.strictEqual(fresh().match('more'), null);
});

test('repeat: a repeat renews the window (the 15 s count starts from the last repeat)', () => {
  let t = 0;
  const m = createMatcher({ now: () => t });
  m.match('прокрути вниз');
  t = 10000;
  assert.deepStrictEqual(m.match('ещё'), { kind: 'repeat', dir: 'down', amount: 1 });
  t = 20000;
  assert.deepStrictEqual(m.match('ещё'), { kind: 'repeat', dir: 'down', amount: 1 });
});

test('repeat: a new scroll replaces the old direction and amount', () => {
  let t = 0;
  const m = createMatcher({ now: () => t });
  m.match('прокрути вниз на три страницы');
  m.match('прокрути вверх');
  assert.deepStrictEqual(m.match('ещё'), { kind: 'repeat', dir: 'up', amount: 1 });
});

// Phrases that are not quick commands: the model gets them (null).
cases('null', [
  ['открой блокнот и напиши привет', null],
  ['открой калькулятор и посчитай', null],
  ['открой блокнот потом закрой его', null],
  ['открой блокнот, а потом напиши', null],
  ['открой блокнот затем калькулятор', null],
  ['открой блокнот после этого', null],
  ['открой блокнот чтобы написать', null],
  ['открой блокнот в папке документы', null],
  ['open notepad and type hello', null],
  ['open notepad then type hello', null],
  ['open calculator and calculate 2+2', null],
  ['open notepad to write', null],
  ['launch notepad in folder docs', null],
  ['можешь открыть блокнот и написать привет', null],
  ['прокрути вниз и открой блокнот', null],
  ['открой и', null],
  ['открой блокнот?', null],
  ['как открыть блокнот?', null],
  ['что такое калькулятор?', null],
  ['open notepad?', null],
  ['пожалуйста', null],
  ['please', null],
  ['', null],
  ['   ', null],
  ['расскажи про блокнот', null],
  ['что такое калькулятор', null],
  ['объясни, как работает блокнот', null],
  ['tell me about notepad', null],
  ['explain calculator', null],
  ['напиши привет', null],
  ['покажи погоду', null],
  ['открой очень длинное название приложения блокнот', null],
  ['open my very long notepad application name', null],
  ['открой', null],
  ['open', null],
  ['запусти', null],
  ['найди в интернете', null],
  ['поищи в интернете', null],
  ['прокрути', null],
  ['вниз', null],
  ['вверх', null],
  ['scroll', null],
  ['прокрути вниз на ноль страниц', null],
  ['прокрути вниз на 0 страниц', null],
  ['ещё', null],
  ['еще раз', null],
  ['x'.repeat(81), null],
  ['открой блокнот ' + 'очень '.repeat(12), null],
  [null, null],
  [undefined, null],
  [42, null],
  [{}, null],
  [['открой блокнот'], null],
]);

test('norm: folds Russian and Ukrainian letters and turns _ and - into spaces', () => {
  assert.strictEqual(norm('Їжак_Бізнес-план'), 'ижак бизнес план');
  assert.strictEqual(norm('ЁЖИК'), 'ежик');
  assert.strictEqual(norm(null), '');
  assert.strictEqual(norm(42), '42');
});

test('stripPolite: drops polite words at the start and end, and the final punctuation', () => {
  assert.strictEqual(stripPolite('пожалуйста, открой блокнот'), 'открой блокнот');
  assert.strictEqual(stripPolite('открой блокнот пожалуйста.'), 'открой блокнот');
  assert.strictEqual(stripPolite('будь добр, открой калькулятор.'), 'открой калькулятор');
  assert.strictEqual(stripPolite('можешь открыть блокнот'), 'открыть блокнот');
  assert.strictEqual(stripPolite('please can you open notepad'), 'open notepad');
  assert.strictEqual(stripPolite('давай'), '');
  assert.strictEqual(stripPolite(null), '');
});

test('ALIASES: the same keys as operator.js', () => {
  assert.deepStrictEqual(Object.keys(ALIASES), ['notepad', 'calculator', 'explorer', 'browser', 'telegram', 'code']);
});

// Словарь сайтов (sites.json): «открой <имя сайта>» → {kind:'site', url}.
cases('site', [
  ['открой гитхаб', site('https://github.com')],
  ['открой гитзаб', site('https://github.com')],
  ['открой гитхап', site('https://github.com')],
  ['открой гитхуб', site('https://github.com')],
  ['открой гит хаб', site('https://github.com')],
  ['открой github', site('https://github.com')],
  ['open github', site('https://github.com')],
  ['открой ютуб', site('https://www.youtube.com')],
  ['открой ютюб', site('https://www.youtube.com')],
  ['открой ю туб', site('https://www.youtube.com')],
  ['open youtube', site('https://www.youtube.com')],
  ['open you tube', site('https://www.youtube.com')],
  ['открой гугл', site('https://www.google.com')],
  ['open google', site('https://www.google.com')],
  ['открой википедия', site('https://ru.wikipedia.org')],
  ['открой вики', site('https://ru.wikipedia.org')],
  ['открой вікіпедія', site('https://ru.wikipedia.org')],
  ['open wikipedia', site('https://ru.wikipedia.org')],
  ['открой телеграм веб', site('https://web.telegram.org')],
  ['открой телеграм в браузере', site('https://web.telegram.org')],
  ['open telegram web', site('https://web.telegram.org')],
  ['открой почта', site('https://mail.google.com')],
  ['открой джимейл', site('https://mail.google.com')],
  ['открой gmail', site('https://mail.google.com')],
  ['открой переводчик', site('https://translate.google.com')],
  ['открой гугл переводчик', site('https://translate.google.com')],
  ['открой карты', site('https://www.google.com/maps')],
  ['открой гугл карты', site('https://www.google.com/maps')],
  ['открой адс менеджер', site('https://adsmanager.facebook.com')],
  ['открой эдс менеджер', site('https://adsmanager.facebook.com')],
  ['открой едс менеджер', site('https://adsmanager.facebook.com')],
  ['открой ads manager', site('https://adsmanager.facebook.com')],
  ['открой рекламный кабинет', site('https://adsmanager.facebook.com')],
  ['открой рекламный менеджер', site('https://adsmanager.facebook.com')],
  ['открой википедя', site('https://ru.wikipedia.org')],
  ['открой джимейле', site('https://mail.google.com')],
  ['открой гитхаба', site('https://github.com')],
  ['зайди на гитхаб', site('https://github.com')],
  ['зайди в гитхаб', site('https://github.com')],
  ['заходи на гитхаб', site('https://github.com')],
  ['зайти на гитхаб', site('https://github.com')],
  ['перейди на гитхаб', site('https://github.com')],
  ['зайди гитхаб', site('https://github.com')],
  ['зайди на ютуб', site('https://www.youtube.com')],
  ['зайди на гугл карты', site('https://www.google.com/maps')],
  ['зайди на блокнот', null],
  ['зайди на example.com', null],
  ['открой телеграм', open('телеграм', 'telegram')],
  ['открой блокнот', open('блокнот', 'notepad')],
  ['открой хром', open('хром', 'browser')],
  ['открой гугл хром', open('гугл хром', 'browser')],
  ['открой гугл карты', site('https://www.google.com/maps')],
  ['открой чатгпт', open('чатгпт', null)],
  ['открой сайт гитхаб', { kind: 'site', name: 'гитхаб' }],
]);

test('site: через wake + match — «дворейкий, открой гитзаб» → github', () => {
  const { detectWake } = require('../src/main/voice/wake');
  const w = detectWake('дворейкий, открой гитзаб');
  assert.strictEqual(w.matched, true);
  assert.deepStrictEqual(fresh().match(w.rest), site('https://github.com'));
});

// Нечёткое открытие (match.js fuzzyOpen): только open, короткая фраза, имя близко к ALIASES/sites.json.
cases('fuzzy open', [
  ['в Кребраузе.', open('кребраузе', 'browser')],
  ['в кребраузе', open('кребраузе', 'browser')],
  ['открой тилеграм', open('тилеграм', 'telegram')],
  ['открой тилеграмм', open('тилеграмм', 'telegram')],
  ['открой кребраузе', open('кребраузе', 'browser')],
  ['открой блокнота', open('блокнота', 'notepad')],
  ['открой ютуб', { kind: 'site', url: 'https://www.youtube.com' }],
]);

cases('fuzzy: ложные срабатывания → нет интента', [
  ['Дворецкий.', null],
  ['Дворецкий, как дела', null],
  ['как дела', null],
  ['сколько времени', null],
  ['найди кошку', null],
]);

test('fuzzy: закрытие не уходит в нечёткий open', () => {
  const m = fresh();
  assert.notDeepStrictEqual(m.match('закрой браузер'), open('браузер', 'browser'));
  assert.strictEqual(m.match('закрой браузер').kind, 'close');
  assert.strictEqual(m.match('закрой кребраузе').kind, 'close');
  assert.strictEqual(fresh().match('закрыть кребраузе').kind, 'close');
});

test('fuzzy: без глагола точное имя не открывает, искажённое — да', () => {
  assert.strictEqual(fresh().match('расскажи про блокнот'), null);
  assert.deepStrictEqual(fresh().match('в кребраузе'), open('кребраузе', 'browser'));
});

test('fuzzy: длинная фраза (больше 4 слов) — не нечёткий путь', () => {
  assert.strictEqual(fresh().match('в один кребраузе поиграть хочу'), null);
});

test('fuzzy: точное совпадение имеет приоритет', () => {
  assert.deepStrictEqual(fresh().match('открой блокнот'), open('блокнот', 'notepad'));
});
