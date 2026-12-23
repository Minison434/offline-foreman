const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const task = (goal) => ({ title: 'T', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });

function engine(script, calls = [], seen = []) {
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async (name) => { calls.push(name); return { ok: true, result: 'ok', edit: { id: 'e' + calls.length, path: 'a.js', created: true, preview: '' } }; },
  };
  let i = 0;
  return createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'anc-')),
    chat: async ({ messages }) => { seen.push(messages); const r = script[Math.min(i++, script.length - 1)]; if (r instanceof Error) throw r; return r; },
  });
}

test('a report that changed nothing for a task that asked for a change is sent back once', async () => {
  const calls = [];
  const seen = [];
  const eng = engine([
    { content: 'I have written the tests.' }, // claims the work, changed nothing: first the plan is asked for
    { content: 'I have written the tests.' }, // still nothing changed: the no-change nudge follows
    { content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: 'a.js', content: 'x' } } }] },
    { content: 'Created a.js.' },
  ], calls, seen);
  const events = [];
  await eng.run(task('Напиши тесты в test/a.test.js'), (e) => events.push(e));
  assert.deepStrictEqual(calls, ['ws_write']);
  const asked = (m) => m.some((x) => /No file has been changed or created yet/.test(String(x.content)));
  assert.strictEqual(asked(seen[0]), false);
  assert.strictEqual(asked(seen[2]), true);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('a question about the code is not pushed to change anything', async () => {
  const calls = [];
  const eng = engine([{ content: 'It is validated in validate.js.' }], calls);
  const events = [];
  await eng.run(task('Where is the email validated and what does it return for an empty string?'), (e) => events.push(e));
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(events.filter((e) => e.type === 'nudge').length, 0);
  assert.strictEqual(events.at(-1).content, 'It is validated in validate.js.');
});

test('a task that wants a change but keeps reporting nothing is asked at most twice', async () => {
  const eng = engine([{ content: 'Done.' }]);
  const events = [];
  await eng.run(task('Add a function to a.js'), (e) => events.push(e));
  // one nudge for the plan, then at most two for the missing change
  assert.strictEqual(events.filter((e) => e.type === 'nudge').length, 3);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('"no user query found" is retried with a fresh user message that restates the goal', async () => {
  const seen = [];
  const eng = engine([
    new Error('HTTP 500: {"error":"no user query found in messages"}'),
    { content: 'Carried on.' },
  ], [], seen);
  const events = [];
  await eng.run(task('Explain the module'), (e) => events.push(e));
  assert.strictEqual(events.at(-1).content, 'Carried on.');
  const last = seen.at(-1);
  assert.strictEqual(last.at(-1).role, 'user');
  assert.match(last.at(-1).content, /Goal again: Explain the module/);
});
