const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Steps = require('../src/renderer/steps');
const { SCHEMA } = require('../src/main/settings');

test('stepLine: the usual tools in Russian and English', () => {
  assert.strictEqual(Steps.stepLine('ws_read', { path: 'file.js', start: 1, end: 200 }, 'ru'), 'Читаю file.js (строки 1–200)');
  assert.strictEqual(Steps.stepLine('ws_read', { path: 'file.js' }, 'ru'), 'Читаю file.js (строки 1–200)');
  assert.strictEqual(Steps.stepLine('ws_read', { path: 'file.js', start: 50 }, 'en'), 'Reading file.js (lines 50–249)');
  assert.strictEqual(Steps.stepLine('ws_search', { query: 'foo', path: 'src' }, 'ru'), 'Ищу "foo" в src');
  assert.strictEqual(Steps.stepLine('ws_search', { query: 'a.b', regex: true, glob: 'src/**' }, 'ru'), 'Ищу /a.b/ в src/**');
  assert.strictEqual(Steps.stepLine('ws_search', { query: 'x' }, 'en'), 'Searching "x" in the project');
  assert.strictEqual(Steps.stepLine('ws_run', { command: 'npm test' }, 'ru'), 'Запуск: npm test');
  assert.strictEqual(Steps.stepLine('ws_test', {}, 'ru'), 'Запуск тестов проекта');
  assert.strictEqual(Steps.stepLine('ws_edit', { path: 'file.js', old_text: 'a', new_text: 'b' }, 'ru'), 'Правка file.js');
  assert.strictEqual(Steps.stepLine('ws_write', { path: 'new.js', content: 'x' }, 'ru'), 'Создаю new.js');
  assert.strictEqual(Steps.stepLine('ws_write', { path: 'new.js', content: 'x' }, 'en'), 'Creating new.js');
  assert.strictEqual(Steps.stepLine('ws_find', { pattern: '*.test.js' }, 'ru'), 'Ищу файлы: *.test.js');
  assert.strictEqual(Steps.stepLine('ws_note', {}, 'ru'), 'Заметка');
});

test('stepLine: several files in one read, args as JSON text, unknown tool', () => {
  assert.strictEqual(Steps.stepLine('ws_read', { reads: [{ path: 'a.js' }, { path: 'b.js' }] }, 'ru'), 'Читаю файлы: a.js, b.js');
  assert.strictEqual(Steps.stepLine('ws_edit', '{"path":"x.js"}', 'en'), 'Editing x.js');
  assert.strictEqual(Steps.stepLine('ws_edit', 'not json', 'ru'), 'Правка …');
  assert.strictEqual(Steps.stepLine('ws_magic', { a: 1 }, 'ru'), 'ws_magic {"a":1}');
  assert.strictEqual(Steps.stepLine('ws_magic', {}, 'ru'), 'ws_magic');
  assert.strictEqual(Steps.stepLine('ws_magic', { long: 'x'.repeat(200) }, 'ru').length <= 70, true);
  assert.strictEqual(Steps.stepLine('ws_run', { command: 'x' }, 'xx'), 'Запуск: x', 'unknown language falls back to Russian');
});

test('resultLine: exit code for run and test, first line otherwise, 120 characters at most', () => {
  assert.strictEqual(Steps.resultLine('ws_run', true, 'exit code 0\nall good', 'ru'), '✓ → код 0');
  assert.strictEqual(Steps.resultLine('ws_run', false, 'exit code 1\nboom', 'en'), '✗ → exit code 1');
  assert.strictEqual(Steps.resultLine('ws_run', false, 'timed out after 120 s', 'ru'), '✗ timed out after 120 s');
  assert.strictEqual(Steps.resultLine('ws_test', true, 'passed\nsee exit code 0', 'ru'), '✓ passed');
  assert.strictEqual(Steps.resultLine('ws_edit', true, 'changed file.js', 'ru'), '✓ changed file.js');
  assert.strictEqual(Steps.resultLine('ws_edit', false, '\n\n  the person did not allow this change\nmore', 'ru'), '✗ the person did not allow this change');
  assert.strictEqual(Steps.resultLine('ws_edit', false, '', 'en'), '✗ failed');
  assert.strictEqual(Steps.resultLine('ws_edit', true, undefined, 'ru'), '✓ готово');
  const long = Steps.resultLine('ws_search', true, 'y'.repeat(500), 'ru');
  assert.ok(long.length <= 120);
  assert.ok(long.endsWith('…'));
});

