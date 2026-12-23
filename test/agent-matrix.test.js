const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

// a change task: the plan needs an input/error matrix, every row is marked before the report
const task = (goal) => ({ title: 'T', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const NEEDED = 'The plan needs the input/error matrix: add "matrix": a list of inputs and edge cases with the expected behaviour for each (e.g. "null -> returns null")';
const MATRIX_NUDGE = 'Before you report, go through the input/error matrix';
const ITEMS = ['Read the module', 'Add the function', 'Run the tests'];
const MATRIX = ['null -> returns null', 'empty list -> returns empty list'];

function engineWith(script, seen, events, settings = {}) {
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async (name, args) => {
      if (name === 'ws_edit') return { ok: true, result: 'edited', edit: { path: 'a.js', created: false, id: 'e1', preview: '' } };
      if (args && args.path === 'missing.js') return { ok: false, result: 'no such file' };
      return { ok: true, result: 'ok' };
    },
  };
  let i = 0;
  return createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'amatrix-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      seen.push({ messages: req.messages, think: req.think, reasoningBudget: req.reasoningBudget });
      return script[Math.min(i++, script.length - 1)];
    },
  });
}

// the tool results the agent got back, in order
const toolResults = (seen) => seen.at(-1).messages.filter((m) => m.role === 'tool' && m.tool_name === 'ws_plan').map((m) => m.content);
// the nudges the agent got: the messages of the last request (every request repeats the history)
const matrixNudges = (seen) => seen.at(-1).messages.filter((m) => m.role === 'user' && m.content.startsWith(MATRIX_NUDGE));

test('ws_plan without a matrix is refused with the hint, then the same plan with a matrix is accepted', async () => {
  const seen = [];
  const eng = engineWith([call('ws_plan', { items: ITEMS }), call('ws_plan', { items: ITEMS, matrix: MATRIX }), { content: 'Done.' }], seen, []);
  await eng.run(task('Add a function to a.js'), () => {});
  assert.strictEqual(seen.length >= 2, true);
  assert.ok(seen[1].messages.some((m) => m.role === 'tool' && m.tool_name === 'ws_plan' && m.content === NEEDED));
  assert.ok(seen[2].messages.some((m) => m.role === 'tool' && m.tool_name === 'ws_plan' && m.content === 'plan saved (3 items)'));
});

test('before the report an agent with unchecked rows gets the nudge; after ws_plan check it may finish', async () => {
  const seen = [];
  const events = [];
  const eng = engineWith([
    call('ws_plan', { items: ITEMS, matrix: MATRIX }),
    call('ws_edit', { path: 'a.js' }),
    { content: 'Done.' }, // the self-review nudge comes first
    { content: 'Done.' }, // unchecked rows and a change: nudged with both rows
    call('ws_plan', { check: 1, how: 'unit test: null' }),
    { content: 'Done.' }, // row 2 still open: nudged again
    call('ws_plan', { check: 2, how: 'unit test: empty list' }),
    { content: 'Done, all rows checked.' }, // finishes
  ], seen, events);
  await eng.run(task('Add a function to a.js'), (e) => events.push(e));
  assert.strictEqual(matrixNudges(seen).length, 2);
  const first = matrixNudges(seen)[0].content;
  assert.ok(first.endsWith('1. null -> returns null; 2. empty list -> returns empty list. For an item that is not covered, add the test or fix the code first.'), first);
  assert.ok(first.includes('in ONE call, ws_plan {check: [<n>, <n>, ...], how: "<tests or evidence>"}'), first);
  assert.strictEqual(events.filter((e) => e.type === 'nudge').length >= 2, true);
  const planEvents = events.filter((e) => e.type === 'plan');
  assert.deepStrictEqual(planEvents.at(-1).matrix.map((x) => x.checked), [true, true]);
});

test('the matrix nudge is sent at most twice: then the report stands', async () => {
  const seen = [];
  const eng = engineWith([
    call('ws_plan', { items: ITEMS, matrix: MATRIX }),
    call('ws_edit', { path: 'a.js' }),
    { content: 'Done.' }, // self-review nudge
    { content: 'Done.' }, // matrix nudge 1
    { content: 'Done.' }, // matrix nudge 2
    { content: 'Done.' }, // no more matrix nudges: the report stands
    { content: 'Done.' },
  ], seen, []);
  await eng.run(task('Add a function to a.js'), () => {});
  assert.strictEqual(matrixNudges(seen).length, 2);
  assert.strictEqual(seen.length, 6);
});

test('planRequireMatrix false: items alone are accepted, no hint and no matrix nudge without a matrix', async () => {
  const seen = [];
  const events = [];
  const eng = engineWith([call('ws_plan', { items: ITEMS }), call('ws_edit', { path: 'a.js' }), { content: 'Done.' }], seen, events, { planRequireMatrix: false });
  await eng.run(task('Add a function to a.js'), (e) => events.push(e));
  assert.ok(seen.every((x) => x.messages.every((m) => m.content !== NEEDED)));
  assert.strictEqual(matrixNudges(seen).length, 0);
  const planEvents = events.filter((e) => e.type === 'plan');
  assert.strictEqual(planEvents.length, 1);
  assert.deepStrictEqual(planEvents[0].matrix, []);
});

test('step 1 of a change task on a llama model thinks with the plan budget 4096; step 3 after a failed call uses the agent budget', async () => {
  const seen = [];
  const eng = engineWith([
    call('ws_plan', { items: ITEMS, matrix: MATRIX }),
    call('ws_read', { path: 'missing.js' }),
    call('ws_read', { path: 'a.js' }),
    { content: 'Done.' },
  ], seen, [], { agentModel: 'llama:main-model', agentReasoningBudget: 1024 });
  await eng.run(task('Add a function to a.js'), () => {});
  const got = seen.slice(0, 4).map((x) => [x.think, x.reasoningBudget]);
  assert.deepStrictEqual(got, [[true, 4096], [false, 0], [true, 1024], [false, 0]]);
});

test('the plan budget is the larger of the two settings, 0 keeps the agent budget', async () => {
  const seen = [];
  const eng = engineWith([call('ws_plan', { items: ITEMS, matrix: MATRIX }), { content: 'Done.' }], seen, [], { agentModel: 'llama:main-model', agentReasoningBudget: 1024, planReasoningBudget: 0 });
  await eng.run(task('Add a function to a.js'), () => {});
  assert.deepStrictEqual([seen[0].think, seen[0].reasoningBudget], [true, 1024]);
});
