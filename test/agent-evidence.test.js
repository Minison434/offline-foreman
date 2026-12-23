const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

// the stub of agent-gate-strikes.test.js; here the spec, the rules and the test retry calls are told apart by req.format

const Q = [
  'firstOf returns the first item of the list.',
  'lastOf returns the last item of the list.',
  'sumOf returns the sum of the numbers.',
  'countOf returns how many items the list has.',
  'maxOf returns the largest number of the list.',
];
const GOAL = `Add five helpers to src/list.js. ${Q.join(' ')}`;
const GOAL_LIKE = `${GOAL} Write them the same way as the other functions.`;
const TASK = (goal) => ({ title: 'Add five list helpers', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });
const T1 = "const assert = require('node:assert');\nconst { firstOf } = require('./src/list.js');\nassert.strictEqual(firstOf([3, 4]), 3);\n";
const T2 = "const assert = require('node:assert');\nconst { lastOf } = require('./src/list.js');\nassert.strictEqual(lastOf([1, 2, 3]), 3);\n";
const SPEC = JSON.stringify({
  requirements: [
    { quote: Q[0], kind: 'behaviour', test: T1, limit: null },
    { quote: Q[1], kind: 'behaviour', test: '', limit: null },
    { quote: Q[2], kind: 'behaviour', test: '', limit: null },
    { quote: Q[3], kind: 'behaviour', test: '', limit: null },
    { quote: Q[4], kind: 'behaviour', test: '', limit: null },
  ],
});
const NO_TESTS = JSON.stringify({ tests: [] });
const INITIAL = '// helpers of the lists: every helper is a plain function, named in camelCase\nmodule.exports = {};\n';
// line 3 lastOf, 4 sumOf, 5 countOf, 6 maxOf
const GOOD = 'module.exports = {\n  firstOf: (items) => items[0],\n  lastOf: (items) => items[items.length - 1],\n  sumOf: (items) => items.reduce((a, b) => a + b, 0),\n  countOf: (items) => items.length,\n  maxOf: (items) => Math.max(...items),\n};\n';
const WRITE = (content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: 'src/list.js', content } } });
const EV = (id, line, file = 'src/list.js') => ({ type: 'function', function: { name: 'ws_evidence', arguments: { id, file, line } } });

const has = (req, key) => Boolean(req.format && req.format.properties && req.format.properties[key]);
const nudgesOf = (events, kind) => events.filter((e) => e.type === 'nudge' && e.kind === kind);
const doneOf = (events) => events.find((e) => e.type === 'done');

