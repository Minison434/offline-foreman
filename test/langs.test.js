const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests, canRun, extractCode } = require('../src/main/checks');
const { validateTask, workerMessages } = require('../src/main/manager');
const { failLocation, dropLine } = require('../src/main/reviewer');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');

const base = { title: 't', role: 'coder', goal: 'g', inputs: [], constraints: [], acceptance: [], output_format: 'x', tests: 'T', skill: '', reply_language: '', source: '' };

test('manager task accepts dart and python, and each gets its own contract', () => {
  for (const [lang, word] of [['dart', /solution\.dart/], ['python', /solution\.py/], ['javascript', /solution\.js/]]) {
    const t = validateTask({ ...base, language: lang });
    assert.strictEqual(t.language, lang);
    assert.match(workerMessages(t)[1].content, word);
  }
  assert.strictEqual(validateTask({ ...base, language: 'cobol' }).language, 'none');
  assert.strictEqual(validateTask({ ...base, language: 'none' }).tests, '');
});

test('code blocks of every language are found', () => {
  assert.strictEqual(extractCode('x\n```dart\nint a = 1;\n```', 'dart'), 'int a = 1;\n');
  assert.strictEqual(extractCode('```py\nx = 1\n```', 'python'), 'x = 1\n');
});

test('failure lines are read from Dart, JavaScript and Python output; one assertion is dropped', () => {
  assert.strictEqual(failLocation('Exception\n#0 main (file:///C:/Temp/hub-test-1/tests.dart:7:23)'), 7);
  assert.strictEqual(failLocation('Traceback\n  File "C:/Temp/hub-test-1/tests.py", line 9, in <module>'), 9);
  assert.strictEqual(failLocation('at (C:/Temp/tests.js:5:3)'), 5);
  const py = 'import solution as s\nassert s.f(1) == 2\nassert s.f(2) == 5\n';
  assert.ok(dropLine(py, 3, 'python').includes('# dropped'));
  assert.strictEqual(dropLine(py, 1, 'python'), null);
  const dart = "import 'solution.dart';\nvoid main() {\n  expectEq(f(2), 5);\n}\n";
  assert.ok(dropLine(dart, 3, 'dart').includes('// dropped'));
});

test('Dart tests run for real: pass, fail and compile error', { skip: !canRun('dart') && 'no Dart SDK' }, async () => {
  const code = 'int add(int a, int b) => a + b;\n';
  const mk = (n) => `import 'solution.dart';\nvoid main() {\n  if (add(1, 2) != ${n}) throw Exception('bad');\n}\n`;
  assert.strictEqual((await runTests({ language: 'dart', code, tests: mk(3), timeoutSec: 60 })).ok, true);
  const bad = await runTests({ language: 'dart', code, tests: mk(4), timeoutSec: 60 });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(failLocation(bad.output), 3);
  const broken = await runTests({ language: 'dart', code: 'int add(int a, int b) => a +;', tests: mk(3), timeoutSec: 60 });
  assert.strictEqual(broken.ok, false);
  assert.match(broken.output, /solution\.dart/);
});

test('Python tests run for real when Python is installed', { skip: !canRun('python') && 'no Python' }, async () => {
  const code = 'def add(a, b):\n    return a + b\n';
  assert.strictEqual((await runTests({ language: 'python', code, tests: 'import solution as s\nassert s.add(1, 2) == 3\n', timeoutSec: 30 })).ok, true);
  const bad = await runTests({ language: 'python', code, tests: 'import solution as s\nassert s.add(1, 2) == 4\n', timeoutSec: 30 });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(failLocation(bad.output), 2);
});

test('a language without a runtime reports it instead of crashing', async () => {
  const r = await runTests({ language: 'cobol', code: '', tests: '' });
  assert.deepStrictEqual([r.ok, r.unavailable], [false, true]);
});

test('engine: tests for a language with no runtime are skipped with a reason, the worker still answers', async () => {
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, allowTestRun: true, reviewEnabled: false }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lang-')),
    runTests: async () => { throw new Error('must not run'); },
    chat: async () => ({ content: '```cobol\nDISPLAY 1.\n```' }),
  });
  // "cobol" is not an allowed language, so the task has none and nothing is tested
  await eng.run({ ...base, language: 'cobol' }, (e) => events.push(e));
  assert.strictEqual(events.at(-1).type, 'done');
});
