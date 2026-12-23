const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createMissionStore, parsePlan, planMessages, PLAN_SCHEMA } = require('../src/main/mission');
const { defaults } = require('../src/main/settings');
const { createWorkspace } = require('../src/main/workspace');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mis-'));
const step = (title, role = 'general') => JSON.stringify({ status: 'continue', summary: 'going', why: 'next', next: { title, role, goal: `do ${title}`, inputs: ['fact from before'], acceptance: ['it is done'] } });
const done = JSON.stringify({ status: 'done', summary: 'all achieved', why: 'the goal is met', next: { title: '', role: 'general', goal: '', inputs: [], acceptance: [] } });
const blocked = JSON.stringify({ status: 'blocked', summary: 'stuck', why: 'needs the password of the server', next: { title: '', role: 'general', goal: '', inputs: [], acceptance: [] } });

function setup({ plans, critics = [], worker = () => 'step result', settings = {}, store } = {}) {
  const dir = tmp();
  const st = store || createMissionStore(path.join(dir, 'missions'));
  const seen = { plan: [], worker: 0, critic: 0 };
  let p = 0;
  let c = 0;
  const eng = createEngine({
    missionStore: st,
    getSettings: () => ({ ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: true, allowTestRun: false, ...settings }),
    dataDir: dir,
    chat: async (req) => {
      const f = req.format && req.format.properties;
      if (f && f.next) { seen.plan.push(req.messages.at(-1).content); return { content: plans[Math.min(p++, plans.length - 1)] }; }
      if (f && f.criteria) return { content: JSON.stringify({ criteria: ['command add works', 'command list works'] }) };
      if (f && f.fulfilled) { seen.criticMsg = req.messages.at(-1).content; seen.critic += 1; const score = critics[Math.min(c++, critics.length - 1)] ?? 9; return { content: JSON.stringify({ reason: 'check', missing: score >= 8 ? [] : ['the tests'], fulfilled: score >= 8 ? 'yes' : 'partly', score }) }; }
      if (String(req.messages[0].content).startsWith('You write the final report')) return { content: 'REPORT TEXT' };
      seen.worker += 1;
      const r = worker(seen.worker);
      if (r instanceof Error) throw r;
      return { content: r };
    },
  });
  return { eng, st, seen };
}
const run = async (ctx, goal, signal) => {
  const events = [];
  const m = await ctx.eng.mission({ goal }, (e) => events.push(e), signal);
  return { m, events, fin: events.find((e) => e.phase === 'finished') };
};

test('the plan answer is validated against the available workers', () => {
  assert.strictEqual(parsePlan(step('a', 'agent'), ['general', 'coder']).task.role, 'general', 'a worker that is not offered is replaced');
  assert.strictEqual(parsePlan(step('a', 'coder'), ['agent', 'general']).task.role, 'agent');
  assert.strictEqual(parsePlan('junk', ['general']), null);
  assert.deepStrictEqual(parsePlan(step('a'), ['general']).task.title, 'a');
  assert.strictEqual(parsePlan(done, ['general']).task, null);
  assert.ok(PLAN_SCHEMA.required.includes('next'));
});

test('a mission plans a step, runs it, plans again and finishes when the whole goal is met', async () => {
  const ctx = setup({ plans: [step('collect facts'), step('write the text'), done] });
  const { m, events, fin } = await run(ctx, 'Write a short report about hash tables');
  assert.deepStrictEqual([m.status, m.rounds.length], ['done', 2]);
  assert.strictEqual(fin.report, 'REPORT TEXT');
  assert.deepStrictEqual(events.filter((e) => e.phase === 'round').map((e) => e.title), ['collect facts', 'write the text']);
  assert.ok(events.some((e) => e.phase === 'check' && e.fulfilled === 'yes'));
  assert.match(ctx.seen.plan[1], /Round 1: collect facts[\s\S]*step result/, 'the second planning sees the first result');
  assert.strictEqual(ctx.st.load(m.id).status, 'done');
  assert.strictEqual(ctx.eng.missions().length, 1);
  assert.strictEqual(ctx.seen.critic, 1, 'one check of the whole goal, none per step');
});

