const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { isBugTask, BUG_FIRST_TEXT, ORACLE_NUDGE, TMP_TEST_RE, isTmpTest, isTestPath, createOwnTestTracker } = require('../src/main/agentboost');

const BUG_NUDGE = 'You changed code before writing a test that reproduces the bug.';
const BUG_TASK = { title: 'Fix the crash', role: 'agent', goal: 'Fix the crash: uniqueBy throws on an empty list.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const CHANGE_TASK = { ...BUG_TASK, title: 'Add helper', goal: 'Write a helper that sums the numbers in a list.' };
const texts = (msgs) => msgs.map((m) => String(m.content || ''));

// one run: [script] are the agent's answers in order (the last one repeats); a tool call answer carries the file and created flag
function run({ task = CHANGE_TASK, script, discard, lint = () => [], settings = {} }) {
  const agentSeen = [];
  const discarded = [];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint,
    readText: (p) => `// content of ${p}`,
    run: async (name, args) => ({ ok: true, result: 'ok', edit: { id: 'e' + Math.random(), path: args.path, created: args.created === true, preview: '' } }),
  };
  if (discard !== false) ws.discard = (p) => { discarded.push(p); return { ok: true }; };
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentStrictReview: false, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tft-')),
    chat: async (req) => {
      agentSeen.push(req.messages);
      return script[Math.min(i++, script.length - 1)];
    },
  });
  const events = [];
  const done = eng.run(task, (e) => events.push(e));
  return { done: done.then(() => events), agentSeen, discarded };
}
const edit = (p, created, name = 'ws_edit') => ({ content: '', toolCalls: [{ function: { name, arguments: { path: p, created } } }] });

test('the system text names the test-first rule for a bug task, and not for a plain change', async () => {
  const bug = run({ task: BUG_TASK, script: [{ content: 'Done.' }] });
  await bug.done;
  const sys = String(bug.agentSeen[0][0].content);
  assert.match(sys, /reproduces it/);
  assert.ok(sys.includes(BUG_FIRST_TEXT));
  assert.match(sys, /\*\.tmp\.test\.js/);
  const plain = run({ task: CHANGE_TASK, script: [{ content: 'Done.' }] });
  await plain.done;
  const sys2 = String(plain.agentSeen[0][0].content);
  assert.doesNotMatch(sys2, /reproduces it/);
  assert.match(sys2, /\*\.tmp\.test\.js/);
});

test('a bug task that changes code before any test gets the test-first nudge once', async () => {
  const r = run({ task: BUG_TASK, script: [edit('src/unique.js', false), { content: 'Done.' }, { content: 'Done again.' }, { content: 'Final.' }] });
  await r.done;
  const last = texts(r.agentSeen.at(-1));
  assert.strictEqual(last.filter((x) => x.includes(BUG_NUDGE)).length, 1);
});

test('three edits in a row of its own test file send the oracle nudge; an edit of another file in between does not', async () => {
  const hit = run({ script: [edit('test/unique.test.js', true, 'ws_write'), edit('test/unique.test.js', false), edit('test/unique.test.js', false), { content: 'Final.' }] });
  await hit.done;
  const oracle = ORACLE_NUDGE('test/unique.test.js');
  assert.ok(texts(hit.agentSeen.at(-1)).some((x) => x === oracle));
  const miss = run({ script: [edit('test/unique.test.js', true, 'ws_write'), edit('src/a.js', false), edit('test/unique.test.js', false), edit('test/unique.test.js', false), { content: 'Final.' }] });
  await miss.done;
  assert.ok(!miss.agentSeen.flat().some((m) => String(m.content || '') === ORACLE_NUDGE('test/unique.test.js')));
  const notOwn = run({ script: [edit('test/old.test.js', false), edit('test/old.test.js', false), edit('test/old.test.js', false), { content: 'Final.' }] });
  await notOwn.done;
  assert.ok(!notOwn.agentSeen.flat().some((m) => String(m.content || '').startsWith('You edited your own test')));
});

