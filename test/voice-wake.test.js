const test = require('node:test');
const assert = require('node:assert');
const data = require('../src/main/voice/wake-words.json');
const { detectWake, normWake, levenshtein, createWake, whisperPrompt } = require('../src/main/voice/wake');

const NO = { matched: false };
const hit = (word, rest) => ({ matched: true, word, rest });

// Каждая строка таблицы — один тест: [фраза, ожидаемый результат].
const cases = (group, table) => {
  for (const [phrase, expected] of table) {
    test(`${group}: ${JSON.stringify(phrase)}`, () => {
      assert.deepStrictEqual(detectWake(phrase), expected);
    });
  }
};

test('normWake: нормализация', () => {
  const table = [
    ['Джарвис.', 'джарвис'],
    ['ЁЖИК', 'ежик'],
    ['  двор-ецкий  ', 'двор ецкий'],
    ['«Джарвис»,', 'джарвис'],
    ['JARVIS!', 'jarvis'],
    ['a,b', 'a b'],
    ['', ''],
  ];
  for (const [input, expected] of table) {
    assert.strictEqual(normWake(input), expected, JSON.stringify(input));
  }
});

test('normWake: не строка → пустая строка', () => {
  for (const v of [null, undefined, 42, {}, []]) {
    assert.strictEqual(normWake(v), '');
  }
});

test('levenshtein: базовые расстояния', () => {
  const table = [
    ['', '', 0],
    ['abc', 'abc', 0],
    ['abc', '', 3],
    ['', 'ab', 2],
    ['кот', 'кит', 1],
    ['джарвис', 'джервис', 1],
    ['kitten', 'sitting', 3],
  ];
  for (const [a, b, d] of table) {
    assert.strictEqual(levenshtein(a, b), d, `${a}/${b}`);
  }
});

// Канон и все варианты из данных с командой и без неё.
for (const w of data.words) {
  const forms = [w.canon, ...w.variants];
  for (const form of forms) {
    cases(`${w.canon} с командой`, [
      [`${form}, открой блокнот`, hit(w.canon, 'открой блокнот')],
    ]);
    cases(`${w.canon} без запятой`, [
      [`${form} открой блокнот`, hit(w.canon, 'открой блокнот')],
    ]);
    cases(`${w.canon} точка`, [
      [`${form}. Открой блокнот`, hit(w.canon, 'Открой блокнот')],
    ]);
    cases(`${w.canon} только слово`, [
      [`${form}.`, hit(w.canon, '')],
    ]);
    cases(`${w.canon} регистр`, [
      [`${form.toUpperCase()}, открой блокнот`, hit(w.canon, 'открой блокнот')],
    ]);
  }
}

cases('канон: разные разделители', [
  ['джарвис — открой', hit('джарвис', 'открой')],
  ['джарвис: открой', hit('джарвис', 'открой')],
  ['джарвис; открой', hit('джарвис', 'открой')],
  ['джарвис! открой', hit('джарвис', 'открой')],
  ['джарвис?  открой', hit('джарвис', 'открой')],
  ['джарвис - открой', hit('джарвис', 'открой')],
]);

cases('канон: регистр в rest сохраняется', [
  ['ДЖАРВИС, Открой Блокнот', hit('джарвис', 'Открой Блокнот')],
  ['Джарвис, включи Свет', hit('джарвис', 'включи Свет')],
  ['Дворецкий, Открой', hit('дворецкий', 'Открой')],
]);

cases('моделька: команда', [
  ['моделька, покажи статус', hit('моделька', 'покажи статус')],
  ['Моделька покажи статус', hit('моделька', 'покажи статус')],
]);

cases('ассистент: команда', [
  ['ассистент, запусти игру', hit('ассистент', 'запусти игру')],
  ['Ассистент. Запусти игру', hit('ассистент', 'Запусти игру')],
]);

cases('дворецкий: команда', [
  ['дворецкий, сделай паузу', hit('дворецкий', 'сделай паузу')],
]);

cases('джарвис: ASCII-вариант', [
  ['jarvis open notepad', hit('джарвис', 'open notepad')],
  ['Jarvis, open notepad', hit('джарвис', 'open notepad')],
]);

cases('склейка двух слов', [
  ['двор ецкий, включи свет', hit('дворецкий', 'включи свет')],
  ['двор-ецкий привет', hit('дворецкий', 'привет')],
  ['асси стент открой', hit('ассистент', 'открой')],
  ['асси-стент, открой', hit('ассистент', 'открой')],
  ['дворец кий открой', hit('дворецкий', 'открой')],
  ['дворецкий открой', hit('дворецкий', 'открой')],
]);

cases('ведущие слова-паразиты', [
  ['эй джарвис открой', hit('джарвис', 'открой')],
  ['ну джарвис открой', hit('джарвис', 'открой')],
  ['hey jarvis open', hit('джарвис', 'open')],
  ['окей джарвис открой', hit('джарвис', 'открой')],
  ['ok моделька статус', hit('моделька', 'статус')],
  ['эй ну джарвис открой', hit('джарвис', 'открой')],
  ['ну ну джарвис', hit('джарвис', '')],
  ['hey ok jarvis x', hit('джарвис', 'x')],
]);

