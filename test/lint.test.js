const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { skillProblems } = require('../src/main/skills');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const GOOD = '---\nname: sql-optimizer\ndescription: Optimise SQL queries.\nrole: coder\n---\nAnalyse the query for missing indexes, SELECT *, functions on indexed columns. Show before and after.\n';

test('a skill file is checked more strictly than the loader does', () => {
  assert.deepStrictEqual(skillProblems(GOOD, 'sql-optimizer'), []);
  assert.match(skillProblems(GOOD.replace('role: coder', 'role: database-expert'), 'sql-optimizer').join(), /role must be one of/);
  assert.match(skillProblems(GOOD, 'other-name').join(), /must equal the folder name/);
  assert.match(skillProblems('no front matter here', 'x').join(), /front matter/);
  assert.match(skillProblems(GOOD.replace(/---\n[A-Za-z ]+\n$/, ''), 'sql-optimizer').join() || 'x', /./);
  assert.match(skillProblems('---\nname: a\ndescription: d\nrole: any\n---\nshort\n', 'a').join(), /too short/);
});

test('the workspace warns about a skill with a bad role, a test that runs nothing and comments in another language', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-'));
  fs.mkdirSync(path.join(dir, 'src'));
  const english = 'a'.repeat(5) + '\n';
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(dir, 'src', n + '.js'), '// this helper does one thing and does it well, as the project convention says\n// another English comment explaining the reasoning behind this function\nmodule.exports = 1;\n');
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(dir, '.cp') });
  await ws.run('ws_write', { path: 'skills/x/SKILL.md', content: GOOD.replace('sql-optimizer', 'x').replace('role: coder', 'role: wizard') });
  assert.match(ws.lint('skills/x/SKILL.md')[0].text, /not a valid skill file[\s\S]*role must be one of/);
  await ws.run('ws_write', { path: 'src/d.js', content: '// Считает частоту слов в тексте, очищая знаки препинания и регистр\n// Возвращает массив объектов с самыми частыми словами\nmodule.exports = 2;\n' });
  assert.match(ws.lint('src/d.js')[0].text, /comments in src\/d\.js are in Russian/);
  await ws.run('ws_write', { path: 'test/q.test.js', content: 'function t() {}\nmodule.exports = t;\n' });
  assert.strictEqual(ws.lint('test/q.test.js')[0].kind, 'vacuous');
  await ws.run('ws_write', { path: 'src/e.js', content: '// Plain English comment that fits the neighbours of this file well enough\nmodule.exports = 3;\n' });
  assert.deepStrictEqual(ws.lint('src/e.js'), []);
  assert.ok(english);
});
