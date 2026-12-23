// Best state wiring in the engine: the best checked state is kept while the agent works and rolled back at the end
// of the run; agentThinkOnEdit makes the agent think before its first code edit and after a gate return.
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
const PLAN = { type: 'function', function: { name: 'ws_plan', arguments: { items: ['read src/sum.js', 'add uniqueBy', 'run the check'] } } };
const NOTE = { type: 'function', function: { name: 'ws_note', arguments: { text: 'looking at the code' } } };
const WRITE = (content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: 'src/sum.js', content } } });
const CHECK = { type: 'function', function: { name: 'ws_check', arguments: {} } };

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const isArbiterCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.verdict);

/** A project folder with src/sum.js (the first version, without uniqueBy). */
function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bests-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  return root;
}

/**
 * Engine over a stub workspace, as in test/agent-gate.test.js. extra: settings added to the config.
 * denyWrites: every ws_write is refused by the person.
 */
function setup({ replies, extra = {}, denyWrites = false, tests = false }) {
  const root = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bests-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: true, agentAcceptMax: 10, agentGate: true, agentBestState: true, ...extra };
  const ws = {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => tests,
    tools: () => (cfg.agentGate ? [
      { type: 'function', function: { name: 'ws_check', description: 'check', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'ws_dispute', description: 'dispute', parameters: { type: 'object', properties: {} } } },
    ] : []),
    lint: () => [],
    sandbox: () => sandbox,
    // the own test files are hidden while the project tests run without them (as the real workspace does)
    hideFiles: (paths) => {
      const saved = (paths || []).filter((p) => fs.existsSync(path.join(root, p))).map((p) => [p, fs.readFileSync(path.join(root, p), 'utf8')]);
      for (const [p] of saved) fs.rmSync(path.join(root, p), { force: true });
      return async () => { for (const [p, text] of saved) fs.writeFileSync(path.join(root, p), text); return []; };
    },
    discard: (rel) => { fs.rmSync(path.join(root, rel), { force: true }); return { ok: true }; },
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name, args = {}) => {
      if (name === 'ws_tree') return { ok: true, result: 'src/\n  sum.js' };
      if (name === 'ws_test') {
        // the project tests fail while an own test file (src/own.test.js) is there
        const red = fs.existsSync(path.join(root, 'src', 'own.test.js'));
        return red ? { ok: false, result: 'own test fails' } : { ok: true, result: 'tests pass' };
      }
      if (name === 'ws_write') {
        if (denyWrites) return { ok: false, denied: true, result: 'the person did not allow this change' };
        const existed = fs.existsSync(path.join(root, args.path));
        fs.mkdirSync(path.dirname(path.join(root, args.path)), { recursive: true });
        fs.writeFileSync(path.join(root, args.path), String(args.content));
        return { ok: true, result: 'written', edit: { path: args.path, created: !existed, id: `cp-${Math.random().toString(36).slice(2)}`, preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
  const agentCalls = [];
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bests-eng-')),
    chat: async (req) => {
      if (isSpecCall(req)) return { content: SPEC_OK };
      if (isArbiterCall(req)) return { content: JSON.stringify({ verdict: 'code_wrong', reason: 'the statement requires it' }) };
      agentCalls.push(req);
      const r = replies[Math.min(agentCalls.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, root, agentCalls, events, emit: (e) => events.push(e) };
}

const bestEvents = (events) => events.filter((e) => e.type === 'best-state');
const doneOf = (events) => events.find((e) => e.type === 'done');

test('green at step 3, broken at step 5, step budget used: the best checked state is restored', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [CHECK] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }];
  const { eng, root, agentCalls, events, emit } = setup({ replies, extra: { agentMaxSteps: 7 } });
  await eng.run(TASK, emit);
  // the broken state is replaced by the best one
  assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'sum.js'), 'utf8'), GOOD);
  // the agent was told about the regression after its check, before its next step
  const later = agentCalls[5].messages.map((m) => m.content).join('\n');
  assert.ok(later.includes('These checks passed earlier'), 'regress message reached the agent');
  assert.ok(later.includes('requirement R1'), 'names R1');
  const be = bestEvents(events);
  assert.strictEqual(be.length, 1);
  assert.strictEqual(be[0].restored, true);
  assert.deepStrictEqual(be[0].files, ['src/sum.js']);
  assert.strictEqual(be[0].reason, 'steps');
  const done = doneOf(events);
  assert.ok(done.content.includes('Restored the best checked state'), 'note in the report');
  assert.strictEqual(done.problems[0], 'step budget used');
});

test('agentBestState off: no best-state event, the last file stays, no regress message', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [CHECK] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }];
  const { eng, root, agentCalls, events, emit } = setup({ replies, extra: { agentMaxSteps: 7, agentBestState: false } });
  await eng.run(TASK, emit);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'sum.js'), 'utf8'), BAD);
  assert.strictEqual(bestEvents(events).length, 0);
  const later = agentCalls[5].messages.map((m) => m.content).join('\n');
  assert.ok(!later.includes('These checks passed earlier'), 'no regress message');
  assert.ok(!doneOf(events).content.includes('Restored the best checked state'));
});

test('agentGate off with agentBestState on: no best-state event', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [WRITE(BAD)] }];
  const { eng, root, events, emit } = setup({ replies, extra: { agentMaxSteps: 7, agentGate: false } });
  await eng.run(TASK, emit);
  assert.strictEqual(bestEvents(events).length, 0);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'sum.js'), 'utf8'), BAD);
});

