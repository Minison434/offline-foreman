const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const task = (goal) => ({ title: 'T', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const NUDGE = 'First write a plan: call ws_plan with 3 to 8 items AND a matrix: every input and edge case (null, undefined, wrong type, empty, boundaries, error cases) with the expected behaviour — take them from the task text and the project docs; if the text is silent, choose the safe behaviour. Include boundaries exactly as the text states them ("up to and including" means <=), keys like "toString"/"constructor" as input (own properties only), invalid options (the error class the text names), and read-only calls that must not change state.';
const PLAN3 = { items: ['Read the module', 'Add the function', 'Run the tests'], matrix: ['a.js has no function -> reports it', 'empty input -> returns empty'] };
const count = (msgs) => msgs.filter((m) => m.content === NUDGE).length;

function engineWith(script, seen, events) {
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async () => ({ ok: true, result: 'ok', edit: undefined }),
  };
  let i = 0;
  return createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aplan-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      seen.push(req.messages);
      return script[Math.min(i++, script.length - 1)];
    },
  });
}

test('a change task without a plan on step 1 is nudged once to write one', async () => {
  const seen = [];
  const eng = engineWith([call('ws_read', { path: 'a.js' }), call('ws_read', { path: 'a.js' }), { content: 'Done.' }], seen, []);
  await eng.run(task('Add a function to a.js'), () => {});
  assert.ok(seen.length >= 3);
  assert.strictEqual(count(seen.at(-1)), 1);
});

test('a change task that answers without tools on step 1 is nudged once instead of finishing', async () => {
  const seen = [];
  const events = [];
  const eng = engineWith([{ content: 'I will do it.' }, { content: 'Done.' }], seen, events);
  await eng.run(task('Add a function to a.js'), (e) => events.push(e));
  assert.strictEqual(count(seen[1]), 1);
  assert.ok(seen.length >= 2);
});

test('with a plan on step 1 there is no nudge', async () => {
  const seen = [];
  const eng = engineWith([call('ws_plan', PLAN3), call('ws_read', { path: 'a.js' }), { content: 'Done.' }], seen, []);
  await eng.run(task('Add a function to a.js'), () => {});
  assert.ok(seen.length >= 3);
  assert.ok(seen.every((m) => count(m) === 0));
});

test('ws_plan emits a plan event with the items', async () => {
  const seen = [];
  const events = [];
  const eng = engineWith([call('ws_plan', PLAN3), { content: 'Done.' }], seen, events);
  await eng.run(task('Add a function to a.js'), (e) => events.push(e));
  const plan = events.filter((e) => e.type === 'plan');
  assert.strictEqual(plan.length, 1);
  assert.deepStrictEqual(plan[0].items.map((x) => x.text), PLAN3.items);
});

test('update changes a status, shown at the end of the next request and never in the system prompt', async () => {
  const seen = [];
  const eng = engineWith([call('ws_plan', PLAN3), call('ws_plan', { update: 1, status: 'in_progress' }), { content: 'Done.' }], seen, []);
  await eng.run(task('Add a function to a.js'), () => {});
  const last = seen.at(-1);
  const planMsg = last[last.length - 1];
  assert.strictEqual(planMsg.role, 'user');
  assert.ok(planMsg.content.startsWith('Plan:\n1. [in_progress] Read the module'));
  assert.ok(seen.every((m) => !m[0].content.includes('Plan:')));
});

test('read-only run: no plan nudge', async () => {
  const seen = [];
  const events = [];
  const eng = engineWith([{ content: 'It is in a.js.' }], seen, events);
  await eng.run(task('Add a function to a.js'), (e) => events.push(e), undefined, { readOnly: true });
  assert.ok(seen.length >= 1);
  assert.ok(seen.every((m) => count(m) === 0));
  assert.strictEqual(events.filter((e) => e.type === 'nudge').length, 0);
});

test('a question that reads files on step 1 gets no plan nudge', async () => {
  const seen = [];
  const events = [];
  const eng = engineWith([call('ws_read', { path: 'a.js' }), { content: 'It is in a.js.' }], seen, events);
  await eng.run(task('Where is the email validated in a.js?'), (e) => events.push(e));
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((m) => count(m) === 0));
  assert.strictEqual(events.filter((e) => e.type === 'nudge').length, 0);
});

test('a change task that reads files on step 1 gets exactly one plan nudge', async () => {
  const seen = [];
  const eng = engineWith([call('ws_read', { path: 'a.js' }), call('ws_read', { path: 'a.js' }), { content: 'Done.' }], seen, []);
  await eng.run(task('Add a function to a.js'), () => {});
  const last = seen.at(-1);
  assert.strictEqual(last.filter((m) => m.content === NUDGE).length, 1);
});