test('a scratch test the agent created is removed before the report; a normal test file stays', async () => {
  const r = run({ script: [edit('src/unique.tmp.test.js', true, 'ws_write'), edit('test/keep.test.js', true, 'ws_write'), { content: 'Final.' }, { content: 'Reviewed.' }, { content: 'Final.' }] });
  const events = await r.done;
  assert.deepStrictEqual(r.discarded, ['src/unique.tmp.test.js']);
  const cleanup = events.find((e) => e.type === 'cleanup');
  assert.deepStrictEqual(cleanup && cleanup.removed, ['src/unique.tmp.test.js']);
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.match(done.content, /Removed temporary tests: src\/unique\.tmp\.test\.js\./);
});

test('a scratch test that runs nothing is removed at once: no rewrite nudge, and the report says so', async () => {
  const vacuousTmp = (p) => (/\.tmp\.test\./.test(p) ? [{ kind: 'vacuous', text: 'runs no checks' }] : []);
  const r = run({ lint: vacuousTmp, script: [edit('src/unique.tmp.test.js', true, 'ws_write'), { content: 'Final.' }, { content: 'Reviewed.' }, { content: 'Final.' }] });
  const events = await r.done;
  assert.deepStrictEqual(r.discarded, ['src/unique.tmp.test.js']);
  assert.ok(!r.agentSeen.flat().some((m) => String(m.content || '').includes('These test files run no checks')));
  assert.match(events.at(-1).content, /Removed temporary tests: src\/unique\.tmp\.test\.js\./);
});

test('without a discard method the run finishes with no cleanup event and no removed line', async () => {
  const r = run({ discard: false, script: [edit('src/unique.tmp.test.js', true, 'ws_write'), { content: 'Final.' }, { content: 'Reviewed.' }, { content: 'Final.' }] });
  const events = await r.done;
  assert.strictEqual(events.find((e) => e.type === 'cleanup'), undefined);
  assert.doesNotMatch(events.at(-1).content, /Removed temporary tests/);
});

test('agentboost: a bug task is recognised by its words', () => {
  assert.strictEqual(isBugTask('Fix the crash in parser'), true);
  assert.strictEqual(isBugTask('Исправь ошибку в разборе'), true);
  assert.strictEqual(isBugTask('Это не работает'), true);
  assert.strictEqual(isBugTask('Write a helper that sums numbers'), false);
  assert.strictEqual(isBugTask(undefined), false);
});

test('agentboost: scratch test names and test paths', () => {
  assert.ok(TMP_TEST_RE.test('src/a.tmp.test.js'));
  assert.strictEqual(isTmpTest('src/a.tmp.test.ts'), true);
  assert.strictEqual(isTmpTest('src/a.test.js'), false);
  assert.strictEqual(isTmpTest('src/a.tmp.js'), false);
  for (const p of ['a.test.js', 'src/a.spec.ts', 'x/test_foo.py', 'foo_test.py', 'test/anything.js', 'tests/a.js', 'pkg/__tests__/b.js']) assert.strictEqual(isTestPath(p), true, p);
  for (const p of ['src/app.js', 'src/testing.js', 'latest.js']) assert.strictEqual(isTestPath(p), false, p);
});

test('agentboost: the tracker lists own tests, and fires the oracle on the third edit in a row once per file', () => {
  const t = createOwnTestTracker();
  assert.strictEqual(t.onEdit('test/a.test.js', false), null, 'not created by the agent: not its own');
  assert.strictEqual(t.onEdit('src/x.tmp.test.js', true), null);
  assert.strictEqual(t.onEdit('src/x.tmp.test.js', false), null);
  assert.strictEqual(t.streak('src/x.tmp.test.js'), 2);
  assert.strictEqual(t.onEdit('src/x.tmp.test.js', false), 'oracle');
  assert.strictEqual(t.onEdit('src/x.tmp.test.js', false), null, 'the fourth edit is not the third');
  assert.strictEqual(t.onEdit('src/y.js', false), null);
  assert.strictEqual(t.streak('src/x.tmp.test.js'), 0);
  assert.deepStrictEqual(t.own(), ['src/x.tmp.test.js']);
  assert.deepStrictEqual(t.tmp(), ['src/x.tmp.test.js']);
  t.drop('src/x.tmp.test.js');
  assert.deepStrictEqual(t.own(), []);
});