test('diffRows: a diffPreview with a header, numbers from the header', () => {
  const rows = Steps.diffRows('file.js\n\n@@ line 5 @@\n- old one\n- old two\n+ new one\n kept\n... (3 more lines)');
  assert.deepStrictEqual(rows.map((r) => r.kind), ['ctx', 'hunk', 'del', 'del', 'add', 'ctx', 'ctx']);
  assert.deepStrictEqual(rows[2], { kind: 'del', oldNo: 5, newNo: null, text: 'old one' });
  assert.deepStrictEqual(rows[3], { kind: 'del', oldNo: 6, newNo: null, text: 'old two' });
  assert.deepStrictEqual(rows[4], { kind: 'add', oldNo: null, newNo: 5, text: 'new one' });
  assert.deepStrictEqual(rows[5], { kind: 'ctx', oldNo: 7, newNo: 6, text: 'kept' });
  assert.strictEqual(rows[1].text, '@@ line 5 @@');
});

test('diffRows: a new file (only + lines) counts from 1; unified header with two numbers', () => {
  const rows = Steps.diffRows('NEW FILE a.js\n\n+ one\n+ two');
  assert.deepStrictEqual(rows.map((r) => [r.kind, r.newNo, r.text]), [['ctx', null, 'NEW FILE a.js'], ['add', 1, 'one'], ['add', 2, 'two']]);
  const u = Steps.diffRows('@@ -10,2 +20,3 @@\n-a\n+b\n c');
  assert.deepStrictEqual(u.map((r) => [r.kind, r.oldNo, r.newNo]), [['hunk', null, null], ['del', 10, null], ['add', null, 20], ['ctx', 11, 21]]);
  assert.deepStrictEqual(Steps.diffRows(''), []);
  assert.deepStrictEqual(Steps.diffRows(undefined), []);
});

const SAMPLE = [
  { key: 'a', group: 'Network', title: 'Local models only' },
  { key: 'b', group: 'Tools', title: 'Run commands', advanced: true },
  { key: 'c', group: 'Network', title: 'Allowed hosts' },
  { key: 'd', group: 'Advanced', title: 'Timeouts' },
  { key: 'e', group: 'Tools', title: 'Edit files', advanced: true },
];

test('groupSettings: groups in schema order, query filter, advanced flags', () => {
  const g = Steps.groupSettings(SAMPLE, '');
  assert.deepStrictEqual(g.map((x) => x.group), ['Network', 'Tools', 'Advanced']);
  assert.deepStrictEqual(g[0].items.map((s) => s.key), ['a', 'c']);
  assert.strictEqual(g[0].advanced, false);
  assert.strictEqual(g[1].advanced, true, 'every setting of Tools is advanced');
  const f = Steps.groupSettings(SAMPLE, '  HOSTS ');
  assert.deepStrictEqual(f, [{ group: 'Network', items: [SAMPLE[2]], advanced: false }]);
  assert.deepStrictEqual(Steps.groupSettings(SAMPLE, 'zzz'), []);
  const byKey = Steps.groupSettings([{ key: 'zzKey', group: 'G', title: 'Other' }, { key: 'b', group: 'H', title: 'Plain' }], 'ZZK');
  assert.deepStrictEqual(byKey.map((x) => x.group), ['G'], 'matches by key too');
  const listed = Steps.groupSettings(SAMPLE, '', { advancedGroups: ['Network'] });
  assert.strictEqual(listed[0].advanced, true);
  assert.strictEqual(listed[2].advanced, false);
});

test('groupSettings: titleOf translates the title for the search', () => {
  const titles = { a: 'Модели только локальные', c: 'Разрешённые хосты' };
  const r = Steps.groupSettings(SAMPLE, 'локал', { titleOf: (s) => titles[s.key] || s.title });
  assert.deepStrictEqual(r[0].items.map((s) => s.key), ['a']);
  assert.deepStrictEqual(Steps.groupSettings(SAMPLE, 'хост', { titleOf: (s) => titles[s.key] || s.title })[0].items.map((s) => s.key), ['c']);
});

test('groupSettings works on the real settings schema', () => {
  const g = Steps.groupSettings(SCHEMA, '');
  const groups = [...new Set(SCHEMA.map((s) => s.group))];
  assert.deepStrictEqual(g.map((x) => x.group), groups);
  assert.strictEqual(g.reduce((n, x) => n + x.items.length, 0), SCHEMA.length);
});

