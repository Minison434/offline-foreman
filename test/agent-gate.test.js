const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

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
// the first version does not implement uniqueBy; the second one does
const BAD = 'module.exports = { sum: (a, b) => a + b, uniqueBy: (items) => items };\n';
const GOOD = 'module.exports = { sum: (a, b) => a + b, uniqueBy: (items, key) => { const seen = new Set(); return items.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); } };\n';
const PLAN = { type: 'function', function: { name: 'ws_plan', arguments: { items: ['write uniqueBy'] } } };
const WRITE = (content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: 'src/sum.js', content } } });
const CHECK = { type: 'function', function: { name: 'ws_check', arguments: {} } };
const DISPUTE = { type: 'function', function: { name: 'ws_dispute', arguments: { id: 'R1', reason: 'the statement does not say that uniqueBy keeps the key order' } } };
const GATE_TOOL_NAMES = ['ws_check', 'ws_dispute'];

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const isArbiterCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.verdict);

/** A project folder with src/sum.js (the first version, without uniqueBy). */
function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  return root;
}

/**
 * Engine over a stub workspace. replies: the agent's answers in order (the last one repeats):
 * {content, toolCalls}. ws_write changes the file; the gate tools are listed only with agentGate, as in the real workspace.
 */
function setup({ gate = true, acceptance = true, rounds, replies = [{ content: 'Done.' }], arbiterReply = { verdict: 'code_wrong', reason: 'the statement requires it' }, task = TASK, trace = false } = {}) {
  const root = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: acceptance, agentAcceptMax: 10, agentGate: gate, traceTurns: trace };
  if (rounds !== undefined) cfg.agentGateRounds = rounds;
  const edits = [];
  const ws = {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => false,
    tools: () => (cfg.agentGate ? [
      { type: 'function', function: { name: 'ws_check', description: 'check', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'ws_dispute', description: 'dispute', parameters: { type: 'object', properties: {} } } },
    ] : []),
    lint: () => [],
    sandbox: () => sandbox,
    hideFiles: () => async () => {},
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name, args = {}) => {
      if (name === 'ws_tree') return { ok: true, result: 'src/\n  sum.js' };
      if (name === 'ws_write') {
        fs.writeFileSync(path.join(root, args.path), String(args.content));
        edits.push(args.path);
        return { ok: true, result: 'written', edit: { path: args.path, created: false, id: `cp-${edits.length}`, preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
  const specCalls = [];
  const arbiterCalls = [];
  const agentCalls = [];
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gate-eng-')),
    chat: async (req) => {
      if (isSpecCall(req)) {
        specCalls.push(req);
        return { content: SPEC_OK };
      }
      if (isArbiterCall(req)) {
        arbiterCalls.push(req);
        return { content: JSON.stringify(arbiterReply) };
      }
      agentCalls.push(req);
      const r = replies[Math.min(agentCalls.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, root, specCalls, arbiterCalls, agentCalls, events, edits, emit: (e) => events.push(e) };
}

const nudgeKinds = (events) => events.filter((e) => e.type === 'nudge').map((e) => e.kind);
const toolNames = (req) => (req.tools || []).map((x) => x.function && x.function.name);

test('gate on, no checks in the task: the plain report is accepted, no review nudges', async () => {
  const { eng, events, emit } = setup({ acceptance: false, task: READ_TASK });
  await eng.run(READ_TASK, emit);
  const kinds = nudgeKinds(events);
  for (const k of ['gate', 'self-review', 'matrix', 'strict-review', 'tests-not-run', 'tests-failed', 'diff-check', 'second-review']) {
    assert.ok(!kinds.includes(k), `no nudge ${k}`);
  }
  // no changes: the gate does not run at the report (b21g G6 / bug 1), so no gate event and no checks in done
  assert.ok(!events.some((e) => e.type === 'gate'), 'no gate event without changes');
  const done = events.find((e) => e.type === 'done');
  assert.strictEqual(done.verified, false, 'verified by the old rule: no tests ran');
  assert.deepStrictEqual(done.problems, []);
  assert.strictEqual(done.checks, undefined);
});

test('gate on: a failing requirement test sends the agent back, the fixed code is accepted', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(BAD)] }, { content: 'Done.' }, { toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }];
  const { eng, agentCalls, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const gateNudge = events.find((e) => e.type === 'nudge' && e.kind === 'gate');
  assert.ok(gateNudge, 'gate nudge');
  assert.ok(gateNudge.text.includes('requirement R1'), 'names R1');
  assert.ok(events.some((e) => e.type === 'gate' && e.ok === false), 'gate event not ok');
  const done = events.find((e) => e.type === 'done');
  assert.strictEqual(done.verified, true);
  assert.deepStrictEqual(done.problems, []);
  assert.strictEqual(agentCalls.length, 5);
  const first = agentCalls[0].messages.map((m) => m.content).join('\n');
  assert.ok(first.includes('(ws_check runs them at any time)'), 'phrase with the gate');
  assert.ok(first.includes(`R1 "${QUOTE}"`));
});

test('gate on, agentGateRounds 1: the second report goes through with the problems listed, verified false', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(BAD)] }, { content: 'Done.' }, { content: 'Done.' }];
  const { eng, events, emit } = setup({ replies, rounds: 1 });
  await eng.run(TASK, emit);
  assert.strictEqual(events.filter((e) => e.type === 'nudge' && e.kind === 'gate').length, 1);
  const done = events.find((e) => e.type === 'done');
  assert.strictEqual(done.verified, false);
  assert.ok(done.problems.some((p) => p.includes('requirement R1 test fails')), 'problem R1');
});

