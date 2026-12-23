const test = require('node:test');
const assert = require('node:assert');
const audit = require('../src/main/audit');

const FILES = [
  { path: 'src/a.js', text: 'const x = 1;\nfunction doWork() {\n  return x + 2;\n}\n' },
  { path: 'lib/b.js', text: 'module.exports = {};\n' },
];

test('правило (а): file из files и целая строка в пределах файла — обосновано', () => {
  const v = [{ item: { id: 1 }, note: 'n', evidence: { file: 'src/a.js', line: 3 } }];
  const r = audit.groundedViolations(v, FILES);
  assert.strictEqual(r.grounded.length, 1);
  assert.strictEqual(r.ungrounded.length, 0);
});

test('правило (а): ./ и обратные слеши нормализуются', () => {
  const v = [{ item: { id: 1 }, note: 'n', evidence: { file: './src\\a.js', line: 1 } }];
  assert.strictEqual(audit.groundedViolations(v, FILES).grounded.length, 1);
});

test('правило (а): строка вне файла — не обосновано', () => {
  const v = [{ item: { id: 1 }, note: 'n', evidence: { file: 'src/a.js', line: 5 } }];
  assert.strictEqual(audit.groundedViolations(v, FILES).ungrounded.length, 1);
  const v0 = [{ item: { id: 1 }, note: 'n', evidence: { file: 'src/a.js', line: 0 } }];
  assert.strictEqual(audit.groundedViolations(v0, FILES).ungrounded.length, 1);
});

test('правило (а): выдуманный файл — не обосновано', () => {
  const v = [{ item: { id: 1 }, note: 'n', evidence: { file: 'src/ghost.js', line: 1 } }];
  assert.strictEqual(audit.groundedViolations(v, FILES).ungrounded.length, 1);
});

test('правило (б): точная цитата из текста файла — обосновано, номер строки в начале цитаты снимается', () => {
  const v = [{ item: { id: 1 }, note: 'n', evidence: { quote: 'return x + 2;' } }];
  assert.strictEqual(audit.groundedViolations(v, FILES).grounded.length, 1);
  const v2 = [{ item: { id: 1 }, note: 'n', evidence: { quote: '3| return x + 2;' } }];
  assert.strictEqual(audit.groundedViolations(v2, FILES).grounded.length, 1);
});

test('правило (б): выдуманная цитата или короче 8 символов — не обосновано', () => {
  const v = [{ item: { id: 1 }, note: 'n', evidence: { quote: 'return y * 9;' } }];
  assert.strictEqual(audit.groundedViolations(v, FILES).ungrounded.length, 1);
  const short = [{ item: { id: 1 }, note: 'n', evidence: { quote: 'return' } }];
  assert.strictEqual(audit.groundedViolations(short, FILES).ungrounded.length, 1);
});

test('правило (в): "путь:номер" в note для файла из files — обосновано; номер вне файла — нет', () => {
  const ok = [{ item: { id: 1 }, note: 'нет проверки в lib/b.js:1', evidence: null }];
  assert.strictEqual(audit.groundedViolations(ok, FILES).grounded.length, 1);
  const bad = [{ item: { id: 1 }, note: 'нет проверки в lib/b.js:9', evidence: null }];
  assert.strictEqual(audit.groundedViolations(bad, FILES).ungrounded.length, 1);
  const other = [{ item: { id: 1 }, note: 'см. other/x.js:1', evidence: null }];
  assert.strictEqual(audit.groundedViolations(other, FILES).ungrounded.length, 1);
});

test('замечание без file, line, quote и без "путь:номер" — не обосновано', () => {
  const v = [{ item: { id: 1 }, note: 'всё плохо' }];
  const r = audit.groundedViolations(v, FILES);
  assert.strictEqual(r.grounded.length, 0);
  assert.strictEqual(r.ungrounded.length, 1);
  assert.strictEqual(r.ungrounded[0].item.id, 1);
});

test('parseReview без evidence даёт прежнюю форму {item, note}', () => {
  const items = [{ id: 'r1', rule: 'a' }, { id: 'r2', rule: 'b' }];
  const text = JSON.stringify({ items: [{ n: 1, status: 'violated', note: 'bad' }, { n: 2, status: 'holds', note: 'ok' }] });
  const r = audit.parseReview(text, items);
  assert.deepStrictEqual(r.violated, [{ item: items[0], note: 'bad' }]);
  assert.deepStrictEqual(Object.keys(r.violated[0]).sort(), ['item', 'note']);
});