cases('три слова-паразита подряд — не срабатывает', [
  ['эй ну окей джарвис открой', NO],
]);

cases('слово не в начале — не срабатывает', [
  ['скажи джарвис открой блокнот', NO],
  ['ну привет моделька', NO],
  ['я сказал джарвис', NO],
  ['открой джарвис', NO],
  ['эй привет джарвис', NO],
]);

cases('notWake — не срабатывает', [
  ['модель', NO],
  ['модели', NO],
  ['моделей', NO],
  ['моделью', NO],
  ['моделям', NO],
  ['моделях', NO],
  ['моделировать', NO],
  ['моделирование', NO],
  ['модели загружены', NO],
  ['модель, загрузи', NO],
  ['модель джарвис', NO],
  ['дворец', NO],
  ['дворец, привет', NO],
]);

cases('нечёткие: одна ошибка', [
  ['джарвим, открой', hit('джарвис', 'открой')],
  ['джарвса открой', hit('джарвис', 'открой')],
  ['ассистен, открой', hit('ассистент', 'открой')],
  ['моделъка, открой', hit('моделька', 'открой')],
  ['мадэлька, открой', hit('моделька', 'открой')],
  ['дворецкии, открой', hit('дворецкий', 'открой')],
]);

cases('нечёткие: две ошибки на слове из 7+ букв', [
  ['джрвс, открой', hit('джарвис', 'открой')],
  ['джарс, открой', hit('джарвис', 'открой')],
]);

cases('далёкие слова — не срабатывает', [
  ['джаз', NO],
  ['жара', NO],
  ['привет', NO],
  ['джарвисовый', NO],
  ['мод', NO],
  ['капец', NO],
]);

cases('пустые и мусорные вводы', [
  ['', NO],
  ['   ', NO],
  ['...', NO],
]);

test('detectWake: не строка → matched:false', () => {
  for (const v of [null, undefined, 42, {}, []]) {
    assert.deepStrictEqual(detectWake(v), NO, String(v));
  }
});

test('detectWake: свой список слов', () => {
  const words = [{ canon: 'абрикос', variants: ['абрикоз'] }];
  assert.deepStrictEqual(detectWake('абрикос, давай', words), hit('абрикос', 'давай'));
  assert.deepStrictEqual(detectWake('абрикоз давай', words), hit('абрикос', 'давай'));
  assert.deepStrictEqual(detectWake('джарвис открой', words), NO);
});

test('detectWake: объект {words, notWake} — notWake берётся из него', () => {
  const cfg = { words: [{ canon: 'абрикос', variants: [] }], notWake: ['абрикосы'] };
  assert.deepStrictEqual(detectWake('абрикосы давай', cfg), NO);
  assert.deepStrictEqual(detectWake('абрикос давай', cfg), hit('абрикос', 'давай'));
});

test('createWake: возвращает функцию с зафиксированным списком', () => {
  const words = [{ canon: 'абрикос', variants: [] }];
  const wake = createWake(words);
  assert.strictEqual(typeof wake, 'function');
  assert.deepStrictEqual(wake('абрикос, давай'), hit('абрикос', 'давай'));
  assert.deepStrictEqual(wake('джарвис, давай'), NO);
  assert.deepStrictEqual(createWake()('джарвис, открой'), hit('джарвис', 'открой'));
});

const WAKE_PART = 'Дворецкий, Ассистент, Джарвис, Моделька, ';

test('whisperPrompt: слова активации в начале, по данным по умолчанию', () => {
  assert.ok(whisperPrompt().startsWith(WAKE_PART));
  assert.strictEqual(whisperPrompt(data.words).startsWith(WAKE_PART), true);
});

test('whisperPrompt: пустой список → пустая строка', () => {
  assert.strictEqual(whisperPrompt([]), '');
  assert.strictEqual(whisperPrompt({ words: [] }), '');
  assert.ok(whisperPrompt(null).startsWith(WAKE_PART));
});

test('whisperPrompt: заглавная буква у канона', () => {
  assert.ok(whisperPrompt([{ canon: 'абрикос', variants: [] }]).startsWith('Абрикос, открой, '));
});

test('whisperPrompt: словарь команд — глаголы и русские имена программ/сайтов', () => {
  const p = whisperPrompt();
  for (const w of ['открой', 'браузер', 'телеграм']) assert.ok(p.includes(w), w);
});

test('whisperPrompt: имена Ads Manager попадают в словарь', () => {
  const p = whisperPrompt();
  assert.ok(p.includes('адс менеджер'));
  assert.ok(p.includes('рекламный кабинет'));
});

test('whisperPrompt: длина не больше 600 символов, обрезка по целым словам', () => {
  const p = whisperPrompt();
  assert.ok(p.length <= 600, String(p.length));
  assert.ok(p.endsWith('.'));
  for (const item of p.slice(0, -1).split(', ')) assert.ok(item.length > 0);
});

