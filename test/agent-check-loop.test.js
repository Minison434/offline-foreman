const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

// the same stub as in agent-gate.test.js, plus: the project tests can run (ws_test is counted) and the step budget is a setting

const GOAL = 'Add uniqueBy to src/sum.js: uniqueBy returns the unique items in order.';
const TASK = { title: 'Add uniqueBy', role: 'agent', goal: GOAL, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const READ_TASK = { ...TASK, title: 'Explain sum', goal: 'Explain what src/sum.js exports.' };
const QUOTE = 'uniqueBy returns the unique items in order.';
const SPEC_OK = JSON.stringify({
  requirements: [{
    quote: QUOTE,
    kind: 'behaviour',
    test: "const assert = require('node:assert');\nconst { uniqueBy } = require('./src/sum.js');\nassert.deepStrictEqual(uniqueBy([1, 1, 2], (x) => x), [1, 2]);\n",
    limit: null,
  }],
});
const BAD = 'module.exports = { sum: (a, b) => a + b, uniqueBy: (items) => items };\n';
const GOOD = 'module.exports = { sum: (a, b) => a + b, uniqueBy: (items, key) => { const seen = new Set(); return items.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); } };\n';
const PLAN = { type: 'function', function: { name: 'ws_plan', arguments: { items: ['write uniqueBy'] } } };
const WRITE = (content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: 'src/sum.js', content } } });
const CHECK = { type: 'function', function: { name: 'ws_check', arguments: {} } };
const DISPUTE = { type: 'function', function: { name: 'ws_dispute', arguments: { id: 'R1', reason: 'the statement does not say that uniqueBy keeps the key order' } } };

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const isArbiterCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.verdict);
const nudgeKinds = (events) => events.filter((e) => e.type === 'nudge').map((e) => e.kind);
const checkResults = (events) => events.filter((e) => e.type === 'action-result' && e.name === 'ws_check').map((e) => String(e.result));

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  return root;
}

/**
 * replies: the agent's answers in order (the last one repeats). testRun: what ws_test answers (ok, result).
 * wsTests counts the project test runs, gate evaluations are read from the events.
 */
function setup({ acceptance = true, task = TASK, replies = [{ content: 'Done.' }], maxSteps, testRun = { ok: true, result: '# pass 1\n# fail 0' } } = {}) {
  const root = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: acceptance, agentAcceptMax: 10, agentGate: true, traceTurns: false };
  if (maxSteps !== undefined) cfg.agentMaxSteps = maxSteps;
  const counts = { wsTests: 0 };
  const ws = {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => true,
    tools: () => [
      { type: 'function', function: { name: 'ws_check', description: 'check', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'ws_dispute', description: 'dispute', parameters: { type: 'object', properties: {} } } },
    ],
    lint: () => [],
    sandbox: () => sandbox,
    hideFiles: () => async () => {},
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name, args = {}) => {
      if (name === 'ws_test') { counts.wsTests += 1; return { ok: testRun.ok, result: testRun.result }; }
      if (name === 'ws_tree') return { ok: true, result: 'src/\n  sum.js' };
      if (name === 'ws_write') {
        fs.writeFileSync(path.join(root, args.path), String(args.content));
        return { ok: true, result: 'written', edit: { path: args.path, created: false, id: `cp-${Math.random().toString(36).slice(2)}`, preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
  const agentCalls = [];
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'loop-eng-')),
    chat: async (req) => {
      if (isSpecCall(req)) return { content: SPEC_OK };
      if (isArbiterCall(req)) return { content: JSON.stringify({ verdict: 'code_wrong', reason: 'the statement requires it' }) };
      agentCalls.push(req);
      const r = replies[Math.min(agentCalls.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, root, agentCalls, events, counts, emit: (e) => events.push(e) };
}

test('three ws_check in a row with no change and passing checks: the run ends as the report on step 3', async () => {
  const replies = [{ toolCalls: [WRITE(GOOD), CHECK] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }];
  const { eng, events, counts, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  assert.strictEqual(done.attempts, 3);
  assert.strictEqual(done.verified, true);
  assert.ok(nudgeKinds(events).includes('check-loop'), 'nudge check-loop');
  assert.strictEqual(events.filter((e) => e.type === 'gate').length, 1, 'gate evaluated once');
  assert.strictEqual(counts.wsTests, 1, 'project tests ran once');
  const results = checkResults(events);
  assert.strictEqual(results.length, 3);
  // the first line of every answer is the score line (b21 G2/P2b)
  assert.ok(results[0].startsWith('project tests: ok | requirements: 1 of 1 | limits: 0 of 0\nAll checks pass.'), results[0]);
  assert.ok(results[1].startsWith('Nothing changed since the last check. project tests: ok'));
  assert.ok(results[1].includes('All checks pass.'));
  assert.ok(results[2].startsWith('Nothing changed since the last check. project tests: ok'));
});

test('a ws_check after a change runs the checks again', async () => {
  const replies = [{ toolCalls: [WRITE(BAD), CHECK] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [CHECK] }, { content: 'Done.' }];
  const { eng, events, counts, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const results = checkResults(events);
  assert.strictEqual(results.length, 2);
  assert.ok(results[0].includes('The checks do not all pass'), 'first check is red');
  assert.ok(results[1].includes('All checks pass.'), 'after the change the checks run and pass');
  assert.ok(!results[1].startsWith('Nothing changed'));
  assert.ok(events.filter((e) => e.type === 'gate').length >= 2, 'two evaluations at least');
  assert.ok(counts.wsTests >= 2, 'project tests ran again after the change');
  const done = events.find((e) => e.type === 'done');
  assert.strictEqual(done.verified, true);
  assert.ok(!nudgeKinds(events).includes('check-loop'));
});

test('a report without changes is not refused by the gate, even when the project tests fail', async () => {
  const { eng, events, emit } = setup({ acceptance: false, task: READ_TASK, testRun: { ok: false, result: '# pass 1\n# fail 1' } });
  await eng.run(READ_TASK, emit);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  assert.strictEqual(done.attempts, 1, 'accepted with the first report');
  assert.ok(!nudgeKinds(events).includes('gate'), 'no gate nudge');
  assert.strictEqual(events.filter((e) => e.type === 'gate').length, 0, 'no gate evaluation without changes');
});

test('the step budget ends the run after changes: the final evaluation goes into done with requirements and checks', async () => {
  const replies = [
    { toolCalls: [WRITE(GOOD), CHECK] },
    { toolCalls: [WRITE(`${GOOD}// a\n`)] },
    { toolCalls: [WRITE(`${GOOD}// b\n`)] },
    { toolCalls: [WRITE(`${GOOD}// c\n`)] },
    { toolCalls: [WRITE(`${GOOD}// d\n`)] },
  ];
  const { eng, events, emit } = setup({ replies, maxSteps: 5 });
  await eng.run(TASK, emit);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  assert.ok(done.problems.some((p) => p.includes('step budget')), 'stop reason kept in problems');
  assert.ok(Array.isArray(done.requirements) && done.requirements.length === 1, 'requirements in done');
  assert.ok(done.checks && done.checks.visible && done.checks.accept, 'checks in done');
  assert.strictEqual(done.verified, true);
});
