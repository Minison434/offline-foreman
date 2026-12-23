// a number changed in existing code that the task does not name is sent back once, and the report says it.
// The engine is scripted; the project is real. The diff tests call the scanner and the workspace directly.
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
const { createChangedValues, diffValues } = require('../src/main/changedvalues');

// node --test sets NODE_TEST_CONTEXT for its children; the checked files run as a plain node would.
const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;
const deps = { runArgv: (o) => runcmd.runArgv({ ...o, env: { ...childEnv, ...(o.env || {}) } }) };
const TASK = { title: 'T', role: 'agent', goal: 'Write the page.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const FIX_GOAL = 'Fix add in src.js: it does not work.';
const GOAL = 'Add a guard to charge.py.';
const HEAD = 'import smbus\n\nADDR = 0x20\nREG = 0x10\nbus = smbus.SMBus(1)\n\n\ndef set_mode(bus):\n';
const CHARGE_ORIG = `${HEAD}    bus.write_byte_data(ADDR, REG, 0x02)\n`;
const CHARGE_NEW = `${HEAD}    bus.write_byte_data(ADDR, REG, 0x03)\n`;
const CHARGE_COMMENT = `${HEAD}    # guard\n    bus.write_byte_data(ADDR, REG, 0x02)\n`;
const ORIG_SRC = 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n';
const FIXED_SRC = 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n';
const ORIG2 = `const LIMIT = 0x02;\n${ORIG_SRC}`;
const FIXED2 = `const LIMIT = 0x03;\n${FIXED_SRC}`;
const head = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src');\n";
const ZERO = "test('adds zero and zero', () => { assert.strictEqual(add(0, 0), 0); });\n";

const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const write = (p, content) => call('ws_write', { path: p, content, overwrite: true });
const run = (command) => call('ws_run', { command });
const say = (text) => ({ content: text });
const sysOf = (req) => String((req.messages && req.messages[0] && req.messages[0].content) || '');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'values-proj-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const settingsOf = (extra = {}) => ({
  ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', llamaContextTokens: 131072,
  agentMaxSteps: 40, agentSelfReview: false, agentAudit: true, agentGate: false, agentAcceptance: false, traceTurns: false, allowFileRead: true,
  allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowShell: true, allowWorkspaceCommand: true, workspaceTestCommand: '', ...extra,
});

/** The scripted agent: script[k] answers the k-th agent request; after the script a plain report. */
async function runAgent({ root, script, goal = GOAL, language = 'Russian', extra = {} }) {
  const getSettings = () => settingsOf(extra);
  const workspace = createWorkspace({ getSettings, deps, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'values-cp-')) });
  workspace.setRootOverride(root);
  let k = 0;
  const events = [];
  const eng = createEngine({
    workspace, getSettings, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'values-data-')),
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
    values: events.filter((e) => e.type === 'nudge' && e.kind === 'values'),
    redgreen: events.filter((e) => e.type === 'nudge' && e.kind === 'redgreen'),
  };
}

test('a) changed 0x02 -> 0x03 and put back before the report: one nudge, no line in the report', async () => {
  const root = project({ 'charge.py': CHARGE_ORIG });
  const r = await runAgent({ root, script: [
    write('charge.py', CHARGE_NEW), say('Changed it.'), write('charge.py', CHARGE_ORIG), say('Put it back.'),
  ] });
  assert.strictEqual(r.values.length, 1);
  assert.match(r.values[0].text, /0x02 -> 0x03/);
  assert.ok(!r.done.content.includes('Изменены числа в коде'));
});

