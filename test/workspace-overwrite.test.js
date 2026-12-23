const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace, toolDefinitions } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ow-'));
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(dir, '..', `cp-${path.basename(dir)}`) });
  return { ws, dir };
}
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

test('ws_write creates a new file', async () => {
  const { ws, dir } = setup();
  const r = await ws.run('ws_write', { path: 'new.js', content: 'const a = 1;\n' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'new.js'), 'utf8'), 'const a = 1;\n');
});

test('ws_write rewrites a small existing file (10 lines) without overwrite', async () => {
  const { ws, dir } = setup();
  fs.writeFileSync(path.join(dir, 'small.js'), lines(10));
  const r = await ws.run('ws_write', { path: 'small.js', content: 'changed\n' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'small.js'), 'utf8'), 'changed\n');
});

test('ws_write refuses to rewrite a 100-line file without overwrite and leaves it unchanged', async () => {
  const { ws, dir } = setup();
  const before = lines(100);
  fs.writeFileSync(path.join(dir, 'big.js'), before);
  const r = await ws.run('ws_write', { path: 'big.js', content: 'replaced\n' });
  assert.strictEqual(r.ok, false);
  assert.match(r.result, /ws_edit/);
  assert.match(r.result, /overwrite:true/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'big.js'), 'utf8'), before);
});

test('ws_write replaces a 100-line file with overwrite:true', async () => {
  const { ws, dir } = setup();
  fs.writeFileSync(path.join(dir, 'big.js'), lines(100));
  const r = await ws.run('ws_write', { path: 'big.js', content: 'replaced\n', overwrite: true });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'big.js'), 'utf8'), 'replaced\n');
});

test('ws_write accepts overwrite given as the text "true"', async () => {
  const { ws, dir } = setup();
  fs.writeFileSync(path.join(dir, 'big.js'), lines(100));
  const r = await ws.run('ws_write', { path: 'big.js', content: 'replaced\n', overwrite: 'true' });
  assert.strictEqual(r.ok, true);
});

test('the ws_write schema has a boolean overwrite parameter', () => {
  const def = toolDefinitions(true, false, false).find((t) => t.function.name === 'ws_write');
  assert.strictEqual(def.function.parameters.properties.overwrite.type, 'boolean');
  assert.match(def.function.description, /use ws_edit/);
  assert.deepStrictEqual(def.function.parameters.required, ['path', 'content']);
});
