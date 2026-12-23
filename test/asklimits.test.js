// the size limit of a written file (pages, words, chars, lines) and the audit points under a code ban.
// Pure functions and small temp folders; no model calls.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const asklimits = require('../src/main/asklimits');
const audit = require('../src/main/audit');

const { parseLimits, measure, createTextLimits, codeBan, writeTargets, createExempt } = asklimits;

const tmpRoot = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asklimits-proj-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
};
const wsOf = (root) => ({ root: () => root });
const lines = (n, s = 'x') => Array.from({ length: n }, () => s).join('\n');

test('parseLimits: Russian upper bounds with the file of the sentence', () => {
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не длиннее одной страницы.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, до 200 слов.'), [{ unit: 'words', n: 200, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Файл otchet.md, не больше 1500 знаков.'), [{ unit: 'chars', n: 1500, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Файл otchet.md, не больше 1 500 знаков.'), [{ unit: 'chars', n: 1500, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши notes.txt, максимум 10 строк.'), [{ unit: 'lines', n: 10, names: ['notes.txt'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не более 2 страниц.'), [{ unit: 'page', n: 2, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не длиннее страницы.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, уложись в двух страницах.'),[{ unit: 'page', n: 2, names: ['otchet.md'], scoped: false }]);
});

test('parseLimits: Ukrainian and English upper bounds', () => {
  assert.deepStrictEqual(parseLimits('Напиши zvit.md, щонайбільше однієї сторінки.'), [{ unit: 'page', n: 1, names: ['zvit.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши zvit.md, не більше ніж 300 слів.'), [{ unit: 'words', n: 300, names: ['zvit.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши zvit.md, не більше 2 сторінок.'), [{ unit: 'page', n: 2, names: ['zvit.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Write report.md, no longer than one page.'), [{ unit: 'page', n: 1, names: ['report.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Write report.md in at most 2 pages.'), [{ unit: 'page', n: 2, names: ['report.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Write report.md, up to 150 characters.'), [{ unit: 'chars', n: 150, names: ['report.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Write report.md, 200 words max.'), [{ unit: 'words', n: 200, names: ['report.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Write report.md, no more than three pages.'), [{ unit: 'page', n: 3, names: ['report.md'], scoped: false }]);
});

test('parseLimits: lower bounds, numbers of a line, and a line without a number do not count', () => {
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не меньше 200 слов.'), []);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, минимум 2 страницы.'), []);
  assert.deepStrictEqual(parseLimits('Write report.md, at least 2 pages.'), []);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, до строки 12.'), []);
});

test('parseLimits: a limit of a reply in the chat or of each part is scoped (cannot be checked on the file)', () => {
  const each = parseLimits('Напиши otchet.md, не длиннее одной страницы на каждый раздел.');
  assert.strictEqual(each.length, 1);
  assert.strictEqual(each[0].scoped, true);
  const part = parseLimits('Напиши otchet.md, не длиннее 2 страниц в каждом разделе.');
  assert.strictEqual(part[0].scoped, true);
  const chat = parseLimits('Ответ в чате не длиннее 100 знаков.');
  assert.strictEqual(chat[0].scoped, true);
  assert.deepStrictEqual(chat[0].names, []);
  const commit = parseLimits('Сообщение коммита не длиннее 72 знаков.');
  assert.strictEqual(commit[0].scoped, true);
  const chars = parseLimits('Напиши otchet.md, не больше 300 знаков в одной строке.');
  assert.strictEqual(chars[0].scoped, true);
});

test('parseLimits: a line break inside a sentence does not split it; a blank line does; the dot in a file name does not', () => {
  const one = parseLimits('Напиши otchet.md,\nне длиннее одной страницы.');
  assert.deepStrictEqual(one, [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  const two = parseLimits('Напиши otchet.md.\n\nНе длиннее одной страницы.');
  assert.deepStrictEqual(two, [{ unit: 'page', n: 1, names: [], scoped: false }]);
});

test('measure: pages count the wrapped lines of a sheet, blank lines and trailing blank lines', () => {
  assert.strictEqual(measure('x'.repeat(190) + '\nshort', 'page'), 3);
  assert.strictEqual(measure('я'.repeat(200) + '\nshort', 'page'), 4);
  assert.strictEqual(measure('short\n\n\n', 'page'), 1);
  assert.strictEqual(measure(lines(82), 'page'), 82);
  assert.strictEqual(measure('a\r\nb\r\n', 'lines'), 2);
});

test('measure: words are tokens with a letter or a digit; chars are code points without line breaks; lines are non-empty', () => {
  assert.strictEqual(measure('Один два - # | — три 4', 'words'), 4);
  assert.strictEqual(measure('ab\ncd', 'chars'), 4);
  assert.strictEqual(measure('😀😀\nx', 'chars'), 3);
  assert.strictEqual(measure('a\n\nb\n  \nc', 'lines'), 3);
});

test('codeBan: a full ban is true in three languages', () => {
  for (const t of ['Код не меняй. Исправь журнал.', 'Не меняйте код.', 'Код не трогай', 'Не трогай код', 'Код менять нельзя', 'Ничего не меняй',
    'Код не чіпай.', 'Не чіпай код', 'Код не змінюй', 'Нічого не змінюй', 'Do not change the code.', "Don't modify the code", 'Do not touch any code', 'Do not change anything.', 'No code changes']) {
    assert.strictEqual(codeBan(t), true, t);
  }
});

test('codeBan: a ban on part of the code, an exception, or a ban of other things is false', () => {
  for (const t of ['Не меняй код тестов.', 'Do not change the code in tests.', 'Ничего не меняй в конфиге.', 'Код не меняй, кроме config.js.', 'Do not change the code, except the tests.', 'Просто исправь код.']) {
    assert.strictEqual(codeBan(t), false, t);
  }
});

test('writeTargets: the file names next to a write verb, as path and as basename; a far name and a plain mention do not count', () => {
  const t = writeTargets('Напиши otchet.md и положи в docs/notes.txt. Журнал zhurnal.txt не трогай.');
  assert.ok(t.has('otchet.md'));
  assert.ok(t.has('docs/notes.txt'));
  assert.ok(t.has('notes.txt'));
  assert.ok(!t.has('zhurnal.txt'));
  const far = writeTargets('Напиши ' + 'а'.repeat(90) + ' far.md');
  assert.ok(!far.has('far.md'));
});

test('a file that is named in the task as written is not covered by a code ban', () => {
  const t = writeTargets('Write report.md. Код не меняй.');
  assert.ok(t.has('report.md'));
});

test('createTextLimits: two changed files and no name in the task: silent', () => {
  const root = tmpRoot({ 'a.md': lines(80), 'b.md': lines(80) });
  const tl = createTextLimits({ workspace: wsOf(root), taskText: () => 'Напиши отчёт, не длиннее одной страницы.' });
  const edits = [{ path: 'a.md', id: 1, created: true }, { path: 'b.md', id: 2, created: true }];
  assert.strictEqual(tl.askBack(edits), '');
  assert.strictEqual(tl.report(edits, 'Russian'), '');
});

test('createTextLimits: the name in the task picks the file; askBack gives the number once; report gives the line', () => {
  const root = tmpRoot({ 'a.md': lines(5), 'b.md': lines(80) });
  const tl = createTextLimits({ workspace: wsOf(root), taskText: () => 'Напиши b.md, не длиннее одной страницы.' });
  const edits = [{ path: 'a.md', id: 1, created: true }, { path: 'b.md', id: 2, created: true }];
  const text = tl.askBack(edits);
  assert.strictEqual(text, 'b.md is longer than the task allows (1 page): it takes about 80 lines on the page, a page is about 57 lines of 95 characters. Shorten the file, keeping what the task asks for, then report.');
  assert.strictEqual(tl.askBack(edits), '');
  assert.strictEqual(tl.report(edits, 'Russian'), 'Объём больше заданного: b.md: около 80 строк на листе при странице в 57.');
});

test('createTextLimits: a short file does not set the flag, so a later long one is still asked about', () => {
  const root = tmpRoot({ 'c.md': 'ok\n' });
  const tl = createTextLimits({ workspace: wsOf(root), taskText: () => 'Напиши c.md, не длиннее одной страницы.' });
  const edits = [{ path: 'c.md', id: 1, created: true }];
  assert.strictEqual(tl.askBack(edits), '');
  fs.writeFileSync(path.join(root, 'c.md'), lines(70));
  assert.match(tl.askBack(edits), /^c\.md is longer than the task allows \(1 page\)/);
});

test('createTextLimits: words in English and Russian, Ukrainian report lines', () => {
  const root = tmpRoot({ 'report.md': 'word '.repeat(260), 'otchet.md': 'слово '.repeat(260) });
  const en = createTextLimits({ workspace: wsOf(root), taskText: () => 'Write report.md, 200 words max.' });
  const edits = [{ path: 'report.md', id: 1, created: true }];
  assert.strictEqual(en.askBack(edits), 'report.md is longer than the task allows: 260 words, the limit is 200. Shorten the file, keeping what the task asks for, then report.');
  assert.strictEqual(en.report(edits, 'English'), 'The size is over the task: report.md: 260 words against the limit of 200.');
  const ru = createTextLimits({ workspace: wsOf(root), taskText: () => 'Напиши otchet.md, до 200 слов.' });
  const e2 = [{ path: 'otchet.md', id: 1, created: true }];
  assert.strictEqual(ru.report(e2, 'Russian'), 'Объём больше заданного: otchet.md: слов 260 при пределе 200.');
  assert.strictEqual(ru.report(e2, 'Ukrainian'), 'Обсяг більший за заданий: otchet.md: слів 260 при межі 200.');
});

test('createTextLimits: a file within the limit, a page within 10%, and a non-text file give nothing', () => {
  const root = tmpRoot({ 'ok.md': lines(62), 'code.js': lines(300) });
  const tl = createTextLimits({ workspace: wsOf(root), taskText: () => 'Напиши ok.md, не длиннее одной страницы.' });
  assert.strictEqual(tl.report([{ path: 'ok.md', id: 1, created: true }], 'Russian'), '');
  assert.strictEqual(tl.askBack([{ path: 'code.js', id: 2, created: true }]), '');
  fs.writeFileSync(path.join(root, 'ok.md'), lines(63));
  assert.strictEqual(tl.report([{ path: 'ok.md', id: 1, created: true }], 'Russian'), 'Объём больше заданного: ok.md: около 63 строк на листе при странице в 57.');
});

test('createTextLimits: an unknown language falls back to English and a broken task text gives nothing', () => {
  const root = tmpRoot({ 'a.md': lines(80) });
  const tl = createTextLimits({ workspace: wsOf(root), taskText: () => 'Напиши a.md, не длиннее одной страницы.' });
  assert.match(tl.report([{ path: 'a.md', id: 1, created: true }], 'Klingon'), /^The size is over the task: a\.md: about 80 lines/);
  const broken = createTextLimits({ workspace: wsOf(root), taskText: () => { throw new Error('x'); } });
  assert.strictEqual(broken.askBack([{ path: 'a.md', id: 1, created: true }]), '');
  assert.strictEqual(broken.report([{ path: 'a.md', id: 1, created: true }], 'Russian'), '');
});

test('createExempt: a violated point on a file the task does not write, under a ban, not changed in the run: exempt', () => {
  const item = { id: 'A1', rule: 'Журнал должен вести строки', doc_file: 'task', doc_line: 0, quote: 'Журнал zhurnal.txt не трогай', code_file: 'zhurnal.txt', code_line: 1, status: 'violated', note: 'нет строки' };
  const text = 'Исправь src/app.js. Код не меняй.';
  const ex = createExempt({ taskText: () => text, edits: () => [{ path: 'src/app.js', id: 1, created: false }] });
  assert.strictEqual(ex(item), true);
});

test('createExempt: no ban, a changed file, a requested file, a report rule, a status not violated, no code file: not exempt', () => {
  const item = { id: 'A1', rule: 'Журнал должен вести строки', doc_file: 'task', doc_line: 0, quote: 'Журнал zhurnal.txt не трогай', code_file: 'zhurnal.txt', code_line: 1, status: 'violated', note: 'нет строки' };
  const edits = () => [{ path: 'src/app.js', id: 1, created: false }];
  assert.strictEqual(createExempt({ taskText: () => 'Исправь src/app.js.', edits })(item), false, 'no ban');
  assert.strictEqual(createExempt({ taskText: () => 'Код не меняй.', edits: () => [{ path: 'zhurnal.txt', id: 1, created: false }] })(item), false, 'changed');
  assert.strictEqual(createExempt({ taskText: () => 'Код не меняй. Напиши zhurnal.txt.', edits })(item), false, 'requested');
  const report = { ...item, rule: 'В конце напиши причину', quote: 'Код не меняй' };
  assert.strictEqual(createExempt({ taskText: () => 'Код не меняй.', edits })(report), false, 'report rule');
  assert.strictEqual(createExempt({ taskText: () => 'Код не меняй.', edits })({ ...item, status: 'missing' }), false, 'missing');
  assert.strictEqual(createExempt({ taskText: () => 'Код не меняй.', edits })({ ...item, code_file: '' }), false, 'no code file');
  assert.strictEqual(createExempt({ taskText: () => 'Код не меняй.', edits })(undefined), false, 'no item');
});

test('createExempt: a broken task text gives false, never throws', () => {
  const ex = createExempt({ taskText: () => { throw new Error('x'); }, edits: () => [] });
  assert.strictEqual(ex({ status: 'violated', code_file: 'a.js' }), false);
});

test('audit state: an exempt point is not "not done" and not "not confirmed"; the others stay', () => {
  const a = { id: 'A1', rule: 'Журнал', status: 'violated', code_file: 'zhurnal.txt' };
  const b = { id: 'A2', rule: 'Код', status: 'violated', code_file: 'src/app.js' };
  const exempt = (it) => Boolean(it) && it.code_file === 'zhurnal.txt';
  const st = audit.createAuditState({ rounds: 2, exempt });
  st.setItems([a, b]);
  st.record({ violated: [{ item: a, note: 'n' }, { item: b, note: 'n' }], unanswered: [] }, 1);
  assert.deepStrictEqual(st.problems(1), ['not done (audit A2): Код']);
  const st2 = audit.createAuditState({ rounds: 2, exempt });
  st2.setItems([a, b]);
  st2.record({ violated: [], unanswered: ['A1', 'A2'] }, 1);
  assert.deepStrictEqual(st2.problems(1), ['not confirmed (audit A2): Код']);
  const st3 = audit.createAuditState({ rounds: 2, exempt });
  st3.setItems([a]);
  assert.deepStrictEqual(st3.problems(0), []);
  assert.strictEqual(st3.items().length, 1, 'items() still gives everything');
});

test('audit state: without exempt the behaviour is the same as before', () => {
  const a = { id: 'A1', rule: 'Журнал', status: 'violated', code_file: 'zhurnal.txt' };
  const st = audit.createAuditState({ rounds: 2 });
  st.setItems([a]);
  st.record({ violated: [{ item: a, note: 'n' }], unanswered: [] }, 1);
  assert.deepStrictEqual(st.problems(1), ['not done (audit A1): Журнал']);
});

test('parseLimits: page counts in words (одну, одна, одній, две, дві, три), страничку/страничка', () => {
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, уложись в одну страницу.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, максимум две страницы.'), [{ unit: 'page', n: 2, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, максимум одна страница.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши zvit.md, не більше ніж дві сторінки.'), [{ unit: 'page', n: 2, names: ['zvit.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши zvit.md, не більше ніж три сторінки.'), [{ unit: 'page', n: 3, names: ['zvit.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши zvit.md, щонайбільше одній сторінці.'), [{ unit: 'page', n: 1, names: ['zvit.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не длиннее одной страницы.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не длиннее страничку.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не длиннее страничка.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
});

test('parseLimits: a page without a number after до/under/up to is not a limit; with a number it still is', () => {
  assert.deepStrictEqual(parseLimits('Прокрути до страницы настроек.'), []);
  assert.deepStrictEqual(parseLimits('Напиши zvit.md, перенеси это до сторінки входу.'), []);
  assert.deepStrictEqual(parseLimits('Write report.md, link up to page titles.'), []);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, до 1 страницы.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, до одной страницы.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Напиши otchet.md, не длиннее страницы.'), [{ unit: 'page', n: 1, names: ['otchet.md'], scoped: false }]);
  assert.deepStrictEqual(parseLimits('Write report.md, no longer than a page.'), [{ unit: 'page', n: 1, names: ['report.md'], scoped: false }]);
});

test('parseLimits: quotes are a scope word (cannot be checked on the file)', () => {
  const ru = parseLimits('Приведи не больше 3 строк цитат.');
  assert.deepStrictEqual(ru, [{ unit: 'lines', n: 3, names: [], scoped: true }]);
  const uk = parseLimits('Цитати не довші 2 рядків.');
  assert.deepStrictEqual(uk, [{ unit: 'lines', n: 2, names: [], scoped: true }]);
  const en = parseLimits('Quotes no longer than 2 lines.');
  assert.deepStrictEqual(en, [{ unit: 'lines', n: 2, names: [], scoped: true }]);
});

test('lines taken from something are not the size of the file', () => {
  const { parseLimits: pl } = require('../src/main/asklimits');
  assert.deepStrictEqual(pl('Приведи не больше 3 строк из журнала. Add at most 5 lines of code.'), []);
  assert.strictEqual(pl('Напиши отчёт не больше 30 строк.').length, 1);
});