test('b) changed and kept: one nudge only, the report has the Russian line, verified as without the number change', async () => {
  const root = project({ 'charge.py': CHARGE_ORIG });
  const r = await runAgent({ root, script: [
    write('charge.py', CHARGE_NEW), say('Changed it.'), say('Kept it: the bus needs 0x03.'),
  ] });
  assert.strictEqual(r.values.length, 1);
  assert.match(r.done.content, /Изменены числа в коде: charge\.py: 0x02 -> 0x03\./);
  const rootBase = project({ 'charge.py': CHARGE_ORIG });
  const base = await runAgent({ root: rootBase, script: [
    write('charge.py', CHARGE_COMMENT), say('Added a comment.'), say('Done.'),
  ] });
  assert.strictEqual(base.values.length, 0);
  assert.strictEqual(r.done.verified, base.done.verified);
  assert.deepStrictEqual(r.done.problems, base.done.problems);
});

test('c) the number is named in the task: no nudge, no line', async () => {
  const root = project({ 'charge.py': CHARGE_ORIG });
  const r = await runAgent({ root, goal: 'Add a guard to charge.py. Set REG to 0x03.', script: [
    write('charge.py', CHARGE_NEW), say('Changed it.'), say('Kept it.'),
  ] });
  assert.strictEqual(r.values.length, 0);
  assert.ok(!r.done.content.includes('Изменены числа в коде'));
});

test('d) the report language: Ukrainian and English', async () => {
  const uk = await runAgent({ root: project({ 'charge.py': CHARGE_ORIG }), language: 'Ukrainian', script: [
    write('charge.py', CHARGE_NEW), say('Changed it.'), say('Kept it.'),
  ] });
  assert.match(uk.done.content, /Змінено числа в коді: charge\.py: 0x02 -> 0x03\./);
  const en = await runAgent({ root: project({ 'charge.py': CHARGE_ORIG }), language: 'English', script: [
    write('charge.py', CHARGE_NEW), say('Changed it.'), say('Kept it.'),
  ] });
  assert.match(en.done.content, /Numbers changed in the code: charge\.py: 0x02 -> 0x03\./);
});

test('e) the last text already names the file and both numbers: no nudge, the report line is there', async () => {
  const root = project({ 'charge.py': CHARGE_ORIG });
  const r = await runAgent({ root, script: [
    write('charge.py', CHARGE_NEW), say('I changed charge.py: 0x02 to 0x03 on purpose.'),
  ] });
  assert.strictEqual(r.values.length, 0);
  assert.match(r.done.content, /charge\.py: 0x02 -> 0x03/);
});

test('f) a fix with an empty new test and a changed number: each is sent back once, they do not block each other', async () => {
  const root = project({ 'src.js': ORIG2 });
  const r = await runAgent({ root, goal: FIX_GOAL, script: [
    write('src.js', FIXED2), write('test/add.test.js', head + ZERO), run('node test/add.test.js'), say('Fixed add.'),
    say('Checked again.'), say('Final.'),
  ] });
  assert.strictEqual(r.redgreen.length, 1);
  assert.strictEqual(r.values.length, 1);
  assert.match(r.values[0].text, /src\.js:1 {2}0x02 -> 0x03/);
  assert.match(r.done.content, /src\.js: 0x02 -> 0x03/);
});

test('g) a small step budget: the reserve is used once, no endless loop', async () => {
  const root = project({ 'charge.py': CHARGE_ORIG });
  const r = await runAgent({ root, extra: { agentMaxSteps: 2 }, script: [
    write('charge.py', CHARGE_NEW), say('Changed it.'), say('Still changed.'), say('Done.'),
  ] });
  assert.ok(r.done, 'the run ends');
  assert.strictEqual(r.values.length, 1);
});

// ---- diffValues: the scanner and the pairing ----

test('diff: a moved function with unchanged values is not reported', () => {
  const a = 'def f():\n    x = 2\n\ndef g():\n    y = 1\n';
  const b = 'def g():\n    y = 1\n\ndef f():\n    x = 2\n';
  assert.deepStrictEqual(diffValues(a, b, 'a.py'), []);
});