test('ws_check: the tool result lists the failing requirement; the tool is offered only with the gate', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [CHECK] }, { toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }];
  const { eng, agentCalls, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const tools = toolNames(agentCalls[0]);
  for (const n of GATE_TOOL_NAMES) assert.ok(tools.includes(n), `${n} offered`);
  const result = agentCalls[2].messages.find((m) => m.role === 'tool' && m.tool_name === 'ws_check');
  assert.ok(result, 'ws_check tool result');
  assert.ok(result.content.includes('The checks do not all pass'));
  assert.ok(result.content.includes('R1'), 'names R1');
  assert.ok(events.some((e) => e.type === 'done' && e.verified === true));
});

test('ws_dispute: the arbiter says the test is wrong, the test is withdrawn and the answer says so', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [DISPUTE] }, { content: 'Done.' }];
  const { eng, arbiterCalls, agentCalls, events, emit } = setup({ replies, arbiterReply: { verdict: 'test_wrong', reason: 'the statement does not say the order' }, trace: true });
  await eng.run(TASK, emit);
  assert.strictEqual(arbiterCalls.length, 1);
  const dispute = events.find((e) => e.type === 'dispute');
  assert.ok(dispute, 'dispute event');
  assert.strictEqual(dispute.id, 'R1');
  assert.strictEqual(dispute.verdict, 'test_wrong');
  assert.strictEqual(dispute.by, 'agent');
  assert.ok(events.some((e) => e.type === 'turn' && e.phase === 'arbiter' && e.id === 'R1'), 'arbiter turn');
  const result = agentCalls[3].messages.find((m) => m.role === 'tool' && m.tool_name === 'ws_dispute');
  assert.ok(result && result.content.startsWith('R1 is withdrawn'), 'withdrawn answer');
  assert.strictEqual(events.find((e) => e.type === 'done').verified, true);
});

test('gate off: no arbiter, no gate events, no gate tools offered, no gate nudge', async () => {
  const { eng, arbiterCalls, agentCalls, events, emit } = setup({ gate: false });
  await eng.run(TASK, emit);
  assert.strictEqual(arbiterCalls.length, 0);
  assert.ok(!events.some((e) => e.type === 'gate' || e.type === 'dispute'));
  assert.ok(!nudgeKinds(events).includes('gate'));
  for (const req of agentCalls) {
    const tools = toolNames(req);
    for (const n of GATE_TOOL_NAMES) assert.ok(!tools.includes(n), `${n} not offered`);
  }
  const first = agentCalls[0].messages.map((m) => m.content).join('\n');
  assert.ok(!first.includes('(ws_check runs them at any time)'), 'no phrase without the gate');
});
