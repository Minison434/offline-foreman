const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

// the stub of agent-check-loop.test.js, plus discard (the real workspace removes the file) and created (a new file)

const GOAL = 'Add uniqueBy to src/sum.js: uniqueBy returns the unique items in order.';
const TASK = { title: 'Add uniqueBy', role: 'agent', goal: GOAL, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const SPEC_OK = JSON.stringify({
  requirements: [{
    quote: 'uniqueBy returns the unique items in order.',
    kind: 'behaviour',
    test: "const assert = require('node:assert');\nconst { uniqueBy } = require('./src/sum.js');\nassert.deepStrictEqual(uniqueBy([1, 1, 2], (x) => x), [1, 2]);\n",
    limit: null,
  }],
});
const GOOD = 'module.exports = { sum: (a, b) => a + b, uniqueBy: (items, key) => { const seen = new Set(); return items.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); } };\n';
const TMP_PATH = 'src/x.tmp.test.js';
const TMP_BODY = "const assert = require('node:assert');\nassert.ok(true);\n";
const WRITE = (p, content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: p, content } } });
const TEST = { type: 'function', function: { name: 'ws_test', arguments: {} } };
const STUCK = 'the agent was stuck repeating a failing call';

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const isArbiterCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.verdict);

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tmpclean-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  return root;
}

function setup({ replies, maxSteps, testOk = false }) {
  const root = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmpclean-data-'));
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
    ],
    lint: () => [],
    sandbox: () => sandbox,
    hideFiles: () => async () => {},
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    discard: (rel) => {
      try { fs.rmSync(path.join(root, rel), { force: true }); return { ok: true }; } catch { return { ok: false }; }
    },
    run: async (name, args = {}) => {
      if (name === 'ws_test') return { ok: testOk, result: testOk ? '# pass 1\n# fail 0' : '# pass 0\n# fail 1' };
      if (name === 'ws_tree') return { ok: true, result: 'src/' };
      if (name === 'ws_write') {
        const abs = path.join(root, args.path);
        const created = !fs.existsSync(abs);
        fs.writeFileSync(abs, String(args.content));
        return { ok: true, result: 'written', edit: { path: args.path, created, id: `cp-${Math.random().toString(36).slice(2)}`, preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
  const agentCalls = [];
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tmpclean-eng-')),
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

test('c1) the step budget ends the run with a scratch test of the agent in the project: it is removed, cleanup event is there', async () => {
  const replies = [
    { toolCalls: [WRITE(TMP_PATH, TMP_BODY)] },
    { toolCalls: [WRITE('src/sum.js', GOOD)] },
    { toolCalls: [WRITE('src/sum.js', `${GOOD}// a\n`)] },
  ];
  const { eng, root, events, emit } = setup({ replies, maxSteps: 3 });
  await eng.run(TASK, emit);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  assert.ok(done.problems.includes('step budget used'), 'stopped by the step budget');
  assert.strictEqual(fs.existsSync(path.join(root, TMP_PATH)), false, 'scratch test removed');
  const cleanup = events.find((e) => e.type === 'cleanup');
  assert.ok(cleanup && cleanup.removed.includes(TMP_PATH), 'cleanup event names the file');
});

test('c2) a loop stop with a scratch test of the agent in the project: it is removed, cleanup event is there', async () => {
  const replies = [{ toolCalls: [WRITE(TMP_PATH, TMP_BODY)] }, ...Array(6).fill({ toolCalls: [TEST] }), { content: 'Done.' }];
  const { eng, root, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  assert.ok(done.problems.includes(STUCK), 'stopped as a loop');
  assert.strictEqual(fs.existsSync(path.join(root, TMP_PATH)), false, 'scratch test removed');
  const cleanup = events.find((e) => e.type === 'cleanup');
  assert.ok(cleanup && cleanup.removed.includes(TMP_PATH), 'cleanup event names the file');
});