test('diff: 0x02 -> 2 is not a change; 1.0 -> 1 is not a change; -0 -> 0 is not a change', () => {
  assert.deepStrictEqual(diffValues('x = 0x02\n', 'x = 2\n', 'a.py'), []);
  assert.deepStrictEqual(diffValues('x = 1.0\n', 'x = 1\n', 'a.js'), []);
  assert.deepStrictEqual(diffValues('x = -0\n', 'x = 0\n', 'a.js'), []);
});

test('diff: two numbers on one line, one changed: one entry', () => {
  const r = diffValues('x = [1, 2]\n', 'x = [1, 3]\n', 'a.js');
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual(r[0], { line: 1, oldRaw: '2', newRaw: '3', oldKey: '2', newKey: '3', code: 'x = [1, 3]' });
});

test('diff: a comment-only change is not a change; numbers in strings and docstrings are not values', () => {
  assert.deepStrictEqual(diffValues('// rate 2\nx = 1;\n', '// rate 3\nx = 1;\n', 'a.js'), []);
  assert.deepStrictEqual(diffValues('# rate 2\nx = 1\n', '# rate 3\nx = 1\n', 'a.py'), []);
  assert.deepStrictEqual(diffValues('def f():\n    """v 2"""\n    return 1\n', 'def f():\n    """v 3"""\n    return 1\n', 'a.py'), []);
  assert.deepStrictEqual(diffValues("msg = 'retry 2'\n", "msg = 'retry 3'\n", 'a.js'), []);
});

test('diff: a JS regex with a quote does not break the following lines', () => {
  const r = diffValues("const re = /'/;\nconst a = 2;\n", "const re = /'/;\nconst a = 3;\n", 'a.js');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].line, 2);
});

test('diff: added and removed lines are not reported', () => {
  assert.deepStrictEqual(diffValues('x = 2\n', 'y = 5\n', 'a.py'), []);
  assert.deepStrictEqual(diffValues('a = 1\n', 'a = 1\na = 1\n', 'a.py'), []);
});

test('diff: return 0 removed in one function and return 1 added in another is not a change', () => {
  const a = "function f(a) {\n  log('f');\n  return 0;\n}\n";
  const b = "function g(a) {\n  log('g');\n  return 1;\n  cleanup(a);\n}\n";
  assert.deepStrictEqual(diffValues(a, b, 'a.js'), []);
});

test('diff: a unary minus 1 -> -1 is a change; a binary minus is not a sign', () => {
  const r = diffValues('x = 1\n', 'x = -1\n', 'a.js');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].newRaw, '-1');
  assert.strictEqual(diffValues('x = a - 1\n', 'x = a - 1\n', 'a.js').length, 0);
  assert.strictEqual(diffValues('x = a - 1\n', 'x = a - 2\n', 'a.js').length, 1);
});

test('diff: a moved function with a changed value is reported', () => {
  const a = 'function f(a) {\n  return 2;\n}\nfunction g(a) {\n  return 9;\n}\n';
  const b = 'function g(a) {\n  return 9;\n}\nfunction f(a) {\n  return 3;\n}\n';
  const r = diffValues(a, b, 'a.js');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].oldRaw, '2');
  assert.strictEqual(r[0].newRaw, '3');
});

test('diff: a version line is ignored', () => {
  assert.deepStrictEqual(diffValues('VERSION = 2\n', 'VERSION = 3\n', 'a.py'), []);
  assert.deepStrictEqual(diffValues('version = "1.2"\nx = 1\n', 'version = "1.3"\nx = 1\n', 'a.py'), []);
});

test('diff: 5000 lines with many equal skeletons and some changes: under 1000 ms', () => {
  const make = (bump) => {
    const out = [];
    for (let i = 0; i < 5000; i += 1) {
      if (i % 50 === 0) out.push(`function f${i}(a) {`);
      else if (i % 50 === 49) out.push('}');
      else out.push(`  total += ${(i % 3) + (bump && i % 100 === 7 ? 5 : 0)};`);
    }
    return out.join('\n') + '\n';
  };
  const c0 = process.cpuUsage();
  const r = diffValues(make(false), make(true), 'big.js');
  const cpu = process.cpuUsage(c0);
  const ms = (cpu.user + cpu.system) / 1000;
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.ok(r.length > 0);
});

