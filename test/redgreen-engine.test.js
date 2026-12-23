// a fix needs a new test that fails on the original code. A new test that is green there too proves nothing:
// the hub sends the agent back once and says so in the report. The engine is scripted; the project is real.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { createWorkspace } = require('../src/main/workspace');
const runcmd = require('../src/main/runcmd');
const audit = require('../src/main/audit');
const { createRedGreen, parseNodeOutput, parsePythonOutput } = require('../src/main/redgreen');

// node --test sets NODE_TEST_CONTEXT for its children, and then node prints a binary report, not TAP: the checked files run as a plain node would.
// Only the child processes get the variable removed; this process keeps it, so the parent node --test still sees the tests one by one.
const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;
const deps = { runArgv: (o) => runcmd.runArgv({ ...o, env: { ...childEnv, ...(o.env || {}) } }) };
const HAS_PY = spawnSync('python3', ['--version']).status === 0;
const TASK = { title: 'T', role: 'agent', goal: 'Write the page.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const FIX_GOAL = 'Fix add in src.js: it does not work.';
const ORIG_SRC = 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n';
const FIXED_SRC = 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n';
const BROKEN_SRC = 'function add(a, b) {\n  return a - b;\n';
const head = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src');\n";
const ZERO = "test('adds zero and zero', () => { assert.strictEqual(add(0, 0), 0); });\n";
const TWO_THREE = "test('adds two and three', () => { assert.strictEqual(add(2, 3), 5); });\n";
const OLD_ZERO = "test('old zero test', () => { assert.strictEqual(add(0, 0), 0); });\n";
const NEW_ZERO = "test('new zero test', () => { assert.strictEqual(add(0, 0), 0); });\n";
const PY_SRC_ORIG = 'def add(a, b):\n    return a - b\n';
const PY_SRC_FIXED = 'def add(a, b):\n    return a + b\n';
const PY_HEAD = 'import unittest\nfrom src import add\n\nclass TestAdd(unittest.TestCase):\n';
const PY_ZERO = `${PY_HEAD}    def test_zero(self):\n        self.assertEqual(add(0, 0), 0)\n`;
const PY_TWO_THREE = `${PY_HEAD}    def test_two_three(self):\n        self.assertEqual(add(2, 3), 5)\n`;

const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const write = (p, content) => call('ws_write', { path: p, content, overwrite: true });
const run = (command) => call('ws_run', { command });
const say = (text) => ({ content: text });
const sysOf = (req) => String((req.messages && req.messages[0] && req.messages[0].content) || '');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-proj-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(root, full)] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(root);
  return out;
}

const settingsOf = (extra = {}) => ({
  ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', llamaContextTokens: 131072,
  agentMaxSteps: 40, agentSelfReview: false, agentAudit: true, agentGate: false, agentAcceptance: false, traceTurns: false, allowFileRead: true,
  allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowShell: true, allowWorkspaceCommand: true, workspaceTestCommand: '', ...extra,
});

