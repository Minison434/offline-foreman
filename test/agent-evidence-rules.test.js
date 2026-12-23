// rules without a model (with the audit on): the changed code has to be run, a test-first demand needs
// something to repair, an own test that never passes is dropped.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRunCoverage, refersTo } = require('../src/main/everrun');
const { isFixRequest, createOwnTestRuns } = require('../src/main/agentboost');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'everrun-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}
function neverRun(files, changed, ...commands) {
  const root = project(files);
  const c = createRunCoverage({ root: () => root });
  for (const p of changed) c.noteEdit({ path: p });
  for (const [tool, command] of commands) c.noteRun(tool, { command });
  return c.neverRun();
}

test('a copy of the logic in another language is not a run of the changed code', () => {
  const files = { 'lib/line.dart': 'String f() => "";', 'test/copy.tmp.test.js': '// copied from lib/line.dart\nconst re = /x/;\n' };
  assert.deepStrictEqual(neverRun(files, ['lib/line.dart'], ['ws_run', 'node test/copy.tmp.test.js'], ['ws_run', 'node -e "console.log(1)"'], ['ws_run', 'cat lib/line.dart']), ['lib/line.dart']);
  assert.deepStrictEqual(neverRun(files, ['lib/line.dart'], ['ws_run', 'node -e "require(\'fs\').readFileSync(\'lib/line.dart\')"']), ['lib/line.dart'], 'reading it from another language runs nothing');
});

test('the changed code is run through a path, an import, a read, a whole suite or a build', () => {
  const js = { 'src/list.js': 'module.exports = 1;', 'src/index.js': "require('./list');", 'test/a.test.js': "require('../src');", 'tools/x.py': 'x = 1', 'tests/test_x.py': "SCRIPT = os.path.join(ROOT, 'tools', 'x.py')" };
  assert.deepStrictEqual(neverRun(js, ['src/list.js'], ['ws_run', 'node --test test/']), [], 'through an import of an import');
  assert.deepStrictEqual(neverRun(js, ['src/list.js'], ['ws_run', 'node -e "require(\'./src/list\')"']), []);
  assert.deepStrictEqual(neverRun(js, ['tools/x.py'], ['ws_run', 'python3 -m unittest discover -s tests']), [], 'a test reads the file');
  assert.deepStrictEqual(neverRun(js, ['tools/x.py'], ['ws_run', 'node --test test/']), ['tools/x.py']);
  assert.deepStrictEqual(neverRun({ 'a.ts': '1' }, ['a.ts'], ['ws_run', 'npm run build']), []);
});

test('a text file has no line; a run before the edit does not count', () => {
  assert.deepStrictEqual(neverRun({ 'zvit.md': 'x' }, ['zvit.md']), []);
  const root = project({ 'a.js': '1' });
  const c = createRunCoverage({ root: () => root });
  c.noteEdit({ path: 'a.js' });
  c.noteRun('ws_run', { command: 'node a.js' });
  assert.deepStrictEqual(c.neverRun(), []);
  c.noteEdit({ path: 'a.js' });
  assert.deepStrictEqual(c.neverRun(), ['a.js']);
  assert.ok(!refersTo('node mya.js', 'a.js'));
});

test('a request to repair, not every text with the word error', () => {
  for (const t of ['Почини запуск фильма', 'исправь баг', 'кнопка не работает', 'Fix the crash in parser', 'Виправ звіт']) assert.ok(isFixRequest(t), t);
  for (const t of ['похоже, сломан счётчик переходов', 'напиши проверку, которая находит такие ошибки', 'Напиши скрипт: ошибки выводи по строкам']) assert.ok(!isFixRequest(t), t);
});

test('8 runs of one own test without a green one: told once', () => {
  const runs = createOwnTestRuns();
  const own = ['tests/test_guard.py'];
  const got = [];
  for (let i = 0; i < 12; i += 1) got.push(runs('python3 tests/test_guard.py LogThrottle', false, own));
  assert.deepStrictEqual(got.filter(Boolean), own);
  assert.strictEqual(got.indexOf(own[0]), 7);
  const other = createOwnTestRuns();
  for (let i = 0; i < 20; i += 1) assert.strictEqual(other('python3 -m unittest tests.test_guard', i % 5 === 0, own), null);
});
