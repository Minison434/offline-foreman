const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

// the stub of agent-check-loop.test.js; here every project test run is red, and the failure count of ws_test is what is checked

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
const GOOD = 'module.exports = { sum: (a, b) => a + b, uniqueBy: (items, key) => { const seen = new Set(); return items.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); } };\n';
const WRITE = (content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: 'src/sum.js', content } } });
const TEST = { type: 'function', function: { name: 'ws_test', arguments: {} } };
const STUCK = 'the agent was stuck repeating a failing call';

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const isArbiterCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.verdict);

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'failcount-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  return root;
}

function setup({ replies, maxSteps }) {
  const root = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'failcount-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: false, agentAcceptMax: 10, agentGate: true, traceTurns: false };
  if (maxSteps !== undefined) cfg.agentMaxSteps = maxSteps;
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
      if (name === 'ws_test') return { ok: false, result: '# pass 1\n# fail 1' };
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
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'failcount-eng-')),
    chat: async (req) => {
      if (isSpecCall(req)) return { content: SPEC_OK };
      if (isArbiterCall(req)) return { content: JSON.stringify({ verdict: 'code_wrong', reason: 'the statement requires it' }) };
      agentCalls.push(req);
      const r = replies[Math.min(agentCalls.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, root, events, emit: (e) => events.push(e) };
}

test('a) red ws_test runs before and after a real edit: the count starts again, the run is not stopped as a loop', async () => {
  const replies = [
    ...Array(5).fill({ toolCalls: [TEST] }),
    { toolCalls: [WRITE(GOOD)] },
    ...Array(3).fill({ toolCalls: [TEST] }),
    { content: 'Done.' },
  ];
  const { eng, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  const testCalls = events.filter((e) => e.type === 'action-result' && e.name === 'ws_test').length;
  assert.strictEqual(testCalls, 8, 'all eight red test runs happened');
  assert.ok(!done.problems.includes(STUCK), 'not stopped as a loop');
});

test('b) six red ws_test in a row with no change between: the run stops as a loop', async () => {
  const replies = [...Array(6).fill({ toolCalls: [TEST] }), { content: 'Done.' }];
  const { eng, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  assert.ok(done.problems.includes(STUCK), 'stopped as a loop');
  const testCalls = events.filter((e) => e.type === 'action-result' && e.name === 'ws_test').length;
  assert.strictEqual(testCalls, 6);
});