/** The scripted agent: script[k] answers the k-th agent request; after the script a plain report. */
async function runAgent({ root, script, goal = FIX_GOAL, language = 'Russian' }) {
  const getSettings = () => settingsOf();
  const workspace = createWorkspace({ getSettings, deps, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-cp-')) });
  workspace.setRootOverride(root);
  let k = 0;
  const events = [];
  const eng = createEngine({
    workspace, getSettings, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-data-')),
    chat: async (req) => {
      const sys = sysOf(req);
      if (sys.startsWith(audit.AUDIT_SYSTEM) || sys.startsWith(audit.REVIEW_SYSTEM)) return { content: JSON.stringify({ items: [] }) };
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (!req.tools) return { content: 'Report.' };
      const next = script[k] || say('Report: done.');
      k += 1;
      return next;
    },
  });
  await eng.run({ ...TASK, goal, reply_language: language }, (e) => events.push(e));
  return {
    events,
    done: events.find((e) => e.type === 'done'),
    nudges: events.filter((e) => e.type === 'nudge' && e.kind === 'redgreen'),
  };
}

const problemsOf = (r) => (r.done.problems || []).filter((p) => /original code/.test(p));

test('a) new tests green on the original: one nudge with the names; a red test after it: no note, no problem', async () => {
  const root = project({ 'src.js': ORIG_SRC });
  const r = await runAgent({ root, script: [
    write('src.js', FIXED_SRC), write('test/add.test.js', head + ZERO), run('node test/add.test.js'), say('Fixed add.'),
    write('test/add.test.js', head + TWO_THREE), run('node test/add.test.js'), say('Fixed add. A test was added.'),
  ] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /test\/add\.test\.js: adds zero and zero/);
  assert.match(r.nudges[0].text, /pass on the original code too/);
  assert.ok(!r.done.content.includes('Новые тесты'));
  assert.deepStrictEqual(problemsOf(r), []);
});

test('b) the agent does not fix the test: one nudge only, the report has the note and is not verified', async () => {
  const root = project({ 'src.js': ORIG_SRC });
  const r = await runAgent({ root, script: [
    write('src.js', FIXED_SRC), write('test/add.test.js', head + ZERO), run('node test/add.test.js'), say('Fixed add.'),
  ] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.done.content, /Новые тесты для правки проходят и на исходном коде/);
  assert.match(r.done.content, /adds zero and zero/);
  assert.strictEqual(r.done.verified, false);
  assert.ok(r.done.problems.includes('no new test fails on the original code'));
});

test('c) one green and one red new test: no nudge, the note names only the green one', async () => {
  const root = project({ 'src.js': ORIG_SRC });
  const r = await runAgent({ root, script: [
    write('src.js', FIXED_SRC), write('test/add.test.js', head + ZERO + TWO_THREE), run('node test/add.test.js'), say('Fixed add.'),
  ] });
  assert.strictEqual(r.nudges.length, 0);
  assert.match(r.done.content, /Некоторые новые тесты проходят и на исходном коде/);
  assert.match(r.done.content, /adds zero and zero/);
  assert.ok(!r.done.content.includes('adds two and three'));
  assert.deepStrictEqual(problemsOf(r), []);
});

test('d) the original source does not load: nothing is claimed, no nudge, no note', async () => {
  const root = project({ 'src.js': BROKEN_SRC });
  const r = await runAgent({ root, script: [
    write('src.js', FIXED_SRC), write('test/add.test.js', head + ZERO), run('node test/add.test.js'), say('Fixed add.'),
  ] });
  assert.strictEqual(r.nudges.length, 0);
  assert.ok(!r.done.content.includes('Новые тесты'));
  assert.ok(!r.done.content.includes('Некоторые новые тесты'));
  assert.deepStrictEqual(problemsOf(r), []);
});

test('e) the task is not a fix request: no nudge, no note', async () => {
  const root = project({ 'src.js': ORIG_SRC });
  const r = await runAgent({ root, goal: 'Change add in src.js.', script: [
    write('src.js', FIXED_SRC), write('test/add.test.js', head + ZERO), run('node test/add.test.js'), say('Changed add.'),
  ] });
  assert.strictEqual(r.nudges.length, 0);
  assert.ok(!r.done.content.includes('Новые тесты'));
  assert.ok(!r.done.content.includes('Некоторые новые тесты'));
});

test('g) a changed existing test file: only the new name is listed', async () => {
  const root = project({ 'src.js': ORIG_SRC, 'test/add.test.js': head + OLD_ZERO });
  const r = await runAgent({ root, script: [
    write('src.js', FIXED_SRC), write('test/add.test.js', head + OLD_ZERO + NEW_ZERO), run('node test/add.test.js'), say('Fixed add.'),
  ] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /new zero test/);
  assert.ok(!r.nudges[0].text.includes('old zero test'));
});

test('h) python: a green new test is sent back once; a red one is not', { skip: !HAS_PY && 'python3 is not installed' }, async () => {
  const root = project({ 'src.py': PY_SRC_ORIG });
  const empty = await runAgent({ root, script: [
    write('src.py', PY_SRC_FIXED), write('test_add.py', PY_ZERO), run('python3 test_add.py'), say('Fixed add.'),
  ] });
  assert.strictEqual(empty.nudges.length, 1);
  assert.match(empty.nudges[0].text, /test_zero/);
  const root2 = project({ 'src.py': PY_SRC_ORIG });
  const real = await runAgent({ root: root2, script: [
    write('src.py', PY_SRC_FIXED), write('test_add.py', PY_TWO_THREE), run('python3 test_add.py'), say('Fixed add.'),
  ] });
  assert.strictEqual(real.nudges.length, 0);
  assert.deepStrictEqual(problemsOf(real), []);
});

test('f+i) direct: askBack once, the project is byte-identical, no temp copy is left; budget 1 ms claims nothing', async () => {
  const root = project({ 'src.js': ORIG_SRC });
  const workspace = createWorkspace({
    getSettings: () => settingsOf(), deps, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-cp-')),
  });
  workspace.setRootOverride(root);
  const e1 = (await workspace.run('ws_write', { path: 'src.js', content: FIXED_SRC, overwrite: true })).edit;
  const e2 = (await workspace.run('ws_write', { path: 'test/add.test.js', content: head + ZERO, overwrite: true })).edit;
  const edits = [e1, e2];
  const before = snapshot(root);
  const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`hub-orig-test-${process.pid}-`));
  const rg = createRedGreen({ workspace });
  const text = await rg.askBack(edits);
  assert.match(text, /adds zero and zero/);
  assert.strictEqual(await rg.askBack(edits), '');
  const proof = await rg.report(edits, 'English');
  assert.strictEqual(proof.failed, true);
  assert.match(proof.note, /pass on the original code too/);
  assert.deepStrictEqual(snapshot(root), before);
  assert.deepStrictEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`hub-orig-test-${process.pid}-`)), tmpBefore);

  const slow = createRedGreen({ workspace, budgetMs: 1 });
  assert.strictEqual(await slow.askBack(edits), '');
  assert.deepStrictEqual(await slow.report(edits, 'Russian'), { note: '', failed: false });
  assert.deepStrictEqual(snapshot(root), before);
});

