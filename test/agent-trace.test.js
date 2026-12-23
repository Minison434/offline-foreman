const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { loadSkills } = require('../src/main/skills');

const root = path.join(__dirname, '..');
const realSkills = () => loadSkills(path.join(root, 'skills')).skills;
const TASK = { title: 'Unique', role: 'agent', goal: 'Write uniqueBy: 0 and -0 are different keys, NaN is one key.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const PATH_TASK = { ...TASK, title: 'Static files', goal: 'Resolve the requested path inside the static folder so a file cannot leave it.' };
const isReviewer = (req) => Boolean(req.format && req.format.properties && req.format.properties.ok);
const call = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const edit = (p) => call('ws_edit', { path: p, created: false });
const PLAN = { items: ['Read the module', 'Add uniqueBy', 'Run the tests'], matrix: ['0 and -0 -> two items', 'NaN and NaN -> one item'] };
const DIFF_BEFORE = 'const a = 1;\n';
const DIFF_AFTER = 'const a = 2;\n';

// one run: [script] are the agent's answers in order (the last one repeats); the reviewer is answered by [reviewer]
function run({ task = TASK, script, reviewer = () => ({ content: '{"ok":true,"issues":[]}' }), settings = {}, getSkills }) {
  const reviewerCalls = [];
  const agentSeen = [];
  const answers = [];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [],
    readText: (p) => (p === 'src/unique.js' ? DIFF_AFTER : `// content of ${p}`),
    readCheckpoint: () => ({ path: 'src/unique.js', full: true, existed: true, before: DIFF_BEFORE }),
    run: async (name, args) => ({ ok: true, result: 'ok', edit: { id: 'cp' + Math.random().toString(16).slice(2, 10), path: args.path, created: false, preview: '' } }),
  };
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'asr-trace-')),
    getSkills,
    chat: async (req) => {
      if (isReviewer(req)) { reviewerCalls.push(req); return reviewer(reviewerCalls.length, req); }
      agentSeen.push(req.messages);
      const answer = script[Math.min(i++, script.length - 1)];
      answers.push(answer);
      return answer;
    },
  });
  return { eng, reviewerCalls, agentSeen, answers };
}

// the agent: plan with matrix, a change, the self review, the matrix rows checked, then the report
const CHANGE_SCRIPT = [
  call('ws_plan', PLAN),
  edit('src/unique.js'),
  { content: 'Done.' }, // the self review nudge comes next
  { content: 'Reviewed.' }, // the matrix nudge comes next
  call('ws_plan', { check: 1, how: 'test: 0 and -0' }),
  call('ws_plan', { check: 2, how: 'test: NaN' }),
  { content: 'Reviewed.' }, // the strict review runs here
  { content: 'Fixed.' },
  { content: 'Final.' },
];

const turnsOf = (events) => events.filter((e) => e.type === 'turn');

test('with traceTurns on every model answer gives one turn event with the same content and tool calls', async () => {
  const { eng, answers } = run({ script: CHANGE_SCRIPT, settings: { traceTurns: true } });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const turns = turnsOf(events);
  assert.ok(turns.length > 0);
  assert.strictEqual(turns.length, answers.length);
  assert.deepStrictEqual(turns.map((t) => t.content), answers.map((a) => a.content || ''));
  assert.deepStrictEqual(turns.map((t) => t.toolCalls.map((c) => c.name)), answers.map((a) => (a.toolCalls || []).map((c) => c.function.name)));
  assert.deepStrictEqual(turns.map((t) => t.step), turns.map((_, k) => k + 1));
  const first = turns[1].toolCalls[0];
  assert.strictEqual(first.name, 'ws_edit');
  assert.deepStrictEqual(first.args, { path: 'src/unique.js', created: false });
  for (const t of turns) {
    assert.strictEqual(t.promptTokens, null);
    assert.strictEqual(t.evalTokens, null);
    assert.strictEqual(t.doneReason, null);
    assert.strictEqual(typeof t.ms, 'number');
    assert.strictEqual(typeof t.think, 'boolean');
  }
});

test('with traceTurns off there are no turn events', async () => {
  const { eng } = run({ script: CHANGE_SCRIPT });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(defaults().traceTurns, false);
  assert.strictEqual(turnsOf(events).length, 0);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('a change followed by a report gets a self-review nudge with its kind and text', async () => {
  const { eng } = run({ script: CHANGE_SCRIPT });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const selfReview = events.filter((e) => e.type === 'nudge' && e.kind === 'self-review');
  assert.strictEqual(selfReview.length, 1);
  assert.ok(selfReview[0].text.length > 0);
  assert.match(selfReview[0].text, /review your own work/);
  assert.strictEqual(selfReview[0].read, 0);
  assert.strictEqual(selfReview[0].need, 0);
});

test('with agentSelfReview off there is no self-review nudge, and the strict review still runs', async () => {
  const { eng, reviewerCalls, agentSeen } = run({ script: CHANGE_SCRIPT, settings: { agentSelfReview: false } });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.ok(!events.some((e) => e.type === 'nudge' && e.kind === 'self-review'));
  assert.ok(!agentSeen.flat().some((m) => String(m.content || '').includes('review your own work')));
  assert.strictEqual(reviewerCalls.length, 1);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('with agentSkillChecklists on the skills event is sent, with it off there is none', async () => {
  const on = run({ task: PATH_TASK, script: [{ content: 'Done.' }], getSkills: realSkills });
  const onEvents = [];
  await on.eng.run(PATH_TASK, (e) => onEvents.push(e));
  assert.ok(onEvents.some((e) => e.type === 'skills'));

  const off = run({ task: PATH_TASK, script: [{ content: 'Done.' }], getSkills: realSkills, settings: { agentSkillChecklists: false } });
  const offEvents = [];
  await off.eng.run(PATH_TASK, (e) => offEvents.push(e));
  assert.ok(!offEvents.some((e) => e.type === 'skills'));
  assert.ok(!off.agentSeen[0].some((m) => String(m.content || '').includes('Checklists for this task')));
});
