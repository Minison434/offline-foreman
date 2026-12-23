const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wsn-'));

test('a new file may go into folders that do not exist yet, but never outside the project', async () => {
  const dir = tmp();
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
  const r = await ws.run('ws_write', { path: 'skills/sql-optimizer/SKILL.md', content: 'body\n' });
  assert.strictEqual(r.ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'sql-optimizer', 'SKILL.md')));
  assert.strictEqual((await ws.run('ws_write', { path: '../outside/x.js', content: 'x' })).ok, false);
  assert.strictEqual((await ws.run('ws_write', { path: 'a/../../outside/x.js', content: 'x' })).ok, false);
  ws.undo(r.edit.id);
  assert.ok(!fs.existsSync(path.join(dir, 'skills', 'sql-optimizer', 'SKILL.md')));
});

test('a test file that runs nothing is recognised; real tests are not flagged', () => {
  const { vacuousTestFile } = require('../src/main/workspace');
  const fake = "const assert = require('node:assert');\nfunction testIt() { assert.strictEqual(1, 1); }\nmodule.exports = testIt;\n";
  assert.strictEqual(vacuousTestFile('test/a.test.js', fake), true);
  assert.strictEqual(vacuousTestFile('test/a.test.js', "const test = require('node:test');\ntest('x', () => {});\n"), false);
  assert.strictEqual(vacuousTestFile('test/a.test.js', "const assert = require('assert');\nassert.strictEqual(1, 1);\n"), false);
  assert.strictEqual(vacuousTestFile('src/a.js', fake), false);
  assert.strictEqual(vacuousTestFile('tests/test_a.py', 'def helper():\n    pass\n'), true);
  assert.strictEqual(vacuousTestFile('tests/test_a.py', 'def test_x():\n    assert 1\n'), false);
});
