const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');
const { createGate, RETURN_FOOTER } = require('../src/main/gate');

// the stub of agent-check-loop.test.js; here the arbiter is counted and can be made to fail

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
const WRITE = (content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: 'src/sum.js', content } } });
const CHECK = { type: 'function', function: { name: 'ws_check', arguments: {} } };

const isSpecCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const isArbiterCall = (req) => Boolean(req.format && req.format.properties && req.format.properties.verdict);
const nudgeKinds = (events) => events.filter((e) => e.type === 'nudge').map((e) => e.kind);
const checkResults = (events) => events.filter((e) => e.type === 'action-result' && e.name === 'ws_check').map((e) => String(e.result));

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strikes-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  return root;
}

/**
 * replies: the agent's answers in order (the last one repeats).
 * arbiter: { verdict, reason } answer, or { throws: true } for a failing arbiter. The arbiter calls are counted in arbiterCalls.
 */
function setup({ replies, arbiter = { verdict: 'code_wrong', reason: 'the statement requires it' }, maxSteps } = {}) {
  const root = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strikes-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: true, agentAcceptMax: 10, agentGate: true, traceTurns: false };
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
    hideFiles: () => async () => [],
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name, args = {}) => {
      if (name === 'ws_test') return { ok: true, result: '# pass 1\n# fail 0' };
      if (name === 'ws_tree') return { ok: true, result: 'src/\n  sum.js' };
      if (name === 'ws_write') {
        fs.writeFileSync(path.join(root, args.path), String(args.content));
        return { ok: true, result: 'written', edit: { path: args.path, created: false, id: `cp-${Math.random().toString(36).slice(2)}`, preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
  const agentCalls = [];
  const arbiterCalls = [];
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'strikes-eng-')),
    chat: async (req) => {
      if (isSpecCall(req)) return { content: SPEC_OK };
      if (isArbiterCall(req)) {
        arbiterCalls.push(req);
        if (arbiter.throws) throw new Error('arbiter down');
        return { content: JSON.stringify({ verdict: arbiter.verdict, reason: arbiter.reason }) };
      }
      agentCalls.push(req);
      const r = replies[Math.min(agentCalls.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, agentCalls, arbiterCalls, events, emit: (e) => events.push(e) };
}

test('G4: three reports with the same red test: the arbiter is called once (on the second strike only)', async () => {
  const replies = [{ toolCalls: [WRITE(BAD)] }, { content: 'Done.' }];
  const { eng, arbiterCalls, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  assert.strictEqual(arbiterCalls.length, 1, 'arbiter called once');
  const disputes = events.filter((e) => e.type === 'dispute');
  assert.strictEqual(disputes.length, 1);
  assert.strictEqual(disputes[0].by, 'auto');
  assert.strictEqual(disputes[0].verdict, 'code_wrong');
  assert.strictEqual(events.filter((e) => e.type === 'nudge' && e.kind === 'gate').length >= 3, true, 'the report was refused several rounds');
});

test('strikes on two red ws_check with an edit between: the arbiter is called once (auto), test_wrong removes the test, the next check is green', async () => {
  const replies = [{ toolCalls: [WRITE(BAD), CHECK] }, { toolCalls: [WRITE(`${BAD}// 1\n`), CHECK] }, { toolCalls: [CHECK] }, { content: 'Done.' }];
  const { eng, arbiterCalls, events, emit } = setup({ replies, arbiter: { verdict: 'test_wrong', reason: 'the statement does not say the key order' } });
  await eng.run(TASK, emit);
  assert.strictEqual(arbiterCalls.length, 1, 'arbiter called once');
  const dispute = events.find((e) => e.type === 'dispute');
  assert.ok(dispute, 'dispute event');
  assert.strictEqual(dispute.by, 'auto');
  assert.strictEqual(dispute.verdict, 'test_wrong');
  assert.ok(!dispute.error, 'no error flag on a real verdict');
  const results = checkResults(events);
  assert.strictEqual(results.length, 3);
  assert.ok(results[0].includes('does not all pass') || results[0].startsWith('project tests:'), 'first check answered');
  assert.ok(results[1].startsWith('project tests: ok | requirements: 1 of 1 |') || results[1].includes('All checks pass.'), 'second check: the test is gone, all green');
  assert.ok(results[1].includes('All checks pass.'), 'second check says all pass');
  assert.ok(!results[1].includes(RETURN_FOOTER), 'no dispute footer when nothing is red');
});

test('ws_check answer: the first line is the score line; red requirements add the ws_dispute footer', async () => {
  const replies = [{ toolCalls: [WRITE(BAD), CHECK] }, { content: 'Done.' }];
  const { eng, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const results = checkResults(events);
  assert.ok(results.length >= 1);
  assert.ok(results[0].split('\n')[0].startsWith('project tests: ok | requirements: 0 of 1 | limits: 0 of 0'), results[0].split('\n')[0]);
  assert.ok(results[0].includes('ws_dispute'), 'footer names ws_dispute');
  assert.ok(results[0].includes('requirement R1'), 'the failing requirement is named');
});

test('a red loop: the same checks fail six times, the sixth answer says so, the seventh evaluation ends the run as the report', async () => {
  const replies = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({ toolCalls: [WRITE(`${BAD}// ${k}\n`), CHECK] }));
  const { eng, events, emit } = setup({ replies });
  await eng.run(TASK, emit);
  const results = checkResults(events);
  assert.strictEqual(results.length, 7, 'seven evaluations');
  assert.ok(results[5].includes('These checks failed 6 times in a row. Report now and name what is left.'), 'sixth answer has the phrase');
  assert.ok(!results[4].includes('failed 6 times'), 'fifth answer has no phrase');
  assert.ok(results[6].includes('failed 7 times in a row'), 'seventh answer');
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'done');
  assert.strictEqual(done.verified, false);
  assert.ok(Array.isArray(done.problems) && done.problems.length > 0, 'problems not empty');
  assert.ok(nudgeKinds(events).includes('check-loop'), 'nudge check-loop');
});

test('dispute: the arbiter throws: the dispute event carries error:true', async () => {
  const replies = [{ toolCalls: [WRITE(BAD), CHECK] }, { toolCalls: [WRITE(`${BAD}// 1\n`), CHECK] }, { content: 'Done.' }];
  const { eng, events, emit } = setup({ replies, arbiter: { throws: true } });
  await eng.run(TASK, emit);
  const dispute = events.find((e) => e.type === 'dispute');
  assert.ok(dispute, 'dispute event');
  assert.strictEqual(dispute.error, true);
  assert.strictEqual(dispute.verdict, 'code_wrong');
  assert.strictEqual(dispute.reason, 'arbiter failed');
});

test('unit: scoreLine gives the three counts in the fixed form', () => {
  const gate = createGate({ s: {}, task: {}, accept: null, emit: () => {} });
  const ev = { visible: { ran: true, ok: true }, accept: { total: 10, pass: 9, failed: [] }, limits: [{ id: 'R2', ok: true }] };
  assert.strictEqual(gate.scoreLine(ev), 'project tests: ok | requirements: 9 of 10 | limits: 1 of 1');
  const red = { visible: { ran: true, ok: false }, accept: { total: 2, pass: 1, failed: [{ id: 'R1' }] }, limits: [{ id: 'R2', ok: false }, { id: 'R3', ok: true }] };
  assert.strictEqual(gate.scoreLine(red), 'project tests: FAILED | requirements: 1 of 2 | limits: 1 of 2');
  const notRun = { visible: { ran: false, ok: true }, accept: { total: 0, pass: 0, failed: [] }, limits: [] };
  assert.strictEqual(gate.scoreLine(notRun), 'project tests: not run | requirements: 0 of 0 | limits: 0 of 0');
  assert.strictEqual(gate.footer, RETURN_FOOTER);
});
