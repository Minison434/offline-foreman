// The steps view on real events: the action and edit events the engine sends, with the preview from workspace.diffPreview.
const test = require('node:test');
const assert = require('node:assert');
const Steps = require('../src/renderer/steps');
const { diffPreview } = require('../src/main/workspace');

test('action cards: read, run and edit lines from the engine arguments', () => {
  assert.strictEqual(Steps.stepLine('ws_read', { path: 'src/a.js', start: 10, end: 40 }, 'ru'), 'Читаю src/a.js (строки 10–40)');
  assert.strictEqual(Steps.stepLine('ws_run', { command: 'node -v' }, 'en'), 'Running: node -v');
  assert.strictEqual(Steps.stepLine('ws_edit', { path: 'src/a.js', old_text: 'x', new_text: 'y' }, 'ru'), 'Правка src/a.js');
});

test('result lines: exit code for a command, first line otherwise, failure marked', () => {
  assert.strictEqual(Steps.resultLine('ws_run', true, 'exit code 0\nall fine', 'en'), '✓ → exit code 0');
  assert.strictEqual(Steps.resultLine('ws_run', false, 'exit code 1\nboom', 'ru'), '✗ → код 1');
  assert.strictEqual(Steps.resultLine('ws_read', true, 'first line\nsecond', 'en'), '✓ first line');
  assert.strictEqual(Steps.resultLine('ws_edit', false, '', 'en'), '✗ failed');
});

test('edit card: the diffPreview of a changed line gives +1 −1 and numbered rows', () => {
  const before = 'one\ntwo\nthree';
  const after = 'one\n2\nthree';
  const preview = diffPreview(before, after, 12);
  const rows = Steps.diffRows(preview);
  assert.strictEqual(rows[0].kind, 'hunk');
  assert.strictEqual(rows.filter((r) => r.kind === 'add').length, 1);
  assert.strictEqual(rows.filter((r) => r.kind === 'del').length, 1);
  const del = rows.find((r) => r.kind === 'del');
  const add = rows.find((r) => r.kind === 'add');
  assert.strictEqual(del.text, 'two');
  assert.strictEqual(del.oldNo, 2);
  assert.strictEqual(add.text, '2');
  assert.strictEqual(add.newNo, 2);
});

test('edit card: a new file has no preview and no rows', () => {
  assert.deepStrictEqual(Steps.diffRows(''), []);
});

test('a long preview keeps its "more lines" note as a row without numbers', () => {
  const before = Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n');
  const after = Array.from({ length: 40 }, (_, i) => `m${i}`).join('\n');
  const rows = Steps.diffRows(diffPreview(before, after, 12));
  const last = rows[rows.length - 1];
  assert.strictEqual(last.kind, 'ctx');
  assert.strictEqual(last.oldNo, null);
  assert.match(last.text, /more lines/);
});

test('status line: step, context with the model size, speed and model name', () => {
  assert.strictEqual(
    Steps.statusText({ step: 3, max: 12, ctxUsed: 8200, ctxMax: 128000, tps: 45, model: 'qwen' }, 'ru'),
    'Шаг 3/12 · контекст 8.2k/128k · 45 ток/с · qwen',
  );
});