// ---- createChangedValues: the files of the edits, the nudge, the report ----

async function direct(files) {
  const root = project(files);
  const workspace = createWorkspace({ getSettings: () => settingsOf(), deps, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'values-cp-')) });
  workspace.setRootOverride(root);
  const edit = async (p, content) => (await workspace.run('ws_write', { path: p, content, overwrite: true })).edit;
  return { root, workspace, edit };
}

test('unit: a test file, a generated file, a dist file and a minified file are never reported', () => {
  // a stub workspace: the real one does not write into dist/ folders, the checks here are about the path and the text
  const root = project({
    'x.js': 'const a = 3;\n', 'test/t.test.js': 'const a = 3;\n', 'gen.js': '// @generated\nconst a = 3;\n',
    'dist/app.js': 'const a = 3;\n', 'min.js': `const a = 3;${'b'.repeat(1100)}\n`,
  });
  const before = {
    'x.js': 'const a = 2;\n', 'test/t.test.js': 'const a = 2;\n', 'gen.js': '// @generated\nconst a = 2;\n',
    'dist/app.js': 'const a = 2;\n', 'min.js': `const a = 2;${'b'.repeat(1100)}\n`,
  };
  const stub = { root: () => root, originalOf: (id) => ({ bytes: Buffer.from(before[id]) }) };
  const cv = createChangedValues({ workspace: stub, taskText: () => 'Task' });
  const edits = Object.keys(before).map((p) => ({ path: p, id: p }));
  assert.strictEqual(cv.report(edits.filter((e) => e.path !== 'x.js'), 'English'), '');
  assert.strictEqual(cv.report(edits.filter((e) => e.path === 'x.js'), 'English'), 'Numbers changed in the code: x.js: 2 -> 3.');
});

test('unit: a new file is never reported', async () => {
  const d = await direct({ 'keep.txt': 'x\n' });
  const cv = createChangedValues({ workspace: d.workspace, taskText: () => 'Task' });
  const e = await d.edit('new.js', 'const a = 3;\n');
  assert.strictEqual(cv.report([e], 'English'), '');
  assert.strictEqual(cv.askBack([e], 'no names'), '');
});

test('unit: a changed value in a changed code file: the report line and one askBack, then no more', async () => {
  const d = await direct({ 'x.js': 'const a = 2;\n' });
  const cv = createChangedValues({ workspace: d.workspace, taskText: () => 'Task' });
  const e = await d.edit('x.js', 'const a = 3;\n');
  const text = cv.askBack([e], 'Done.');
  assert.match(text, /You changed values in existing code that the task does not name:/);
  assert.match(text, /x\.js:1 {2}2 -> 3 {2}const a = 3;/);
  assert.strictEqual(cv.askBack([e], 'Done.'), '');
  assert.strictEqual(cv.report([e], 'English'), 'Numbers changed in the code: x.js: 2 -> 3.');
});

test('unit: 31 changed values in one file: one table item, never asked', async () => {
  const oldText = Array.from({ length: 31 }, (_, i) => `const v${i} = 1;\n`).join('');
  const newText = Array.from({ length: 31 }, (_, i) => `const v${i} = 2;\n`).join('');
  const d = await direct({ 'table.js': oldText });
  const cv = createChangedValues({ workspace: d.workspace, taskText: () => 'Task' });
  const e = await d.edit('table.js', newText);
  assert.strictEqual(cv.report([e], 'English'), 'Numbers changed in the code: table.js: 31 values changed.');
  assert.strictEqual(cv.askBack([e], 'Done.'), '');
});