test('the critic can send a mission back for more; after two refusals it is accepted', async () => {
  const ctx = setup({ plans: [step('a'), done, step('b'), done, done], critics: [3, 4, 5] });
  const { m, events } = await run(ctx, 'Do the thing');
  assert.strictEqual(m.status, 'done');
  assert.strictEqual(events.filter((e) => e.phase === 'check').length, 3);
  assert.match(ctx.seen.plan[2], /found this missing[\s\S]*the tests/);
});

test('failing steps make the planner change course, and five in a row end the mission as blocked', async () => {
  const ctx = setup({ plans: [step('try one')], worker: () => new Error('model crashed') });
  const { m, fin } = await run(ctx, 'Impossible job');
  assert.deepStrictEqual([m.status, m.rounds.length], ['blocked', 5]);
  assert.match(fin.reason, /five steps/);
  assert.match(ctx.seen.plan[2], /last 2 steps failed[\s\S]*change the approach/);
});

test('the planner can say blocked, and the round budget stops a mission that never finishes', async () => {
  const b = await run(setup({ plans: [step('a'), blocked] }), 'Needs the server');
  assert.deepStrictEqual([b.m.status, b.fin.reason], ['blocked', 'needs the password of the server']);
  const long = await run(setup({ plans: [step('again')], settings: { missionMaxRounds: 3 } }), 'Endless');
  assert.deepStrictEqual([long.m.status, long.m.rounds.length], ['budget', 3]);
});

test('stopping ends the mission as stopped and a saved mission can be resumed', async () => {
  const ac = new AbortController();
  const ctx = setup({ plans: [step('first'), step('second'), done], worker: (n) => { if (n === 1) ac.abort(); return 'result'; } });
  const first = await run(ctx, 'Stop me', ac.signal);
  assert.strictEqual(first.m.status, 'stopped');
  const saved = ctx.st.load(first.m.id);
  assert.strictEqual(saved.status, 'stopped');
  const events = [];
  const resumed = await ctx.eng.mission({ resumeId: saved.id }, (e) => events.push(e));
  assert.strictEqual(resumed.status, 'done');
  assert.ok(events.find((e) => e.phase === 'start').resumed);
  assert.ok(resumed.rounds.length >= saved.rounds.length);
});

test('the inner run events carry the mission id and steps do not show their own critic', async () => {
  const ctx = setup({ plans: [step('a'), done] });
  const { events } = await run(ctx, 'Goal');
  assert.ok(events.some((e) => e.type === 'done' && e.mission));
  assert.ok(!events.some((e) => e.type === 'critic'));
});

test('the goal becomes requirements: shown to the planner, saved, and given to the final check', async () => {
  const ctx = setup({ plans: [step('a'), done] });
  const { m, events } = await run(ctx, 'Build the todo tool');
  assert.deepStrictEqual(m.criteria, ['command add works', 'command list works']);
  assert.ok(events.some((e) => e.phase === 'criteria' && e.criteria.length === 2));
  assert.match(ctx.seen.plan[0], /REQUIREMENTS[\s\S]*1\. command add works/);
  assert.match(ctx.seen.criticMsg, /ACCEPTANCE CRITERIA[\s\S]*command list works/);
});

test('with the project agent on, file and code steps go to the agent whatever the planner chose', () => {
  const { routeRole } = require('../src/main/mission');
  assert.strictEqual(routeRole({ title: 'Create todo.js', goal: 'write the module', role: 'coder' }, true).role, 'agent');
  assert.strictEqual(routeRole({ title: 'Запуск тестов', goal: 'run', role: 'general' }, true).role, 'agent');
  assert.strictEqual(routeRole({ title: 'Summarise findings', goal: 'a short summary', role: 'general' }, true).role, 'general');
  assert.strictEqual(routeRole({ title: 'Create a file', goal: 'x', role: 'coder' }, false).role, 'coder');
  assert.strictEqual(routeRole({ title: 'Open the site', goal: 'create', role: 'operator' }, true).role, 'operator');
});

