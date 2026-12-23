const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createMissionStore } = require('../src/main/mission');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'po-'));
const TASK = { title: 'Build it', role: 'general', goal: 'Build the thing', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };

function build(planOnly) {
  const seen = [];
  const eng = createEngine({
    missionStore: createMissionStore(path.join(tmp(), 'm')),
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, planOnly }),
    dataDir: tmp(),
    chat: async (req) => {
      seen.push(req);
      // a model that ignores the instruction and makes a task anyway
      return { content: JSON.stringify({ reply: 'I start now', ready: true, more_steps: true, plan_steps: ['one', 'two'], suggestions: [], task: TASK }) };
    },
  });
  return { eng, seen };
}

test('in plan-only mode the manager is told to plan, and a task it makes anyway is dropped', async () => {
  const { eng, seen } = build(true);
  const r = await eng.send('Build me a todo app');
  assert.match(seen[0].messages[0].content, /PLAN-ONLY MODE is on/);
  assert.deepStrictEqual([r.ready, r.task, r.more, r.planOnly], [false, null, false, true]);
  assert.deepStrictEqual(r.steps, ['one', 'two'], 'the plan itself is kept');
});

test('in plan-only mode nothing runs: not a task, not a mission', async () => {
  const { eng, seen } = build(true);
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(events[0].type, 'error');
  assert.match(events[0].message, /plan-only mode/);
  const mevents = [];
  await eng.mission({ goal: 'Do a big thing' }, (e) => mevents.push(e));
  assert.strictEqual(mevents[0].phase, 'error');
  assert.strictEqual(seen.length, 0, 'no model was asked');
});

test('with the mode off everything works as before', async () => {
  const { eng, seen } = build(false);
  const r = await eng.send('Build me a todo app');
  assert.doesNotMatch(seen[0].messages[0].content, /PLAN-ONLY/);
  assert.strictEqual(r.ready, true);
  assert.ok(r.task);
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(events.at(-1).type, 'done');
});

test('the settings carry the mode and it is off by default', () => {
  const { SCHEMA } = require('../src/main/settings');
  const spec = SCHEMA.find((x) => x.key === 'planOnly');
  assert.deepStrictEqual([spec.type, spec.default], ['boolean', false]);
});