test('f+k) direct: a test changed after an empty verdict (same edit count) is checked again, not the stale verdict', async () => {
  const root = project({ 'src.js': ORIG_SRC });
  const workspace = createWorkspace({
    getSettings: () => settingsOf(), deps, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-cp-')),
  });
  workspace.setRootOverride(root);
  const e1 = (await workspace.run('ws_write', { path: 'src.js', content: FIXED_SRC, overwrite: true })).edit;
  const e2 = (await workspace.run('ws_write', { path: 'test/add.test.js', content: head + ZERO, overwrite: true })).edit;
  const edits = [e1, e2];
  const rg = createRedGreen({ workspace });
  assert.match(await rg.askBack(edits), /adds zero and zero/);
  fs.writeFileSync(path.join(root, 'test/add.test.js'), head + TWO_THREE);
  assert.deepStrictEqual(await rg.report(edits, 'English'), { note: '', failed: false });
});

test('i) node output: spec and tap reporters, describe suites, skip and todo; truncated or broken output is unknown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-parse-'));
  const describeFile = path.join(dir, 'd.test.js');
  fs.writeFileSync(describeFile, "const { describe, it, test } = require('node:test');\ndescribe('grp', () => { it('in ok', () => {}); it('in fail', () => { throw new Error('q'); }); it.skip('sk', () => {}); });\ntest('top', () => {});\n");
  const nestedFile = path.join(dir, 's.test.js');
  fs.writeFileSync(nestedFile, "const test = require('node:test');\nconst assert = require('node:assert');\ntest('top ok', () => {});\ntest('top fail', () => { assert.strictEqual(1, 2); });\ntest('top skip', { skip: 'no' }, () => {});\ntest('top todo', { todo: 'later' }, () => {});\ntest('suite', async (t) => {\n  await t.test('nested ok', () => {});\n  await t.test('nested fail', () => { throw new Error('x'); });\n});\n");
  const brokenFile = path.join(dir, 'syn.test.js');
  fs.writeFileSync(brokenFile, "const test = require('node:test');\ntest('a', () => {\n");
  const out = (reporter, file) => spawnSync(process.execPath, [`--test-reporter=${reporter}`, file], { encoding: 'utf8', env: childEnv }).stdout;

  assert.deepStrictEqual(parseNodeOutput(out('tap', describeFile)), [
    { name: 'in ok', status: 'ok' }, { name: 'in fail', status: 'fail' }, { name: 'sk', status: 'skip' }, { name: 'top', status: 'ok' },
  ]);
  assert.deepStrictEqual(parseNodeOutput(out('spec', describeFile)), [
    { name: 'in ok', status: 'ok' }, { name: 'in fail', status: 'fail' }, { name: 'sk', status: 'skip' }, { name: 'top', status: 'ok' },
  ]);
  assert.deepStrictEqual(parseNodeOutput(out('tap', nestedFile)).map((x) => `${x.name}=${x.status}`), [
    'top ok=ok', 'top fail=fail', 'top skip=skip', 'top todo=skip', 'nested ok=ok', 'nested fail=fail', 'suite=fail',
  ]);
  // a test with subtests is a suite in the spec reporter: its summary counts it, the parsed lines do not, so nothing is claimed
  assert.strictEqual(parseNodeOutput(out('spec', nestedFile)), null);
  assert.strictEqual(parseNodeOutput(out('tap', brokenFile)), null);
  assert.strictEqual(parseNodeOutput(out('spec', brokenFile)), null);
  assert.strictEqual(parseNodeOutput(''), null);
  assert.strictEqual(parseNodeOutput('ℹ tests 0\n'), null);
  assert.strictEqual(parsePythonOutput('HUB_TEST ok t.A.test_a\nHUB_DONE 1\n').length, 1);
  assert.strictEqual(parsePythonOutput('HUB_TEST ok t.A.test_a\n'), null);
  assert.strictEqual(parsePythonOutput('HUB_LOAD_FAIL\nHUB_DONE 0\n'), null);
});

