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

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);

/** A project folder with src/sum.js; the workspace stub uses a real sandbox over it. */
function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const ws = {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => false,
    tools: () => [],
    lint: () => [],
    sandbox: () => sandbox,
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name) => (name === 'ws_tree' ? { ok: true, result: 'src/\n  sum.js' } : { ok: true, result: 'text' }),
  };
  return { root, ws };
}

/** Engine over the stub. specReply(req) gives the spec model's answer (or throws); the agent always answers 'Done.'. */
function setup({ flag = true, specReply = () => ({ content: SPEC_OK }), canEdit = true, trace = false } = {}) {
  const { root, ws } = makeProject();
  ws.canEdit = () => canEdit;
  const specCalls = [];
  const agentCalls = [];
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: flag, agentAcceptMax: 10, traceTurns: trace }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'spec-eng-')),
    chat: async (req) => {
      if (isSpecCall(req)) {
        specCalls.push(req);
        return specReply(req);
      }
      agentCalls.push(req);
      return { content: 'Done.' };
    },
  });
  return { eng, root, specCalls, agentCalls, events, emit: (e) => events.push(e) };
}

test('spec on: a spec event with the requirements, and the list goes into the next agent message', async () => {
  const { eng, specCalls, agentCalls, events, emit, root } = setup();
  await eng.run(TASK, emit);
  assert.strictEqual(specCalls.length, 1);
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(spec, 'spec event');
  assert.strictEqual(spec.error, undefined);
  assert.ok(Array.isArray(spec.requirements) && spec.requirements.length === 1);
  assert.strictEqual(spec.requirements[0].kind, 'behaviour');
  assert.strictEqual(spec.requirements[0].quote, QUOTE);
  assert.strictEqual(spec.generated, 1);
  assert.ok(events.some((e) => e.type === 'phase' && e.key === 'spec'));
  const first = agentCalls[0];
  const text = first.messages.map((m) => m.content).join('\n');
  assert.ok(text.includes(`The system checks these requirements of the task before it accepts your report`), 'checks message');
  assert.ok(text.includes(`R1 "${QUOTE}"`), 'R1 line');
  assert.ok(text.includes('.hub-accept/ (read-only)'));
  // the run cleans up its folders
  assert.strictEqual(fs.existsSync(path.join(root, '.hub-orig')), false);
  assert.strictEqual(fs.existsSync(path.join(root, '.hub-accept')), false);
});

test('spec garbage answer: spec event with error, the run goes on and ends with a report', async () => {
  const { eng, agentCalls, events, emit } = setup({ specReply: () => ({ content: 'not json at all' }) });
  await eng.run(TASK, emit);
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(spec && typeof spec.error === 'string' && spec.error.length > 0, 'spec error event');
  assert.ok(agentCalls.length >= 1, 'the agent still ran');
  const text = agentCalls[0].messages.map((m) => m.content).join('\n');
  assert.ok(!text.includes('The system checks these requirements'));
  assert.ok(events.some((e) => e.type === 'done'), 'the run ends with a report');
});

test('spec call throws: spec event with error, the run goes on', async () => {
  const { eng, agentCalls, events, emit } = setup({ specReply: () => { throw new Error('model is down'); } });
  await eng.run(TASK, emit);
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(spec && /model is down/.test(spec.error));
  assert.ok(agentCalls.length >= 1);
});

test('traceTurns on: spec event carries tests and droppedItems, the raw spec answer is a turn with phase spec', async () => {
  const { eng, events, emit } = setup({ trace: true });
  await eng.run(TASK, emit);
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(spec && spec.error === undefined, 'spec event');
  assert.ok(Array.isArray(spec.tests) && spec.tests.length === 1, 'tests');
  assert.strictEqual(spec.tests[0].id, 'R1');
  assert.ok(/uniqueBy/.test(spec.tests[0].code));
  assert.ok(Array.isArray(spec.droppedItems), 'droppedItems');
  for (const d of spec.droppedItems) assert.deepStrictEqual(Object.keys(d).sort(), ['code', 'kind', 'origNote', 'quote', 'why']);
  const turn = events.find((e) => e.type === 'turn' && e.phase === 'spec');
  assert.ok(turn, 'spec turn');
  assert.strictEqual(turn.step, 0);
  assert.strictEqual(turn.content, SPEC_OK);
  assert.deepStrictEqual(turn.toolCalls, []);
  assert.ok(typeof turn.ms === 'number');
});

test('traceTurns on, garbage answer: the raw answer is still a turn with phase spec', async () => {
  const { eng, events, emit } = setup({ trace: true, specReply: () => ({ content: 'not json at all' }) });
  await eng.run(TASK, emit);
  const turn = events.find((e) => e.type === 'turn' && e.phase === 'spec');
  assert.ok(turn && turn.content === 'not json at all', 'spec turn with the raw answer');
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(typeof spec.error === 'string');
});

test('traceTurns off: no tests/droppedItems on the spec event, no spec turn', async () => {
  const { eng, events, emit } = setup({ trace: false });
  await eng.run(TASK, emit);
  const spec = events.find((e) => e.type === 'spec');
  assert.ok(spec && spec.error === undefined);
  assert.strictEqual(spec.tests, undefined);
  assert.strictEqual(spec.droppedItems, undefined);
  assert.ok(!events.some((e) => e.type === 'turn' && e.phase === 'spec'));
});

test('flag off: no spec call at all', async () => {
  const { eng, specCalls, events, emit } = setup({ flag: false });
  await eng.run(TASK, emit);
  assert.strictEqual(specCalls.length, 0);
  assert.ok(!events.some((e) => e.type === 'spec'));
});

test('no change asked (no keywords) and read-only run: no spec call', async () => {
  const noChange = { ...TASK, goal: 'Explain what uniqueBy does in src/sum.js.' };
  const a = setup({ canEdit: false });
  await a.eng.run(noChange, a.emit);
  assert.strictEqual(a.specCalls.length, 0);

  const b = setup();
  await b.eng.run(TASK, b.emit, undefined, { readOnly: true });
  assert.strictEqual(b.specCalls.length, 0);
});

// B6: the orig copy and the spec phase follow workspace.canEdit(), not the change-words regex
const NO_KEYWORDS = { ...TASK, goal: 'Make it linear. Keep the behaviour and the API', source: 'Make it linear. Keep the behaviour and the API' };

test('canEdit true, no change-words in the task: orig and spec events are emitted', async () => {
  const a = setup({ canEdit: true });
  await a.eng.run(NO_KEYWORDS, a.emit);
  assert.ok(a.events.find((e) => e.type === 'orig'), 'orig event');
  assert.ok(a.events.find((e) => e.type === 'spec'), 'spec event');
  assert.strictEqual(a.specCalls.length, 1);
});

test('canEdit false, no change-words in the task: no orig and no spec events', async () => {
  const a = setup({ canEdit: false });
  await a.eng.run(NO_KEYWORDS, a.emit);
  assert.strictEqual(a.events.find((e) => e.type === 'orig'), undefined, 'no orig event');
  assert.strictEqual(a.events.find((e) => e.type === 'spec'), undefined, 'no spec event');
  assert.strictEqual(a.specCalls.length, 0);
});
