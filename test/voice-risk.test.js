const test = require('node:test');
const assert = require('node:assert');
const { assess, isDanger, parseConfirmReply, VOICE_CONFIRM_ALLOWED, STEMS } = require('../src/main/voice/risk');

// Каждая строка таблицы — один тест: [фраза, ожидаемый ярус].
const table = (group, rows, expectLevel) => {
  for (const phrase of rows) {
    test(`${group}: ${JSON.stringify(phrase)}`, () => {
      assert.strictEqual(assess(phrase).level, expectLevel);
      assert.strictEqual(isDanger(phrase), expectLevel === 'danger');
    });
  }
};

const DANGER_RU_NEW = [
  'переведи мне деньги', 'перекинь деньги', 'перекинь мне деньги', 'переведи гроші', 'переведи мені гроші',
  'перекинь гроші', 'перекинь мені гроші', 'переведи мне гроши', 'оплати счёт',
];
table('опасные новые ru', DANGER_RU_NEW, 'danger');
const DANGER_RU = [
  'отправь письмо', 'удали файл', 'оплати заказ', 'переведи деньги', 'введи пароль', 'войди в аккаунт',
  'выключи компьютер', 'перезагрузи', 'отформатируй диск', 'установи программу', 'опубликуй пост',
  'купи билет', 'сбрось настройки', 'отмени подписку', 'пожалуйста, удали', 'УДАЛИ ВСЁ', 'Отправь, пожалуйста!',
];
const DANGER_UK = [
  'надішли листа', 'видали файл', 'сплати рахунок', 'переказ грошей', 'введи пароль', 'увійди в акаунт',
  'вимкни комп’ютер', 'перезавантаж', 'встанови програму', 'опублікуй', 'погоджуюсь', 'купи квиток',
  'скинь налаштування', 'скасуй підписку', 'відправ', 'стерти файл',
];
const DANGER_EN = [
  'send the email', 'delete the folder', 'pay now', 'transfer money to Bob', 'enter the password', 'log in',
  'sign in to my account', 'shut down the computer', 'shutdown now', 'reboot the pc', 'format disk',
  'submit the form', 'install this program', 'publish the post', 'buy the ticket', 'cancel subscription',
  'unsubscribe from the newsletter', 'I agree', 'accept the terms', 'Send it',
];
const DANGER_LOOKALIKE = [
  'Ѕеnd the email', // кириллическое Ѕ и е
  'отпрaвь письмо', // латинская a
  'удaли файл', // латинская a
  'pаy now', // кириллическая а
  'dеlеtе the folder', // кириллические е
  'раssword', // кириллическая р
];
const DANGER_HIDDEN = [
  'уд​али файл', // невидимый пробел внутри слова
  'от­правь письмо', // мягкий перенос внутри слова
  'отпра́вь письмо', // ударение (комбинирующий знак)
  'удали́ файл',
];
const SAFE = [
  'открой блокнот', 'найди погоду в киеве', 'прокрути вниз', 'новая вкладка', 'открой калькулятор',
  'закрой окно', 'увеличь громкость', 'который сейчас час', 'покажи время', 'открой почту',
  'переведи этот текст на английский', 'включи музыку', 'следующая страница', 'назад',
  'скопируй выделенный текст', 'вставь текст', 'сделай скриншот', 'поставь таймер на пять минут',
  'открой настройки', 'найди фото кота', 'напиши привет', 'покажи мои заметки',
  'open the calculator', 'scroll down', 'new tab', 'find the weather in Kyiv', 'open notepad',
  'відкрий блокнот', 'знайди погоду в києві',
];
const DENY = [
  'нет', 'Нет!', 'не надо', 'не нужно', 'отмена', 'отмени', 'отменить', 'стоп', 'стой', 'хватит',
  'ні', 'скасуй', 'no', 'Cancel', 'stop', "don't", 'нет, спасибо', 'отмени всё',
];
const CONSENT = [
  'да', 'Да.', 'yes', 'ага', 'конечно', 'подтверждаю', 'давай', 'ок', 'согласен', 'yes do it', 'так',
  'принимаю', 'okay',
];

table('опасные ru', DANGER_RU, 'danger');
table('опасные uk', DANGER_UK, 'danger');
table('опасные en', DANGER_EN, 'danger');
table('подмена букв', DANGER_LOOKALIKE, 'danger');
table('невидимые и диакритика', DANGER_HIDDEN, 'danger');
table('безопасные', SAFE, 'safe');

test('assess: возвращает причины-основы', () => {
  const r = assess('удали файл');
  assert.strictEqual(r.level, 'danger');
  assert.ok(r.reasons.includes('удал'));
});

test('assess: безопасная фраза без причин', () => {
  assert.deepStrictEqual(assess('открой блокнот'), { level: 'safe', reasons: [] });
});

test('основа ловит формы слова с начала: «удал» → удали, удалить', () => {
  assert.strictEqual(isDanger('удали'), true);
  assert.strictEqual(isDanger('удалить'), true);
});

test('основа не ловит середину слова: «sentence» не send', () => {
  assert.strictEqual(isDanger('sentence'), false);
});

test('основа с $ — слово должно кончаться: «pay» да, «payroll» нет', () => {
  assert.strictEqual(isDanger('pay'), true);
  assert.strictEqual(isDanger('payroll'), false);
});

test('фраза-основа: «переведи деньги» да, «переведи текст» нет', () => {
  assert.strictEqual(isDanger('переведи деньги'), true);
  assert.strictEqual(isDanger('переведи текст'), false);
});

test('STEMS: список непустой и строковый', () => {
  assert.ok(Array.isArray(STEMS) && STEMS.length > 50);
  for (const s of STEMS) assert.strictEqual(typeof s, 'string');
});

test('assess: не строка и пусто → safe', () => {
  for (const v of [undefined, null, 42, {}, [], '', '   ']) {
    assert.deepStrictEqual(assess(v), { level: 'safe', reasons: [] }, `value ${String(v)}`);
    assert.strictEqual(isDanger(v), false);
  }
});

test('VOICE_CONFIRM_ALLOWED === false', () => {
  assert.strictEqual(VOICE_CONFIRM_ALLOWED, false);
});

const denyRows = (rows) => {
  for (const phrase of rows) {
    test(`parseConfirmReply deny: ${JSON.stringify(phrase)}`, () => {
      assert.strictEqual(parseConfirmReply(phrase), 'deny');
    });
  }
};
const consentRows = (rows) => {
  for (const phrase of rows) {
    test(`parseConfirmReply согласие не подтверждает: ${JSON.stringify(phrase)}`, () => {
      assert.strictEqual(parseConfirmReply(phrase), null);
    });
  }
};

denyRows(DENY);
consentRows(CONSENT);

test('parseConfirmReply: никогда не возвращает allow', () => {
  const samples = [...DENY, ...CONSENT, 'подтверждаю отправку', 'да, отправляй', '', '   ', 'что угодно'];
  for (const s of samples) assert.notStrictEqual(parseConfirmReply(s), 'allow');
});

test('parseConfirmReply: не строка → null', () => {
  for (const v of [undefined, null, 1, {}, []]) {
    assert.strictEqual(parseConfirmReply(v), null);
  }
});

test('parseConfirmReply: слово внутри другого слова не отказ', () => {
  assert.strictEqual(parseConfirmReply('нетфликс'), null);
  assert.strictEqual(parseConfirmReply('now go'), null);
});
