const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace, diffCounts } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wsc-'));
function setup() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'const a = 1;\nconst b = 2;\nfunction add(x, y) {\n  return x - y;\n}\n');
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false };
  return createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
}

test('diffCounts: changed, added and removed lines are counted in full', () => {
  assert.deepStrictEqual(diffCounts('a\nb\nc', 'a\nb\nc'), { added: 0, removed: 0 });
  assert.deepStrictEqual(diffCounts('a\nb\nc', 'a\nX\nc'), { added: 1, removed: 1 });
  assert.deepStrictEqual(diffCounts('a\nb', 'a\nb\nc\nd'), { added: 2, removed: 0 });
  assert.deepStrictEqual(diffCounts('a\nb\nc\nd', 'a'), { added: 0, removed: 3 });
});

test('diffCounts is not cut: a long change counts every line', () => {
  const before = Array.from({ length: 100 }, (_, i) => `old ${i}`).join('\n');
  const after = Array.from({ length: 100 }, (_, i) => `new ${i}`).join('\n');
  assert.deepStrictEqual(diffCounts(before, after), { added: 100, removed: 100 });
});

test('ws_edit puts the full added and removed counts on the edit event', async () => {
  const ws = setup();
  const r = await ws.run('ws_edit', { path: 'src/app.js', old_text: 'const b = 2;', new_text: 'const b = 3;\nconst c = 4;' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.edit.created, false);
  assert.strictEqual(r.edit.added, 2);
  assert.strictEqual(r.edit.removed, 1);
});

test('ws_write of a new file: every line is added, nothing removed', async () => {
  const ws = setup();
  const r = await ws.run('ws_write', { path: 'src/new.js', content: 'one\ntwo\nthree' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.edit.created, true);
  assert.strictEqual(r.edit.added, 3);
  assert.strictEqual(r.edit.removed, 0);
});