test('code changed by a command, not by the edit tool: nothing is claimed', async () => {
  const root = project({ 'src.js': ORIG_SRC, 'other.js': 'module.exports = 1;\n' });
  const workspace = createWorkspace({ getSettings: () => settingsOf(), deps, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-cp-')) });
  workspace.setRootOverride(root);
  const check = createRedGreen({ workspace });
  const edits = [];
  for (const [p, content] of [['src.js', FIXED_SRC], ['test/add.test.js', head + ZERO]]) edits.push((await workspace.run('ws_write', { path: p, content, overwrite: true })).edit);
  assert.strictEqual((await check.report(edits, 'English')).failed, true, 'without the command the empty test is seen');
  fs.writeFileSync(path.join(root, 'other.js'), 'module.exports = 22;\n');
  edits.push((await workspace.run('ws_write', { path: 'notes.md', content: 'x' })).edit);
  assert.deepStrictEqual(await check.report(edits, 'English'), { note: '', failed: false });
});

test('a long test output is read whole: the names are not lost', async () => {
  const many = Array.from({ length: 150 }, (_, i) => `test('old test number ${i}', () => { assert.strictEqual(add(0, 0), 0); });\n`).join('');
  const root = project({ 'src.js': ORIG_SRC, 'test/add.test.js': head + many });
  const workspace = createWorkspace({ getSettings: () => settingsOf(), deps, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'redgreen-cp-')) });
  workspace.setRootOverride(root);
  const check = createRedGreen({ workspace });
  const edits = [];
  for (const [p, content] of [['src.js', FIXED_SRC], ['test/add.test.js', head + NEW_ZERO + many]]) edits.push((await workspace.run('ws_write', { path: p, content, overwrite: true })).edit);
  const r = await check.report(edits, 'English');
  assert.strictEqual(r.failed, true);
  assert.match(r.note, /: test\/add\.test\.js: new zero test\.$/);
});