test('parseReview с file/quote добавляет evidence только у violated', () => {
  const items = [{ id: 'r1', rule: 'a' }, { id: 'r2', rule: 'b' }];
  const text = JSON.stringify({ items: [
    { n: 1, status: 'violated', note: 'bad', file: 'src/a.js', line: 2, quote: 'function doWork() {' },
    { n: 2, status: 'violated', note: 'bad2' },
  ] });
  const r = audit.parseReview(text, items);
  assert.deepStrictEqual(r.violated[0].evidence, { file: 'src/a.js', line: 2, quote: 'function doWork() {' });
  assert.deepStrictEqual(Object.keys(r.violated[1]).sort(), ['item', 'note']);
});

test('REVIEW_SCHEMA не меняется, REVIEW_SCHEMA_EVIDENCE добавляет необязательные file/line/quote', () => {
  const props = audit.REVIEW_SCHEMA.properties.items.items;
  assert.deepStrictEqual(Object.keys(props.properties).sort(), ['n', 'note', 'status']);
  assert.deepStrictEqual(props.required, ['n', 'status', 'note']);
  const ev = audit.REVIEW_SCHEMA_EVIDENCE.properties.items.items;
  assert.strictEqual(ev.properties.file.type, 'string');
  assert.strictEqual(ev.properties.line.type, 'number');
  assert.strictEqual(ev.properties.quote.type, 'string');
  assert.deepStrictEqual(ev.required, ['n', 'status', 'note']);
});

test('EVIDENCE_ASK и REVIEW_SHAPE_EVIDENCE — строки с нужным текстом', () => {
  assert.ok(audit.EVIDENCE_ASK.startsWith(' For every rule you call "violated" also give the evidence'));
  assert.ok(audit.EVIDENCE_ASK.includes('"file" and "line"'));
  assert.ok(audit.REVIEW_SHAPE_EVIDENCE.includes('"quote":"..."'));
});

test('checked(): только если проверка по этой правке прошла без ошибок', () => {
  const st = audit.createAuditState({ rounds: 2 });
  st.setItems([{ id: 'r1', rule: 'a' }]);
  assert.strictEqual(st.checked(1), false);
  st.record({ violated: [], unanswered: [] }, 1);
  assert.strictEqual(st.checked(1), true);
  assert.strictEqual(st.checked(2), false);
  st.fail('timeout', 2);
  assert.strictEqual(st.checked(2), false);
});

test('checked(): ошибка сверки (auditFail) тоже сбрасывает', () => {
  const st = audit.createAuditState({ rounds: 2 });
  st.setItems([{ id: 'r1', rule: 'a' }]);
  st.record({ violated: [], unanswered: [] }, 1);
  st.fail('no answer');
  assert.strictEqual(st.checked(1), false);
});

test('правило (в): путь в скобках, кавычках или обратных кавычках в note — тоже находится', () => {
  for (const note of ['(src/a.js:2) нет возврата', '"src/a.js:2" нет возврата', '`src/a.js:2` нет возврата']) {
    const v = [{ item: { id: 1 }, note }];
    assert.strictEqual(audit.groundedViolations(v, FILES).grounded.length, 1, note);
  }
});

// ---- повтор замечания: unsent / markSent ----

test('unsent: замечание, которое уже отправляли, не попадает снова; другой текст — новое замечание', () => {
  const st = audit.createAuditState({ rounds: 2 });
  const a = { item: { id: 2, rule: 'lastOf' }, note: 'No lastOf yet.' };
  const b = { item: { id: 2, rule: 'lastOf' }, note: 'lastOf is still missing' };
  assert.deepStrictEqual(st.unsent([a]).length, 1);
  st.markSent([a]);
  assert.deepStrictEqual(st.unsent([a]), []);
  // те же слова в другом регистре и с другой пунктуацией и пробелами — то же замечание
  assert.deepStrictEqual(st.unsent([{ item: { id: 2, rule: 'x' }, note: '  no   LASTOF yet ' }]), []);
  // другой текст — новое замечание
  assert.deepStrictEqual(st.unsent([b]), [b]);
  // другой пункт с тем же текстом — тоже новое замечание
  assert.deepStrictEqual(st.unsent([{ item: { id: 3, rule: 'x' }, note: 'No lastOf yet.' }]).length, 1);
});

test('unsent: пустой или не массив — пустой список', () => {
  const st = audit.createAuditState({ rounds: 2 });
  assert.deepStrictEqual(st.unsent(undefined), []);
  assert.deepStrictEqual(st.unsent([]), []);
});