test('statusText: the full line and missing fields skipped', () => {
  assert.strictEqual(Steps.statusText({ step: 3, max: 12, ctxUsed: 8200, ctxMax: 128000, tps: 45, model: 'qwen' }, 'ru'), 'Шаг 3/12 · контекст 8.2k/128k · 45 ток/с · qwen');
  assert.strictEqual(Steps.statusText({ step: 3, max: 12, ctxUsed: 8200, ctxMax: 128000, tps: 45, model: 'qwen' }, 'en'), 'Step 3/12 · context 8.2k/128k · 45 tok/s · qwen');
  assert.strictEqual(Steps.statusText({ step: 2, model: 'llama' }, 'ru'), 'Шаг 2 · llama');
  assert.strictEqual(Steps.statusText({ ctxUsed: 512 }, 'en'), 'context 512');
  assert.strictEqual(Steps.statusText({ tps: 0 }, 'ru'), '0 ток/с', 'zero is a value, not a missing one');
  assert.strictEqual(Steps.statusText({}, 'ru'), '');
  assert.strictEqual(Steps.statusText(undefined, 'ru'), '');
});

test('the window keys in i18n.js match the dictionary of steps.js', () => {
  const dir = path.join(__dirname, '..', 'src', 'renderer');
  const ctx = {
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { language: 'en-US' },
    document: { documentElement: {}, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  const i = vm.runInContext(fs.readFileSync(path.join(dir, 'i18n.js'), 'utf8') + '\n;I18N', ctx);
  const keys = Object.keys(Steps.DICT.ru);
  assert.deepStrictEqual(Object.keys(Steps.DICT.en).sort(), keys.slice().sort());
  for (const lang of ['ru', 'en']) {
    i.setLang(lang);
    for (const k of keys) {
      assert.strictEqual(i.t(k, null, '__missing__'), Steps.DICT[lang][k], `${lang} ${k}`);
    }
  }
});

test('statusText: the context count is marked approximate only when asked', () => {
  assert.strictEqual(Steps.statusText({ step: 3, max: 12, ctxUsed: 8200, ctxMax: 131072, model: 'qwen' }, 'ru'), 'Шаг 3/12 · контекст 8.2k/131.1k · qwen');
  assert.strictEqual(Steps.statusText({ ctxUsed: 8200, ctxMax: 32768, approx: true }, 'en'), 'context ~8.2k/32.8k');
});

test('formatPlan: marks by status, unknown status is pending, strings are accepted', () => {
  const out = Steps.formatPlan([{ text: 'read', status: 'done' }, { text: 'edit', status: 'in_progress' }, 'test', { text: 'x', status: 'weird' }]);
  assert.deepStrictEqual(out, [
    { status: 'done', text: 'read', mark: '✔' },
    { status: 'in_progress', text: 'edit', mark: '▶' },
    { status: 'pending', text: 'test', mark: '☐' },
    { status: 'pending', text: 'x', mark: '☐' },
  ]);
  assert.deepStrictEqual(Steps.formatPlan(undefined), []);
});

// Real output of `node --test` on node v22.23.2 (captured on a three-test temp file; the paths are the temp folder).
// SPEC_* is the spec reporter, which is passed explicitly here; TAP_RED is the default reporter without a terminal.
// NOT_A_TEST_RUN is the output of a plain script: nothing to recognise.
const SPEC_GREEN = `✔ adds numbers (1.543048ms)
✔ second green (0.427619ms)
✔ third green (1.56466ms)
ℹ tests 3
ℹ suites 0
ℹ pass 3
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 303.429487
`;
const SPEC_RED = `✖ adds numbers (2.13404ms)
✔ green one (0.283394ms)
✖ throws (0.117545ms)
ℹ tests 3
ℹ suites 0
ℹ pass 1
ℹ fail 2
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 131.017959

✖ failing tests:

test at bad/b.test.js:3:1
✖ adds numbers (2.13404ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  
  2 !== 3
  
      at TestContext.<anonymous> (/tmp/hubtests/bad/b.test.js:3:37)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1047:25)
      at Test.start (node:internal/test_runner/test:944:17)
      at startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 2,
    expected: 3,
    operator: 'strictEqual',
    diff: 'simple'
  }

test at bad/b.test.js:5:1
✖ throws (0.117545ms)
  Error: boom here
      at TestContext.<anonymous> (/tmp/hubtests/bad/b.test.js:5:30)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1047:25)
      at Test.processPendingSubtests (node:internal/test_runner/test:744:18)
      at Test.postRun (node:internal/test_runner/test:1173:19)
      at Test.run (node:internal/test_runner/test:1101:12)
      at async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
`;
const TAP_RED = `TAP version 13
# Subtest: adds numbers
not ok 1 - adds numbers
  ---
  duration_ms: 2.042686
  type: 'test'
  location: '/tmp/hubtests/bad/b.test.js:3:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    
    2 !== 3
    
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 3
  actual: 2
  operator: 'strictEqual'
  stack: |-
    TestContext.<anonymous> (/tmp/hubtests/bad/b.test.js:3:37)
    Test.runInAsyncScope (node:async_hooks:214:14)
    Test.run (node:internal/test_runner/test:1047:25)
    Test.start (node:internal/test_runner/test:944:17)
    startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)
  ...
# Subtest: green one
ok 2 - green one
  ---
  duration_ms: 0.263964
  type: 'test'
  ...
# Subtest: throws
not ok 3 - throws
  ---
  duration_ms: 0.139879
  type: 'test'
  location: '/tmp/hubtests/bad/b.test.js:5:1'
  failureType: 'testCodeFailure'
  error: 'boom here'
  code: 'ERR_TEST_FAILURE'
  stack: |-
    TestContext.<anonymous> (/tmp/hubtests/bad/b.test.js:5:30)
    Test.runInAsyncScope (node:async_hooks:214:14)
    Test.run (node:internal/test_runner/test:1047:25)
    Test.processPendingSubtests (node:internal/test_runner/test:744:18)
    Test.postRun (node:internal/test_runner/test:1173:19)
    Test.run (node:internal/test_runner/test:1101:12)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
1..3
# tests 3
# suites 0
# pass 1
# fail 2
# cancelled 0
# skipped 0
# todo 0
# duration_ms 186.257588
`;
const NOT_A_TEST_RUN = `x
`;

test('nudgeLine: every kind in Russian and English, unknown kind, no kind', () => {
  const ru = {
    malformed: 'Ответ не разобрался: просит повторить',
    'no-query': 'Поиск без запроса: отправлен переделать',
    'tests-not-run': 'Правки без запуска тестов: отправлен запустить',
    'tests-failed': 'Тесты красные: отправлен чинить',
    vacuous: 'Пустые тесты: отправлен написать настоящие',
    'self-review': 'Просит перечитать свою работу',
    'diff-check': 'Поведение отличается от исходного: отправлен сверить',
    'second-review': 'Вторая проверка нашла замечания',
    plan: 'Сначала нужен план',
    matrix: 'Нужна матрица проверок',
    'strict-review': 'Строгая проверка нашла замечания',
    'no-edit': 'Правок нет: отправлен править',
    'bug-first': 'Сначала воспроизвести ошибку тестом',
    oracle: 'Сверка с ожиданием: отправлен исправить',
    reflect: 'Нет прогресса: просит осмотреться',
    regress: 'Последние правки сломали то, что работало',
    research: 'Разведка без результата: просит записать находку',
  };
  for (const [kind, text] of Object.entries(ru)) {
    assert.strictEqual(Steps.nudgeLine({ kind }, 'ru'), text, kind);
    assert.notStrictEqual(Steps.nudgeLine({ kind }, 'en'), text, `${kind} has an English text`);
    assert.ok(Steps.nudgeLine({ kind }, 'en').length > 0, kind);
  }
  assert.strictEqual(Steps.nudgeLine({ kind: 'tests-failed' }, 'en'), 'Tests are red: sent to fix them');
  assert.strictEqual(Steps.nudgeLine({ kind: 'no-edit' }, 'en'), 'No edits yet: sent to edit');
  assert.strictEqual(Steps.nudgeLine({ kind: 'magic' }, 'ru'), 'Отправлен на доработку');
  assert.strictEqual(Steps.nudgeLine({ kind: 'magic' }, 'en'), 'Sent back for rework');
  assert.strictEqual(Steps.nudgeLine({ kind: 'gateWhy' }, 'ru'), 'Отправлен на доработку', 'the reason key is not a kind');
  assert.strictEqual(Steps.nudgeLine({ text: 'x' }, 'ru'), null, 'an old event without kind is not shown');
  assert.strictEqual(Steps.nudgeLine({ kind: '' }, 'ru'), null);
  assert.strictEqual(Steps.nudgeLine({ kind: 5 }, 'ru'), null);
  assert.strictEqual(Steps.nudgeLine(null, 'ru'), null);
});

test('nudgeLine: gate takes the first non-empty line of the reason, cut to 160 characters', () => {
  assert.strictEqual(Steps.nudgeLine({ kind: 'gate', text: '\n  \nнет файла a.js\nдругое' }, 'ru'), 'Проверка не принята: нет файла a.js');
  assert.strictEqual(Steps.nudgeLine({ kind: 'gate', text: '' }, 'ru'), 'Проверка не принята');
  assert.strictEqual(Steps.nudgeLine({ kind: 'gate' }, 'en'), 'The check was not accepted');
  const long = Steps.nudgeLine({ kind: 'gate', text: 'я'.repeat(300) }, 'ru');
  assert.strictEqual(long, 'Проверка не принята: ' + 'я'.repeat(159) + '…');
});

test('eventLine: strict review shows the first two issues, nothing when ok', () => {
  assert.strictEqual(Steps.eventLine({ type: 'strict-review', ok: true, issues: [] }, 'ru'), null);
  assert.deepStrictEqual(
    Steps.eventLine({ type: 'strict-review', ok: false, issues: ['нет проверки границ', 'дубль', 'третье'] }, 'ru'),
    { text: 'Проверка нашла замечаний: 3: нет проверки границ · дубль', kind: 'warn' },
  );
  const long = Steps.eventLine({ type: 'strict-review', ok: false, issues: ['z'.repeat(150)] }, 'en');
  assert.strictEqual(long.text, 'The review found issues: 1: ' + 'z'.repeat(99) + '…');
});

test('eventLine: second review, diff check, length retry, cleanup', () => {
  assert.strictEqual(Steps.eventLine({ type: 'second-review', unmet: [] }, 'ru'), null);
  assert.deepStrictEqual(Steps.eventLine({ type: 'second-review', unmet: ['a'] }, 'ru'), { text: 'Вторая проверка нашла замечаний: 1', kind: 'warn' });
  assert.strictEqual(Steps.eventLine({ type: 'diff-check', count: 0 }, 'ru'), null);
  assert.deepStrictEqual(Steps.eventLine({ type: 'diff-check', count: 2, diffs: [] }, 'ru'), { text: 'Поведение отличается от исходного: 2', kind: 'warn' });
  assert.deepStrictEqual(Steps.eventLine({ type: 'length-retry', step: 4 }, 'en'), { text: 'The reply was cut off; retrying in smaller parts', kind: 'warn' });
  assert.strictEqual(Steps.eventLine({ type: 'cleanup', removed: [] }, 'ru'), null);
  assert.deepStrictEqual(Steps.eventLine({ type: 'cleanup', removed: ['a.test.js', 'b.test.js'] }, 'ru'), { text: 'Убраны черновые тесты: 2', kind: 'warn' });
});

test('eventLine: spec - counts, behaviour and preserve requirements, error, no kinds', () => {
  const spec = {
    type: 'spec',
    requirements: [{ id: 'R1', kind: 'behaviour' }, { id: 'R2', kind: 'preserve' }, { id: 'R3', kind: 'quality' }],
  };
  assert.deepStrictEqual(Steps.eventLine(spec, 'ru'), { text: 'Из задачи выделено требований: 3 (тестами проверяется 2)', kind: '' });
  assert.strictEqual(Steps.eventLine(spec, 'en').text, 'Requirements taken from the task: 3 (tests check 2)');
  assert.deepStrictEqual(
    Steps.eventLine({ type: 'spec', requirements: [{ id: 'R1' }, { id: 'R2' }] }, 'ru'),
    { text: 'Из задачи выделено требований: 2 (тестами проверяется 2)', kind: '' },
    'without kinds every requirement is checked',
  );
  assert.deepStrictEqual(Steps.eventLine({ type: 'spec', error: 'bad json', requirements: [] }, 'ru'), {
    text: 'Требования выделить не удалось, работа без приёмки',
    kind: 'warn',
  });
});

test('eventLine: dispute - a wrong test is dropped (reason cut to 120), otherwise kept; best state; unknown type', () => {
  assert.deepStrictEqual(
    Steps.eventLine({ type: 'dispute', id: 'R2', verdict: 'test_wrong', reason: 'тест проверяет старое поведение' }, 'ru'),
    { text: 'Тест требования R2 снят: тест проверяет старое поведение', kind: 'warn' },
  );
  assert.deepStrictEqual(Steps.eventLine({ type: 'dispute', id: 'R3', verdict: 'code_wrong', reason: 'x' }, 'en'), { text: 'Test R3 kept', kind: 'warn' });
  assert.strictEqual(Steps.eventLine({ type: 'dispute', id: 'R4', verdict: 'test_wrong', reason: 'r'.repeat(200) }, 'ru').text.length, 'Тест требования R4 снят: '.length + 120);
  assert.strictEqual(Steps.eventLine({ type: 'best-state', restored: false, to: 'a1' }, 'ru'), null);
  assert.deepStrictEqual(Steps.eventLine({ type: 'best-state', restored: true, to: 'a1' }, 'ru'), { text: 'Возвращено лучшее проверенное состояние (a1)', kind: 'warn' });
  assert.deepStrictEqual(Steps.eventLine({ type: 'nudge', kind: 'plan' }, 'ru'), { text: 'Сначала нужен план', kind: 'warn' });
  assert.strictEqual(Steps.eventLine({ type: 'nudge', read: 0, need: 0 }, 'ru'), null, 'engine nudge without kind');
  assert.strictEqual(Steps.eventLine({ type: 'phase', key: 'x' }, 'ru'), null);
  assert.strictEqual(Steps.eventLine({ type: 'made-up' }, 'ru'), null);
  assert.strictEqual(Steps.eventLine(undefined, 'ru'), null);
});

test('statusText: new fields in their order, the same line as before without them', () => {
  const full = { step: 12, max: 150, elapsedSec: 220, edits: 4, tests: 'red', failCount: 2, reqs: { pass: 5, total: 7 }, ctxUsed: 18000, ctxMax: 131072, tps: 118, model: 'qwen' };
  assert.strictEqual(Steps.statusText(full, 'ru'), 'Шаг 12/150 · 3:40 · правок 4 · тесты: 2 красных · требования 5/7 · контекст 18k/131.1k · 118 ток/с · qwen');
  assert.strictEqual(Steps.statusText(full, 'en'), 'Step 12/150 · 3:40 · edits 4 · tests: 2 red · requirements 5/7 · context 18k/131.1k · 118 tok/s · qwen');
  assert.strictEqual(Steps.statusText({ tests: 'red' }, 'ru'), 'тесты красные');
  assert.strictEqual(Steps.statusText({ tests: 'green', edits: 0, reqs: { pass: 0, total: 0 } }, 'en'), 'tests green');
  assert.strictEqual(Steps.statusText({ elapsedSec: 5, edits: 0, tests: 'none' }, 'ru'), '0:05');
  assert.strictEqual(Steps.statusText({ elapsedSec: 3725 }, 'ru'), '62:05');
  assert.strictEqual(Steps.statusText({ edits: 'x' }, 'ru'), '', 'a non-number is not shown');
});

test('testSummary: real output of a green run (spec reporter)', () => {
  assert.deepStrictEqual(Steps.testSummary(SPEC_GREEN), { ok: true, pass: 3, fail: 0, failed: [] });
});

test('testSummary: real output with two failures (spec reporter): names and first lines, no duplicates', () => {
  const r = Steps.testSummary(SPEC_RED);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.pass, 1);
  assert.strictEqual(r.fail, 2);
  assert.deepStrictEqual(r.failed, [
    { name: 'adds numbers', firstLine: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:' },
    { name: 'throws', firstLine: 'Error: boom here' },
  ]);
});

test('testSummary: real output with two failures (TAP, default reporter without a terminal)', () => {
  const r = Steps.testSummary(TAP_RED);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.pass, 1);
  assert.strictEqual(r.fail, 2);
  assert.deepStrictEqual(r.failed.map((f) => f.name), ['adds numbers', 'throws']);
  assert.strictEqual(r.failed[0].firstLine, 'Expected values to be strictly equal:');
  assert.strictEqual(r.failed[1].firstLine, "error: 'boom here'");
});

test('testSummary: output that is not a test run gives nulls', () => {
  assert.deepStrictEqual(Steps.testSummary(NOT_A_TEST_RUN), { ok: null, pass: null, fail: null, failed: [] });
  assert.deepStrictEqual(Steps.testSummary(undefined), { ok: null, pass: null, fail: null, failed: [] });
});

test('testSummary: failures are capped at 20 and the first line at 160 characters', () => {
  const many = Array.from({ length: 25 }, (_, i) => `✖ t${i} (1ms)\n  Error: e${i}`).join('\n') + '\nℹ pass 0\nℹ fail 25\n';
  const r = Steps.testSummary(many);
  assert.strictEqual(r.failed.length, 20);
  assert.strictEqual(r.ok, false);
  const long = Steps.testSummary('✖ big (1ms)\n  Error: ' + 'q'.repeat(300) + '\nℹ pass 0\nℹ fail 1\n');
  assert.ok(long.failed[0].firstLine.length <= 160);
});

test('reqRows: marks of the requirements from the spec, the gate and the dropped tests', () => {
  const spec = {
    type: 'spec',
    requirements: [
      { id: 'R1', quote: 'короткое' },
      { id: 'R2', quote: 'Q'.repeat(120) },
      { id: 'R3', quote: 'третье', status: 'retired' },
      { id: 'R4', quote: 'четвёртое' },
      { id: 'R5', quote: 'пятое' },
    ],
  };
  const gate = { type: 'gate', accept: { total: 4, pass: 2, failed: [{ id: 'R4', quote: 'четвёртое' }] } };
  const rows = Steps.reqRows(spec, gate, new Set(['R5']));
  assert.deepStrictEqual(rows.map((r) => r.mark), ['pass', 'pass', 'retired', 'fail', 'retired']);
  assert.strictEqual(rows[0].quote, 'короткое');
  assert.strictEqual(rows[1].quote, 'Q'.repeat(89) + '…');
  assert.deepStrictEqual(Steps.reqRows(spec, null, ['R1']).map((r) => r.mark), ['retired', 'idle', 'retired', 'idle', 'idle']);
  assert.deepStrictEqual(Steps.reqRows(spec, { accept: { total: 0, pass: 0, failed: [] } }, []).map((r) => r.mark), ['idle', 'idle', 'retired', 'idle', 'idle']);
  assert.deepStrictEqual(Steps.reqRows({ requirements: [{ id: 'A', quote: 'a' }] }, null, ['A']), [{ id: 'A', quote: 'a', mark: 'retired' }]);
  assert.deepStrictEqual(Steps.reqRows({ type: 'spec' }, gate, []), []);
  assert.deepStrictEqual(Steps.reqRows(null, null, []), []);
});

test('groupSteps: two or more routine cards in a row make one group, others stay single', () => {
  const cards = [
    { name: 'ws_read' }, { name: 'ws_read' }, { name: 'ws_edit' }, { name: 'ws_search' },
    { name: 'ws_find' }, { name: 'ws_tree' }, { name: 'ws_edit' }, { name: 'ws_read' },
  ];
  assert.deepStrictEqual(Steps.groupSteps(cards), [
    { type: 'routine', indexes: [0, 1], count: 2 },
    { type: 'single', index: 2 },
    { type: 'routine', indexes: [3, 4, 5], count: 3 },
    { type: 'single', index: 6 },
    { type: 'single', index: 7 },
  ]);
  assert.deepStrictEqual(Steps.groupSteps([{ name: 'ws_read', id: 'a' }]), [{ type: 'single', index: 0 }]);
  assert.deepStrictEqual(Steps.groupSteps([]), []);
  assert.deepStrictEqual(Steps.groupSteps(undefined), []);
});

test('routineLine: reads, searches and the plural forms in Russian', () => {
  assert.strictEqual(Steps.routineLine(['ws_read', 'ws_read', 'ws_search'], 'ru'), 'Прочитал 2 файла, поисков: 1');
  assert.strictEqual(Steps.routineLine(['ws_read', 'ws_read_result'], 'ru'), 'Прочитал 2 файла');
  assert.strictEqual(Steps.routineLine(['ws_read'], 'ru'), 'Прочитал 1 файл');
  assert.strictEqual(Steps.routineLine(Array(5).fill('ws_read'), 'ru'), 'Прочитал 5 файлов');
  assert.strictEqual(Steps.routineLine(Array(21).fill('ws_read'), 'ru'), 'Прочитал 21 файл');
  assert.strictEqual(Steps.routineLine(Array(12).fill('ws_read'), 'ru'), 'Прочитал 12 файлов');
  assert.strictEqual(Steps.routineLine(['ws_tree', 'ws_find'], 'ru'), 'Смотрел проект: 2 действий');
  assert.strictEqual(Steps.routineLine(['ws_read', 'ws_find', 'ws_find'], 'en'), 'Read 1 file, searches: 2');
  assert.strictEqual(Steps.routineLine(['ws_read', 'ws_read'], 'en'), 'Read 2 files');
  assert.strictEqual(Steps.routineLine(['ws_tree', 'ws_tree', 'ws_tree'], 'en'), 'Looked through the project: 3 actions');
});

test('waitText: nothing before 5 s, then the model or the GPU', () => {
  assert.strictEqual(Steps.waitText(4999, false, 'ru'), null);
  assert.strictEqual(Steps.waitText(undefined, false, 'ru'), null);
  assert.strictEqual(Steps.waitText(5000, false, 'ru'), 'Модель загружается');
  assert.strictEqual(Steps.waitText(5000, true, 'ru'), 'Жду видеокарту');
  assert.strictEqual(Steps.waitText(9000, false, 'en'), 'Loading the model');
  assert.strictEqual(Steps.waitText(9000, true, 'en'), 'Waiting for the GPU');
});

test('doneSummary: the parts that are there, warn and problems', () => {
  const full = {
    type: 'done',
    checks: { visible: { ran: true, ok: true }, accept: { total: 7, pass: 6 }, limits: [{ ok: true }, { ok: true }] },
    verified: true,
    problems: [],
  };
  assert.deepStrictEqual(Steps.doneSummary(full, 'ru'), { text: 'Проверено: тесты зелёные, требования 6/7, лимиты выполнены', warn: false, problems: [] });
  assert.strictEqual(Steps.doneSummary(full, 'en').text, 'Checked: tests green, requirements 6/7, limits met');
  const bad = { ...full, checks: { visible: { ran: true, ok: false }, limits: [{ ok: true }, { ok: false }] }, verified: false, problems: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'] };
  assert.deepStrictEqual(Steps.doneSummary(bad, 'ru'), { text: 'Проверено: тесты красные, лимит нарушен', warn: true, problems: ['p1', 'p2', 'p3', 'p4', 'p5'] });
  assert.deepStrictEqual(Steps.doneSummary({ checks: { visible: { ran: false } }, verified: undefined }, 'ru'), { text: '', warn: false, problems: [] });
  assert.deepStrictEqual(Steps.doneSummary({ checks: { limits: { ok: false } } }, 'en'), { text: 'Checked: limit broken', warn: false, problems: [] });
  assert.deepStrictEqual(Steps.doneSummary({ checks: { limits: 'strange' }, verified: false }, 'ru'), { text: '', warn: true, problems: [] });
  assert.deepStrictEqual(Steps.doneSummary(undefined, 'ru'), { text: '', warn: false, problems: [] });
});

test('gpuLine: the video memory of the machine in one line, empty without data', () => {
  const sys = { gpu: { name: 'RTX', usedMb: 6656, totalMb: 16384 } };
  assert.strictEqual(Steps.gpuLine(sys, 'ru'), 'GPU 6,5/16,0 ГБ · свободно');
  assert.strictEqual(Steps.gpuLine(sys, 'en'), 'GPU 6.5/16.0 GB · free');
  assert.strictEqual(Steps.gpuLine({ gpu: { usedMb: 2048, totalMb: 16384 } }, 'ru'), 'GPU 2,0/16,0 ГБ · свободно');
  assert.strictEqual(Steps.gpuLine({ gpu: null }, 'ru'), '');
  assert.strictEqual(Steps.gpuLine({ loaded: [] }, 'en'), '');
  assert.strictEqual(Steps.gpuLine({ gpu: { usedMb: 1, totalMb: 0 } }, 'en'), '');
  assert.strictEqual(Steps.gpuLine(undefined, 'ru'), '');
});

test('isBudgetStop: the step limit is a stop, not an error', () => {
  assert.strictEqual(Steps.isBudgetStop({ problems: ['too many steps'], content: 'x' }), true);
  assert.strictEqual(Steps.isBudgetStop({ content: 'Stopped after 40 steps. Actions: ws_read' }), true);
  assert.strictEqual(Steps.isBudgetStop({ problems: ['tests red'], content: 'Done' }), false);
  assert.strictEqual(Steps.isBudgetStop({ content: 'The model says: Stopped after the fix' }), false);
  assert.strictEqual(Steps.isBudgetStop({}), false);
  assert.strictEqual(Steps.isBudgetStop(null), false);
});

test('isRoutineTool: reads and searches are routine, edits are not', () => {
  for (const n of ['ws_read', 'ws_search', 'ws_find', 'ws_tree', 'ws_read_result']) assert.strictEqual(Steps.isRoutineTool(n), true, n);
  for (const n of ['ws_edit', 'ws_write', 'ws_test', 'ws_run', 'ws_task']) assert.strictEqual(Steps.isRoutineTool(n), false, n);
});