test('unit: 30 changed values in one file: listed; ask shows 10 and then the rest; report shows 6', async () => {
  const oldText = Array.from({ length: 30 }, (_, i) => `const v${i} = 1;\n`).join('');
  const newText = Array.from({ length: 30 }, (_, i) => `const v${i} = 2;\n`).join('');
  const d = await direct({ 'list.js': oldText });
  const cv = createChangedValues({ workspace: d.workspace, taskText: () => 'Task' });
  const e = await d.edit('list.js', newText);
  const text = cv.askBack([e], 'Done.');
  assert.match(text, /and 20 more/);
  assert.strictEqual(text.split('\n').filter((l) => l.startsWith('list.js:')).length, 10);
  assert.match(cv.report([e], 'English'), /: list\.js: 1 -> 2; .*; and 24 more\.$/);
});

test('unit: the number named in the task is not a change', async () => {
  const d = await direct({ 'x.js': 'const a = 2;\n' });
  const cv = createChangedValues({ workspace: d.workspace, taskText: () => 'Set a to 3.' });
  const e = await d.edit('x.js', 'const a = 3;\n');
  assert.strictEqual(cv.report([e], 'English'), '');
  assert.strictEqual(cv.askBack([e], 'Done.'), '');
});

test('unit: a change only in a command (no edit): nothing is reported', async () => {
  const d = await direct({ 'x.js': 'const a = 2;\n' });
  const cv = createChangedValues({ workspace: d.workspace, taskText: () => 'Task' });
  fs.writeFileSync(path.join(d.root, 'x.js'), 'const a = 3;\n');
  assert.strictEqual(cv.report([], 'English'), '');
  assert.strictEqual(cv.askBack([], 'Done.'), '');
});

test('unit: a long file that is not minified is read whole', async () => {
  const d = await direct({ 'long.js': 'const a = 2;\n' });
  const cv = createChangedValues({ workspace: d.workspace, taskText: () => 'Task' });
  const e = await d.edit('long.js', `const a = 3;\n${'// filler\n'.repeat(200)}`);
  assert.strictEqual(cv.report([e], 'English'), 'Numbers changed in the code: long.js: 2 -> 3.');
});

test('diff: a line wrapped in a guard (try:) with a changed value is reported', () => {
  const a = 'def charge(bus):\n    bus.write_byte_data(ADDR, REG, 0x02)\n';
  const b = 'def charge(bus):\n    try:\n        bus.write_byte_data(ADDR, REG, 0x03)\n    except OSError:\n        pass\n';
  const r = diffValues(a, b, 'charge.py');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].oldRaw, '0x02');
  assert.strictEqual(r[0].newRaw, '0x03');
});

test('diff: rust range 0..10 -> 0..20 gives 10 and 20, not 0.1', () => {
  const r = diffValues('for i in 0..10 {}\n', 'for i in 0..20 {}\n', 'a.rs');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].oldRaw, '10');
  assert.strictEqual(r[0].newRaw, '20');
});

test('diff: rust range without a start ..10 -> ..20 gives 10 and 20, not 0.1', () => {
  const r = diffValues('for i in ..10 {}\n', 'for i in ..20 {}\n', 'a.rs');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].oldRaw, '10');
  assert.strictEqual(r[0].newRaw, '20');
});

test('a number changed in a line that was also reformatted is seen (a real run)', () => {
  const was = 'while True:\n    wr(0x30,rd(0x30)|0x80); wr(0x31,b|1); wr(0x30,(rd(0x30)|0x02)&~0x80&0xff)\n';
  const now = 'while True:\n        wr(0x30, rd(0x30) | 0x80); wr(0x31, b | 1); wr(0x30, (rd(0x30) | 0x03) & ~0x80 & 0xff)\n';
  assert.deepStrictEqual(diffValues(was, now, 'a.py').map((c) => [c.oldRaw, c.newRaw]), [['0x02', '0x03']]);
  assert.deepStrictEqual(diffValues(was, now.replace('0x03', '0x02'), 'a.py'), []);
});