function makeProject(docs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'list.js'), INITIAL);
  for (const [rel, text] of Object.entries(docs)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

/**
 * replies: the agent's answers in order (the last one repeats). rules / retry: the answers of the rules call and of the
 * test retry call (their requests are counted in calls.rules and calls.tests). evidence: the setting agentAcceptEvidence
 * (undefined = not set at all).
 */
function setup({ goal = GOAL, replies, rules = { rules: [] }, retry = NO_TESTS, evidence = true, gate = true, docs = {}, spec = SPEC, specError = null } = {}) {
  const root = makeProject(docs);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: true, agentAcceptMax: 10, agentGate: gate, traceTurns: false };
  if (evidence !== 'unset') cfg.agentAcceptEvidence = evidence;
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
      if (name === 'ws_tree') return { ok: true, result: 'src/\n  list.js' };
      if (name === 'ws_find') return { ok: true, result: ['src/list.js', ...Object.keys(docs)].join('\n') + '\n' };
      if (name === 'ws_write') {
        fs.writeFileSync(path.join(root, args.path), String(args.content));
        return { ok: true, result: 'written', edit: { path: args.path, created: false, id: `cp-${Math.random().toString(36).slice(2)}`, preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
  const calls = { spec: [], rules: [], tests: [], agent: [], order: [] };
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-eng-')),
    chat: async (req) => {
      if (has(req, 'requirements')) { calls.spec.push(req); calls.order.push('spec'); if (specError) throw new Error(specError); return { content: spec }; }
      if (has(req, 'rules')) { calls.rules.push(req); calls.order.push('rules'); return { content: JSON.stringify(rules) }; }
      if (has(req, 'tests')) { calls.tests.push(req); calls.order.push('tests'); return { content: typeof retry === 'string' ? retry : JSON.stringify(retry) }; }
      calls.agent.push(req);
      const r = replies[Math.min(calls.agent.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, calls, events, root, emit: (e) => events.push(e), taskOf: (g) => TASK(g) };
}

async function runWith(opts) {
  const env = setup(opts);
  await env.eng.run(env.taskOf(opts.goal || GOAL), env.emit);
  return env;
}

test('A: four requirements without a test, the report is not taken silently: the gate names R2..R5, one retry call, then not verified', async () => {
  const { calls, events } = await runWith({ replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.tests.length, 1, 'one retry call for the tests');
  const gateNudges = nudgesOf(events, 'gate');
  assert.ok(gateNudges.length >= 1, 'the report was refused');
  for (const id of ['R2', 'R3', 'R4', 'R5']) assert.ok(gateNudges[0].text.includes(`${id} "`), `nudge names ${id}`);
  const done = doneOf(events);
  assert.ok(done, 'done');
  assert.strictEqual(done.verified, false);
  assert.ok(done.problems.some((p) => p.includes('not proven')), 'problems say not proven');
  assert.strictEqual(done.unverified.length, 4);
  assert.ok(done.content.includes('Not verified'), 'content has the Not verified block');
});

test('B: the agent gives evidence for R2..R5 with ws_evidence: verified, unverified empty, four evidence records', async () => {
  const { events } = await runWith({ replies: [{ toolCalls: [WRITE(GOOD)] }, { toolCalls: [EV('R2', 3), EV('R3', 4), EV('R4', 5), EV('R5', 6)] }, { content: 'Done.' }] });
  const done = doneOf(events);
  assert.ok(done, 'done');
  assert.strictEqual(done.verified, true);
  assert.deepStrictEqual(done.unverified, []);
  assert.strictEqual(done.evidence.length, 4);
  assert.deepStrictEqual(done.evidence.map((x) => [x.id, x.file, x.line]), [['R2', 'src/list.js', 3], ['R3', 'src/list.js', 4], ['R4', 'src/list.js', 5], ['R5', 'src/list.js', 6]]);
});

test('B2: ws_evidence with a line that does not exist is refused (action-result ok false)', async () => {
  const { events } = await runWith({ replies: [{ toolCalls: [WRITE(GOOD), EV('R2', 999)] }, { content: 'Done.' }] });
  const res = events.filter((e) => e.type === 'action-result' && e.name === 'ws_evidence');
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].ok, false);
  assert.ok(String(res[0].result).includes('does not exist'), String(res[0].result));
  assert.strictEqual(doneOf(events).verified, false);
});

test('C: the retry writes a test for R2: it is checked by the gate like any other requirement', async () => {
  const retry = JSON.stringify({ tests: [{ n: 1, kind: 'behaviour', test: T2 }] });
  const { calls, events } = await runWith({ retry, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.tests.length, 1);
  const spec = events.find((e) => e.type === 'spec' && e.requirements);
  const r2 = spec.requirements.find((r) => r.id === 'R2');
  assert.strictEqual(r2.kind, 'behaviour');
  const retryEv = events.find((e) => e.type === 'spec-retry-tests');
  assert.deepStrictEqual([retryEv.asked, retryEv.written], [4, 1]);
  const done = doneOf(events);
  assert.strictEqual(done.checks.accept.total, 2, 'R1 and R2 are run by the checks');
  const gateNudges = nudgesOf(events, 'gate');
  assert.ok(gateNudges.length >= 1);
  assert.ok(!gateNudges[0].text.includes('R2 "'), 'R2 is no longer named as unproven');
  assert.ok(gateNudges[0].text.includes('R3 "'));
});

test('D: "the same way as the other functions": one rules call, the quote that is in the file becomes a requirement, the invented one is rejected', async () => {
  const rules = { rules: [
    { rule: 'helpers are plain functions named in camelCase', quote: 'every helper is a plain function, named in camelCase', file: 'src/list.js', line: 1 },
    { rule: 'invented', quote: 'every helper is written in Esperanto', file: 'src/list.js', line: 1 },
  ] };
  const { calls, events } = await runWith({ goal: GOAL_LIKE, rules, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.rules.length, 1, 'one rules call');
  const rulesEv = events.find((e) => e.type === 'rules');
  assert.strictEqual(rulesEv.confirmed.length, 1);
  assert.ok(rulesEv.rejected.some((r) => r.why === 'quote' && r.quote.includes('Esperanto')), 'invented quote rejected');
  const spec = events.find((e) => e.type === 'spec' && e.requirements);
  const rule = spec.requirements.find((r) => String(r.quote).includes('project rule'));
  assert.ok(rule, 'the confirmed rule is a requirement');
  assert.ok(rule.quote.includes('src/list.js:1'));
  assert.ok(!spec.requirements.some((r) => String(r.quote).includes('Esperanto')), 'the invented rule is not a requirement');
});

test('D2: a goal without the "the same way" phrase makes no rules call', async () => {
  const { calls } = await runWith({ replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.rules.length, 0);
});

for (const [label, evidence] of [['false', false], ['not set', 'unset']]) {
  test(`E: the setting is ${label}: the old run, one spec call, no evidence tool, no evidence fields, verified true`, async () => {
    const { calls, events } = await runWith({ evidence, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
    assert.strictEqual(calls.spec.length, 1, 'one spec call');
    assert.strictEqual(calls.rules.length, 0);
    assert.strictEqual(calls.tests.length, 0, 'no retry call');
    for (const req of calls.agent) assert.ok(!(req.tools || []).some((t) => t.function && t.function.name === 'ws_evidence'), 'no ws_evidence tool');
    const done = doneOf(events);
    assert.ok(!('unverified' in done) && !('evidence' in done), 'no evidence fields in done');
    assert.strictEqual(done.verified, true);
    assert.ok(calls.agent[0].messages.some((m) => String(m.content).includes('NOT CHECKED BY CODE')), 'message has NOT CHECKED BY CODE');
  });
}

test('F: agentGate off, the setting on: not verified, problems say not proven', async () => {
  const { events } = await runWith({ gate: false, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  const done = doneOf(events);
  assert.strictEqual(done.verified, false);
  assert.ok(done.problems.some((p) => p.includes('not proven')));
  assert.strictEqual(done.unverified.length, 4);
});

test('G: a report without any change: not verified, the four requirements are listed', async () => {
  const { events } = await runWith({ replies: [{ content: 'Done.' }] });
  const done = doneOf(events);
  assert.ok(done, 'done');
  assert.strictEqual(done.verified, false);
  assert.strictEqual(done.unverified.length, 4);
  assert.ok(done.content.includes('Not verified'));
});

// a spec of two checks (R1, R2) and nothing else
const T3 = "const assert = require('node:assert');\nconst { countOf } = require('./src/list.js');\nassert.strictEqual(countOf([1, 2]), 2);\n";
const SPEC_TWO = JSON.stringify({ requirements: [
  { quote: Q[0], kind: 'behaviour', test: T1, limit: null },
  { quote: Q[1], kind: 'behaviour', test: T2, limit: null },
] });
const SPEC_NO_TESTS = JSON.stringify({ requirements: Q.map((quote) => ({ quote, kind: 'behaviour', test: '', limit: null })) });
const DOC = 'docs/lists.md';
const DOC_TEXT = '# Lists\n\nHelpers are small.\nEvery helper is a plain function, named in camelCase.\n';
const RULE_QUOTE = 'Every helper is a plain function, named in camelCase.';

test('H: the task refers to docs/: one rules call with reason docs, the confirmed rule is asked for a test and becomes a check', async () => {
  const rules = { rules: [{ rule: 'helpers are camelCase functions', quote: RULE_QUOTE, file: DOC, line: 4 }] };
  const retry = JSON.stringify({ tests: [{ n: 1, kind: 'behaviour', test: T3 }] });
  const goal = `${GOAL} The rules are in ${DOC}.`;
  const { calls, events } = await runWith({ goal, docs: { [DOC]: DOC_TEXT }, spec: SPEC_TWO, rules, retry, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.rules.length, 1, 'one rules call');
  assert.deepStrictEqual(calls.order.slice(0, 3), ['spec', 'rules', 'tests']);
  const rulesEv = events.find((e) => e.type === 'rules');
  assert.deepStrictEqual(rulesEv.reasons, ['docs']);
  assert.strictEqual(rulesEv.confirmed.length, 1);
  assert.ok(JSON.stringify(calls.tests[0].messages).includes(RULE_QUOTE), 'the retry call has the rule');
  const spec = events.find((e) => e.type === 'spec' && e.requirements);
  assert.ok(spec.requirements.some((r) => String(r.quote).includes('project rule')), 'the rule is a requirement');
  const done = doneOf(events);
  assert.strictEqual(done.checks.accept.total, 3, 'R1, R2 and the rule are run by the checks');
  assert.strictEqual(done.verified, true);
});

test('I: no reference in the task, docs exist, no executable check: one rules call with reason no-checks', async () => {
  const { calls, events } = await runWith({ docs: { [DOC]: DOC_TEXT }, spec: SPEC_NO_TESTS, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.rules.length, 1);
  assert.deepStrictEqual(calls.order.slice(0, 2), ['spec', 'rules']);
  assert.deepStrictEqual(events.find((e) => e.type === 'rules').reasons, ['no-checks']);
});

test('I2: no reference, docs exist, an executable check exists: no rules call', async () => {
  const { calls } = await runWith({ docs: { [DOC]: DOC_TEXT }, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.rules.length, 0);
});

test('I3: no reference, no docs, no executable check: no rules call', async () => {
  const { calls } = await runWith({ spec: SPEC_NO_TESTS, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  assert.strictEqual(calls.rules.length, 0);
});

test('J: facts: the descriptive one goes to the spec event only, the one with "must" is a requirement; the report is not blocked by the fact', async () => {
  const FACT = 'The helpers live in one file.';
  const MUST = 'firstOf must return undefined for an empty list.';
  const spec = JSON.stringify({ requirements: [
    { quote: FACT, kind: 'fact', test: '', limit: null },
    { quote: MUST, kind: 'fact', test: '', limit: null },
    { quote: Q[0], kind: 'behaviour', test: T1, limit: null },
  ] });
  const goal = `${GOAL} ${FACT} ${MUST}`;
  const { events } = await runWith({ goal, spec, replies: [{ toolCalls: [WRITE(GOOD), EV('R1', 3)] }, { content: 'Done.' }] });
  const sp = events.find((e) => e.type === 'spec' && e.requirements);
  assert.deepStrictEqual(sp.facts.map((f) => f.quote), [FACT]);
  assert.ok(!sp.requirements.some((r) => String(r.quote).includes(FACT)), 'the fact is not a requirement');
  assert.ok(sp.requirements.some((r) => String(r.quote).includes(MUST)), 'the must one is a requirement');
  const done = doneOf(events);
  assert.deepStrictEqual(done.unverified, []);
  assert.strictEqual(done.verified, true);
});

test('K: no requirement check at all, even with evidence for every requirement: noChecks, not verified', async () => {
  const replies = [{ toolCalls: [WRITE(GOOD), EV('R1', 2), EV('R2', 3), EV('R3', 4), EV('R4', 5), EV('R5', 6)] }, { content: 'Done.' }];
  const { events } = await runWith({ spec: SPEC_NO_TESTS, replies });
  const gateEv = events.filter((e) => e.type === 'gate').pop();
  assert.strictEqual(gateEv.noChecks, true);
  assert.strictEqual(gateEv.ok, false);
  const done = doneOf(events);
  assert.strictEqual(done.verified, false);
  assert.strictEqual(done.noChecks, true);
  assert.ok(done.problems.some((p) => p.includes('no requirement checks')), 'problems name it');
  assert.ok(done.content.includes('Not verified: no requirement checks'), 'content names it');
});

test('L: the spec call fails: not verified, the reason has the error text', async () => {
  const { events } = await runWith({ specError: 'spec model broke', replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  const done = doneOf(events);
  assert.strictEqual(done.verified, false);
  assert.strictEqual(done.noChecks, true);
  assert.ok(done.noChecksReason.includes('spec model broke'), done.noChecksReason);
  assert.ok(done.problems.some((p) => p.includes('spec model broke')));
});

test('L2: the same spec failure with the setting off: the old behaviour, verified true, no noChecks', async () => {
  const { events } = await runWith({ evidence: false, specError: 'spec model broke', replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  const done = doneOf(events);
  assert.strictEqual(done.verified, true);
  assert.ok(!('noChecks' in done) && !('noChecksReason' in done));
});

test('M: a big documentation file that does not fit the rules context is in truncated (or omitted) of the rules event', async () => {
  const big = Array.from({ length: 3000 }, (_, i) => `Rule ${i}: keep helper number ${i} short and plain.`).join('\n');
  const goal = `${GOAL} The rules are in docs/big.md.`;
  const { events } = await runWith({ goal, docs: { 'docs/big.md': big }, replies: [{ toolCalls: [WRITE(GOOD)] }, { content: 'Done.' }] });
  const rulesEv = events.find((e) => e.type === 'rules');
  assert.ok(rulesEv, 'rules event');
  assert.ok(rulesEv.truncated.includes('docs/big.md') || rulesEv.omitted.includes('docs/big.md'), 'the big file is cut');
});