test('denied change: the run ends with the refusal, no best-state event', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [WRITE(GOOD)] }];
  const { eng, events, emit } = setup({ replies, denyWrites: true });
  await eng.run(TASK, emit);
  const done = doneOf(events);
  assert.match(done.content, /not allowed/);
  assert.strictEqual(bestEvents(events).length, 0);
});

test('agentThinkOnEdit: the steps before the first code edit think, at most three; the step after is not one of them', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [NOTE] }, { toolCalls: [NOTE] }, { toolCalls: [NOTE] }, { toolCalls: [NOTE] }, { toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }];
  const { eng, agentCalls, emit } = setup({ replies, extra: { agentThinkOnEdit: true, agentBestState: false } });
  await eng.run(TASK, emit);
  const think = agentCalls.map((r) => r.think);
  assert.deepStrictEqual(think.slice(0, 5), [true, true, true, true, false]);
});

test('agentThinkOnEdit false: no thinking on the steps before the first edit', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [NOTE] }, { toolCalls: [NOTE] }, { toolCalls: [NOTE] }, { toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }];
  const { eng, agentCalls, emit } = setup({ replies, extra: { agentThinkOnEdit: false, agentBestState: false } });
  await eng.run(TASK, emit);
  assert.deepStrictEqual(agentCalls.slice(1, 4).map((r) => r.think), [false, false, false]);
});

test('agentThinkOnEdit: the step after a gate return thinks', async () => {
  // step 2 edits the file wrongly, step 3 reports: the gate sends it back, step 4 thinks, step 5 reports again
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(BAD)] }, { content: 'Done.' }, { toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }];
  const { eng, agentCalls, events, emit } = setup({ replies, extra: { agentThinkOnEdit: true, agentBestState: false } });
  await eng.run(TASK, emit);
  assert.ok(events.some((e) => e.type === 'nudge' && e.kind === 'gate'), 'gate sent the agent back');
  assert.strictEqual(agentCalls.length, 5);
  assert.deepStrictEqual(agentCalls.map((r) => r.think), [true, true, false, true, false]);
});

const SCRATCH = { type: 'function', function: { name: 'ws_write', arguments: { path: 'scratch.tmp.test.js', content: "test('scratch', () => {});\n" } } };
const OWN_RED = { type: 'function', function: { name: 'ws_write', arguments: { path: 'src/own.test.js', content: "throw new Error('red');\n" } } };

test('rollback: a scratch test removed before the report does not come back from the best state', async () => {
  // the best state (green) is kept; the scratch test is removed at the text-only reply; the run ends by the step budget
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [SCRATCH] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [CHECK] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [CHECK] }, { content: 'Done.' }, { toolCalls: [CHECK] }];
  const { eng, root, events, emit } = setup({ replies, extra: { agentMaxSteps: 8 } });
  await eng.run(TASK, emit);
  assert.strictEqual(fs.existsSync(path.join(root, 'scratch.tmp.test.js')), false, 'scratch test is not back');
  assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'sum.js'), 'utf8'), GOOD);
  const be = bestEvents(events);
  assert.strictEqual(be.length, 1);
  assert.strictEqual(be[0].restored, true);
  assert.deepStrictEqual(be[0].files, ['src/sum.js']);
});

test('rollback: done takes restored, verified and checks from the best state evaluation', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [CHECK] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }];
  const { eng, events, emit } = setup({ replies, extra: { agentMaxSteps: 7 } });
  await eng.run(TASK, emit);
  const done = doneOf(events);
  assert.strictEqual(done.restored, true);
  // the last evaluation (BAD) fails, the best one (GOOD) passes: the verdict is the best one
  assert.strictEqual(done.verified, true);
  assert.deepStrictEqual(done.checks.accept, { total: 1, pass: 1 });
  assert.deepStrictEqual(done.checks.visible, { ran: false, ok: true });
  assert.ok(!done.problems.some((p) => p.startsWith('the project tests fail')), 'no stale test line');
});

test('no rollback: own red test is removed, one final evaluation, verified true, no own test line', async () => {
  // the state is the best one (no rollback), the own red test is removed and the verdict is taken from one new evaluation
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(GOOD)] }, { toolCalls: [OWN_RED] }, { toolCalls: [CHECK] }, { toolCalls: [CHECK] }];
  const { eng, root, events, emit } = setup({ replies, tests: true, extra: { agentMaxSteps: 5 } });
  await eng.run(TASK, emit);
  assert.strictEqual(fs.existsSync(path.join(root, 'src', 'own.test.js')), false, 'own red test removed');
  assert.strictEqual(events.filter((e) => e.type === 'own-test' && e.action === 'removed').length, 1);
  assert.strictEqual(bestEvents(events).length, 1);
  assert.strictEqual(bestEvents(events)[0].restored, false);
  const finals = events.filter((e) => e.type === 'gate' && e.reason === 'final');
  assert.strictEqual(finals.length, 1, 'one final evaluation after the removal');
  const done = doneOf(events);
  assert.strictEqual(done.verified, true);
  assert.ok(!done.restored);
  assert.ok(!done.problems.some((p) => p.startsWith('own test file fails')), 'no own test line');
});
