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
const PLAN = { type: 'function', function: { name: 'ws_plan', arguments: { items: ['write uniqueBy'] } } };
const WRITE = (content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: 'src/sum.js', content } } });
const DISPUTE = { type: 'function', function: { name: 'ws_dispute', arguments: { id: 'R1', reason: 'the statement does not say that uniqueBy keeps the key order' } } };

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const isArbiterCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.verdict);
const LENGTH = () => new Error('structured output was incomplete');

/** A project folder with src/sum.js; the workspace stub uses a real sandbox over it. */
function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-retry-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-retry-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const ws = {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => false,
    tools: () => [
      { type: 'function', function: { name: 'ws_check', description: 'check', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'ws_dispute', description: 'dispute', parameters: { type: 'object', properties: {} } } },
    ],
    lint: () => [],
    sandbox: () => sandbox,
    hideFiles: () => async () => {},
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name, args = {}) => {
      if (name === 'ws_tree') return { ok: true, result: 'src/\n  sum.js' };
      if (name === 'ws_write') {
        fs.writeFileSync(path.join(root, args.path), String(args.content));
        return { ok: true, result: 'written', edit: { path: args.path, created: false, id: 'cp-1', preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
  return { root, ws };
}

/**
 * Engine over the stub. specReply(req, n) gives the answer of the n-th spec call (or throws);
 * arbiterReply(req, n) the n-th arbiter answer; the agent answers from replies in order.
 */
function setup({ specReply = () => ({ content: SPEC_OK }), arbiterReply = () => ({ content: JSON.stringify({ verdict: 'test_wrong', reason: 'the statement does not say the order' }) }), replies = [{ content: 'Done.' }], trace = false, settings = {} } = {}) {
  const { ws } = makeProject();
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: true, agentAcceptMax: 10, agentGate: true, traceTurns: trace, ...settings };
  const specCalls = [];
  const arbiterCalls = [];
  const agentCalls = [];
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'spec-retry-eng-')),
    chat: async (req) => {
      if (isSpecCall(req)) {
        specCalls.push(req);
        return specReply(req, specCalls.length);
      }
      if (isArbiterCall(req)) {
        arbiterCalls.push(req);
        return arbiterReply(req, arbiterCalls.length);
      }
      agentCalls.push(req);
      const r = replies[Math.min(agentCalls.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, specCalls, arbiterCalls, agentCalls, events, emit: (e) => events.push(e) };
}

test('spec call: num_predict is 6000 plus the default spec reasoning budget, and the budget is passed as reasoningBudget', async () => {
  const { eng, specCalls, events, emit } = setup();
  await eng.run(TASK, emit);
  assert.strictEqual(specCalls.length, 1);
  const d = defaults();
  assert.strictEqual(specCalls[0].options.num_predict, 6000 + d.agentSpecReasoningBudget);
  assert.strictEqual(specCalls[0].reasoningBudget, d.agentSpecReasoningBudget);
  assert.strictEqual(specCalls[0].think, true);
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(spec && spec.requirements && spec.requirements.length === 1, 'spec event with requirements');
  assert.strictEqual(spec.retried, undefined, 'no retried flag without a retry');
});

test('spec call: thinking off means no reasoning budget in num_predict', async () => {
  const { eng, specCalls, emit } = setup({ settings: { agentThinking: false } });
  await eng.run(TASK, emit);
  assert.strictEqual(specCalls[0].think, false);
  assert.strictEqual(specCalls[0].reasoningBudget, 0);
  assert.strictEqual(specCalls[0].options.num_predict, 6000);
});

test('spec call: a length error on the first call gives one retry without reasoning, and the spec event says retried', async () => {
  const { eng, specCalls, events, emit } = setup({
    specReply: (req, n) => {
      if (n === 1) throw LENGTH();
      return { content: SPEC_OK };
    },
  });
  await eng.run(TASK, emit);
  assert.strictEqual(specCalls.length, 2, 'exactly two spec calls');
  assert.strictEqual(specCalls[1].think, false);
  assert.strictEqual(specCalls[1].reasoningBudget, 0);
  assert.strictEqual(specCalls[1].options.num_predict, 6000);
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(spec && spec.requirements && spec.requirements.length === 1, 'spec event with requirements');
  assert.strictEqual(spec.error, undefined);
  assert.strictEqual(spec.retried, true);
});

test('spec call: a length error on both calls is thrown out as a spec error with retried, and the trace gets a spec turn with the error', async () => {
  const { eng, specCalls, events, emit } = setup({
    trace: true,
    specReply: () => { throw LENGTH(); },
  });
  await eng.run(TASK, emit);
  assert.strictEqual(specCalls.length, 2, 'the retry is only one');
  const spec = events.find((e) => e.type === 'spec' && e.error);
  assert.ok(spec, 'spec event with error');
  assert.strictEqual(spec.retried, true);
  const turn = events.find((e) => e.type === 'turn' && e.phase === 'spec' && e.error);
  assert.ok(turn, 'spec turn with error');
  assert.strictEqual(turn.think, false);
});

test('arbiter call: num_predict is 1500 plus the arbiter reasoning budget, and a length error gives one retry without reasoning', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [DISPUTE] }, { content: 'Done.' }];
  const { eng, arbiterCalls, events, emit } = setup({
    replies,
    trace: true,
    arbiterReply: (req, n) => {
      if (n === 1) throw LENGTH();
      return { content: JSON.stringify({ verdict: 'test_wrong', reason: 'the statement does not say the order' }) };
    },
  });
  await eng.run(TASK, emit);
  assert.strictEqual(arbiterCalls.length, 2);
  assert.strictEqual(arbiterCalls[0].options.num_predict, 1500 + 2048);
  assert.strictEqual(arbiterCalls[0].reasoningBudget, 2048);
  assert.strictEqual(arbiterCalls[1].think, false);
  assert.strictEqual(arbiterCalls[1].reasoningBudget, 0);
  assert.strictEqual(arbiterCalls[1].options.num_predict, 1500);
  const dispute = events.find((e) => e.type === 'dispute');
  assert.ok(dispute, 'dispute event');
  assert.strictEqual(dispute.verdict, 'test_wrong');
});

test('arbiter call: an answer that is not an object is a gate failure, not a crash', async () => {
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE(BAD)] }, { toolCalls: [DISPUTE] }, { content: 'Done.' }];
  const { eng, arbiterCalls, events, emit } = setup({
    replies,
    arbiterReply: () => ({ content: 'not json at all' }),
  });
  await eng.run(TASK, emit);
  assert.ok(arbiterCalls.length >= 1, 'the arbiter was asked');
  assert.ok(events.some((e) => e.type === 'done'), 'the run finished');
  assert.ok(!events.some((e) => e.type === 'dispute' && e.verdict === 'test_wrong'), 'no verdict from a broken answer');
});