test('the verifier answer is read line by line; only FAIL lines count', () => {
  const { parseVerification } = require('../src/main/mission');
  const text = '1. PASS - add is in todo.js line 4\n2. FAIL - there is no code that reads process.argv\n- 3) **FAIL**: list prints nothing\nsome free text';
  assert.deepStrictEqual(parseVerification(text, ['add works', 'cli works', 'list works']), ['cli works: there is no code that reads process.argv', 'list works: list prints nothing']);
  assert.deepStrictEqual(parseVerification('everything is fine', ['a']), []);
  assert.deepStrictEqual(parseVerification('1. PASS - ok', ['a']), []);
});

test('the decision model checks every requirement on the real files and sends the mission back when one is not met', async () => {
  const asked = [];
  const ws = { enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async (name) => (name === 'ws_tree' ? { ok: true, result: 'todo.js' } : { ok: true, result: '     1  module.exports = {};' }) };
  const decider = async (state, questions) => {
    asked.push(Object.keys(questions).length);
    return { r1: { type: 'noul', noul: 0.99 }, r2: { type: 'noul', noul: asked.length === 1 ? 0.0001 : 0.97 } };
  };
  const dir = tmp();
  const store = createMissionStore(path.join(dir, 'missions'));
  const plans = [step('write it', 'agent'), done, step('add the command line', 'agent'), done, done];
  let p = 0;
  const eng = createEngine({
    decider, workspace: ws, missionStore: store,
    getSettings: () => ({ ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: false, allowTestRun: false, decisionModel: 'nimble-v3' }),
    dataDir: dir,
    chat: async (req) => {
      const f = req.format && req.format.properties;
      if (f && f.next) return { content: plans[Math.min(p++, plans.length - 1)] };
      if (f && f.criteria) return { content: JSON.stringify({ criteria: ['commands exist', 'command line works'] }) };
      if (String(req.messages[0].content).startsWith('You write the final report')) return { content: 'REPORT' };
      if (req.tools) return { content: '1. PASS - ok\n2. PASS - ok' }; // the agent's own check says everything is fine
      return { content: 'step result' };
    },
  });
  const events = [];
  const m = await eng.mission({ goal: 'Build the tool' }, (e) => events.push(e));
  const verified = events.filter((e) => e.phase === 'verified');
  assert.strictEqual(verified[0].failures.length, 1);
  assert.match(verified[0].failures[0], /command line works: the decision model judged it not met/);
  assert.strictEqual(verified[1].failures.length, 0);
  assert.strictEqual(m.status, 'done');
  assert.ok(m.rounds.length >= 2, 'the work went on after the first rejection');
});

test('taskOf keeps the constraints of a plan step', () => {
  const { taskOf } = require('../src/main/mission');
  const kept = taskOf({ title: 't', goal: 'g', role: 'agent', constraints: ['keep the API'] }, 'English');
  assert.deepStrictEqual(kept.constraints, ['keep the API']);
  assert.deepStrictEqual(taskOf({ title: 't', goal: 'g', role: 'agent' }, '').constraints, []);
  assert.deepStrictEqual(taskOf({ title: 't', goal: 'g', role: 'agent', constraints: 'bad' }, '').constraints, []);
});

test('mission: a step about a project file goes to the agent though the planner named general', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'sales.csv'), 'a;1\n');
  const getSettings = () => ({ ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: false, workspaceFolder: dir, allowFileRead: true });
  const plans = [step('Summarize sales.csv', 'general'), done];
  const eng = createEngine({
    missionStore: createMissionStore(path.join(tmp(), 'missions')),
    getSettings,
    dataDir: tmp(),
    workspace: createWorkspace({ getSettings, deps: {}, checkpointDir: path.join(tmp(), 'cp') }),
    chat: async (req) => {
      const f = req.format && req.format.properties;
      if (f && f.next) return { content: plans.shift() || done };
      if (f && f.criteria) return { content: JSON.stringify({ criteria: [] }) };
      return { content: 'done' };
    },
  });
  const events = [];
  await eng.mission({ goal: 'Look at the sales' }, (e) => events.push(e));
  assert.deepStrictEqual(events.filter((e) => e.phase === 'step').map((e) => e.role), ['agent']);
});
