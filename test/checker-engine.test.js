'use strict';
// the checking models (critic, second review, strict review, check of the changes) run through Strata,
// the check of the changes replaces the second and strict reviews, the evidence and the no-progress retest are settings.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { isLlamaModel } = require('../src/main/llamacpp');
const audit = require('../src/main/audit');

const LIST_JS = 'module.exports = {\n  firstOf: (items) => items[0],\n};\n';
const RULES_MD = '# Lists\nfirstOf returns the first item of the list.\nlastOf returns the last item of the list.\n';
const GOAL = 'Add lastOf to src/list.js as the rules in docs/rules.md say.';
const GOOD = 'module.exports = {\n  firstOf: (items) => items[0],\n  lastOf: (items) => items[items.length - 1],\n};\n';
const WRITE = (p, content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: p, content } } });
const TEST = { type: 'function', function: { name: 'ws_test', arguments: {} } };
const READ = { type: 'function', function: { name: 'ws_read', arguments: { path: 'src/list.js' } } };
const REPORT = { content: 'REPORT-TEXT' };
const FIRST_HOLDS = { rule: 'firstOf returns the first item of the list.', doc_file: 'docs/rules.md', doc_line: 2, quote: 'firstOf returns the first item of the list.', code_file: 'src/list.js', code_line: 2, status: 'holds', note: 'it is there' };
const LAST_VIOLATED = { rule: 'lastOf returns the last item of the list.', doc_file: 'docs/rules.md', doc_line: 3, quote: 'lastOf returns the last item of the list.', code_file: '', code_line: 0, status: 'violated', note: 'no lastOf yet' };
const AUDIT_REPLY = JSON.stringify({ items: [FIRST_HOLDS, LAST_VIOLATED] });
const GOOD_CRITIC = JSON.stringify({ reason: 'fine', missing: [], fulfilled: 'yes', score: 9 });

const sysOf = (req) => String((req.messages && req.messages[0] && req.messages[0].content) || '');
const isAuditReq = (req) => sysOf(req).startsWith(audit.AUDIT_SYSTEM);
const isReviewReq = (req) => sysOf(req).startsWith(audit.REVIEW_SYSTEM);
const propsOf = (req) => (req.format && req.format.properties) || {};
const isCritic = (req) => Boolean(propsOf(req).fulfilled);
const isSecond = (req) => Boolean(propsOf(req).unmet);
const isStrict = (req) => Boolean(propsOf(req).issues);
const doneOf = (events) => events.find((e) => e.type === 'done');
const nudgesOf = (events, kind) => events.filter((e) => e.type === 'nudge' && e.kind === kind);

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checker-proj-'));
  const files = { 'docs/rules.md': RULES_MD, 'src/list.js': LIST_JS, 'test/list.test.js': "require('node:assert');\n" };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

// the workspace of a project in a temp folder; ws_test answers testResult
function makeWorkspace(root, testResult) {
  return {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => true,
    tools: () => [],
    lint: () => [],
    hideFiles: () => async () => [],
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    discard: (rel) => { fs.rmSync(path.join(root, rel), { force: true }); return { ok: true }; },
    run: async (name, args = {}) => {
      if (name === 'ws_test') return testResult ?? { ok: true, result: '# pass 1\n# fail 0' };
      if (name === 'ws_read') return { ok: true, result: 'text' };
      if (name === 'ws_write') {
        const abs = path.join(root, args.path);
        const created = !fs.existsSync(abs);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, String(args.content));
        return { ok: true, result: 'written', edit: { path: args.path, created, id: `cp-${Math.random().toString(36).slice(2)}`, preview: '' } };
      }
      return { ok: true, result: 'text' };
    },
  };
}

/**
 * A run of the agent with the checking models answered by the test: critic (criticReply / criticThrow), second review
 * (secondReply), strict review (strictReply), the check of the changes (reviewReply, or all holds; auditThrow for the audit call).
 */
async function run(opts = {}) {
  const root = makeProject();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checker-data-'));
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: Boolean(opts.criticEnabled), autoRefine: false, agentModel: 'llama:main-model', agentAcceptance: false, agentGate: false, traceTurns: false, llamaContextTokens: 32768, canTest: true, agentSecondReview: false, ...(opts.settings || {}) };
  const calls = { agent: [], audit: [], review: [], critic: [], second: [], strict: [] };
  const agentSeen = [];
  const events = [];
  const replies = opts.replies || [REPORT];
  const eng = createEngine({
    workspace: makeWorkspace(root, opts.testResult),
    getSettings: () => cfg,
    dataDir,
    chat: async (req) => {
      if (isAuditReq(req)) {
        calls.audit.push(req);
        if (opts.auditThrow) throw new Error(opts.auditThrow);
        return { content: opts.auditReply ?? AUDIT_REPLY };
      }
      if (isReviewReq(req)) {
        calls.review.push(req);
        if (opts.reviewReplies) { const rr = opts.reviewReplies; return { content: rr[Math.min(calls.review.length - 1, rr.length - 1)] }; }
        if (opts.reviewReply) return { content: opts.reviewReply };
        const k = (String(req.messages[1].content).match(/^\d+\. /gm) || []).length;
        return { content: JSON.stringify({ items: Array.from({ length: k }, (_, i) => ({ n: i + 1, status: 'holds', note: 'checked' })) }) };
      }
      if (isCritic(req)) {
        calls.critic.push(req);
        if (opts.criticThrow) throw new Error(opts.criticThrow);
        return { content: opts.criticReply ?? GOOD_CRITIC };
      }
      if (isSecond(req)) {
        calls.second.push(req);
        return { content: opts.secondReply ?? '{"unmet":[]}' };
      }
      if (isStrict(req)) {
        calls.strict.push(req);
        return { content: opts.strictReply ?? '{"ok":true,"issues":[]}' };
      }
      calls.agent.push(req);
      agentSeen.push(req.messages);
      if (opts.agentFn) return opts.agentFn(calls.agent.length, req);
      const r = replies[Math.min(calls.agent.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  const task = { title: 'Add lastOf', role: 'agent', goal: opts.goal || GOAL, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  await eng.run(task, (e) => events.push(e));
  // the critic runs after the done event, not awaited by the run: wait for its verdict or its failure (at most 1 s)
  for (let i = 0; i < 40 && opts.criticEnabled && !events.some((e) => e.type === 'critic' || e.type === 'check-unavailable'); i += 1) await new Promise((r) => setTimeout(r, 25));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  return { events, calls, agentSeen };
}

const EDIT_TEST_REPORT = [
  { toolCalls: [WRITE('src/list.js', GOOD)] },
  { toolCalls: [TEST] },
  REPORT,
  REPORT,
  REPORT,
];
const CHECK_UNAVAILABLE = (events) => events.filter((e) => e.type === 'check-unavailable');

// ---- A: the critic and the checks through Strata ----

test('the critic is asked with checker:true and the default reviewer model, with the llama or the plain token budget', async () => {
  const { events, calls } = await run({ criticEnabled: true });
  assert.strictEqual(calls.critic.length, 1);
  const req = calls.critic[0];
  assert.strictEqual(req.checker, true);
  assert.strictEqual(req.model, defaults().reviewerModel);
  assert.strictEqual(req.options.num_predict, isLlamaModel(req.model) ? 1500 : 500);
  assert.strictEqual(events.filter((e) => e.type === 'critic').length, 1);
});

test('a critic answer inside a ``` block is read: the critic event is sent', async () => {
  const { events } = await run({ criticEnabled: true, criticReply: '```json\n' + GOOD_CRITIC + '\n```' });
  const c = events.find((e) => e.type === 'critic');
  assert.ok(c, 'critic event');
  assert.strictEqual(c.fulfilled, 'yes');
  assert.strictEqual(CHECK_UNAVAILABLE(events).length, 0);
});

test('a critic answer that is not readable: check-unavailable with reason unreadable', async () => {
  const { events } = await run({ criticEnabled: true, criticReply: 'мусор без json' });
  const u = CHECK_UNAVAILABLE(events);
  assert.strictEqual(u.length, 1);
  assert.strictEqual(u[0].check, 'critic');
  assert.strictEqual(u[0].reason, 'unreadable');
  assert.strictEqual(events.some((e) => e.type === 'critic'), false);
});

test('a critic call that fails: check-unavailable with reason call and the error text', async () => {
  const { events } = await run({ criticEnabled: true, criticThrow: 'HTTP 500: boom' });
  const u = CHECK_UNAVAILABLE(events);
  assert.strictEqual(u.length, 1);
  assert.strictEqual(u[0].reason, 'call');
  assert.match(u[0].error, /boom/);
  assert.strictEqual(doneOf(events).type, 'done');
});

test('with a successful check of the changes the second and strict reviews are not called and the critic is not called', async () => {
  const { events, calls } = await run({ settings: { agentAudit: true, agentSecondReview: true, agentStrictReview: true, criticEnabled: true }, replies: EDIT_TEST_REPORT });
  assert.ok(calls.audit.length >= 1, 'the audit ran');
  assert.strictEqual(calls.second.length, 0, 'no second review');
  assert.strictEqual(calls.strict.length, 0, 'no strict review');
  assert.strictEqual(calls.critic.length, 0, 'no critic after the check of the changes');
  assert.strictEqual(doneOf(events).audited, true);
});

test('without the audit the second and strict reviews run (the same run)', async () => {
  const { calls } = await run({ settings: { agentAudit: false, agentSecondReview: true, agentStrictReview: true }, replies: EDIT_TEST_REPORT });
  assert.ok(calls.second.length + calls.strict.length >= 1, 'a reviewer ran');
});

test('a failed check of the changes: the second and strict reviews run and the critic is asked', async () => {
  const { events, calls } = await run({ settings: { agentAudit: true, agentSecondReview: true, agentStrictReview: true, criticEnabled: true }, replies: EDIT_TEST_REPORT, auditThrow: 'boom' });
  assert.ok(calls.critic.length >= 1, 'the critic is asked');
  assert.notStrictEqual(doneOf(events).audited, true);
});

// ---- B: the evidence of a finding (setting agentAuditNeedsEvidence) ----

const NO_EVIDENCE_REVIEW = JSON.stringify({ items: [{ n: 1, status: 'holds', note: 'ok' }, { n: 2, status: 'violated', note: 'no lastOf yet' }] });
const WITH_EVIDENCE_REVIEW = JSON.stringify({ items: [{ n: 1, status: 'holds', note: 'ok' }, { n: 2, status: 'violated', note: 'no lastOf yet', file: 'src/list.js', line: 2 }] });

test('agentAuditNeedsEvidence on: a finding without evidence does not send the agent back and uses no round', async () => {
  const { events, calls } = await run({ settings: { agentAudit: true, agentAuditNeedsEvidence: true }, replies: EDIT_TEST_REPORT, reviewReply: NO_EVIDENCE_REVIEW });
  assert.strictEqual(nudgesOf(events, 'audit').length, 0);
  assert.strictEqual(calls.review.length, 1);
  assert.ok(String(calls.review[0].messages[0].content).includes(audit.EVIDENCE_ASK));
  assert.strictEqual(events.find((e) => e.type === 'audit-review').ungrounded.length, 1);
});

test('agentAuditNeedsEvidence on: a finding with file and line sends the agent back', async () => {
  const { events } = await run({ settings: { agentAudit: true, agentAuditNeedsEvidence: true }, replies: EDIT_TEST_REPORT, reviewReply: WITH_EVIDENCE_REVIEW });
  assert.ok(nudgesOf(events, 'audit').length >= 1);
});

test('agentAuditNeedsEvidence off: a finding without evidence sends the agent back, the prompt is the old one', async () => {
  const { events, calls } = await run({ settings: { agentAudit: true, agentAuditNeedsEvidence: false }, replies: EDIT_TEST_REPORT, reviewReply: NO_EVIDENCE_REVIEW });
  assert.ok(nudgesOf(events, 'audit').length >= 1);
  const llama = isLlamaModel(calls.review[0].model || 'llama:main-model');
  assert.strictEqual(sysOf(calls.review[0]), audit.REVIEW_SYSTEM + (llama ? '\n' + audit.REVIEW_SHAPE : ''));
  assert.strictEqual(sysOf(calls.review[0]).includes(audit.EVIDENCE_ASK), false);
});

// ---- D: the same finding is not sent twice (setting agentAuditNeedsEvidence) ----

const SAME_FINDING = JSON.stringify({ items: [{ n: 1, status: 'holds', note: 'ok' }, { n: 2, status: 'violated', note: 'No lastOf yet.', file: 'src/list.js', line: 2 }] });
const OTHER_FINDING = JSON.stringify({ items: [{ n: 1, status: 'holds', note: 'ok' }, { n: 2, status: 'violated', note: 'lastOf is still missing', file: 'src/list.js', line: 2 }] });
// the agent reports (the check: sent back; with the audit on there is no self-review), edits and tests again (the check runs again), reports
const TWO_REPORTS = [
  { toolCalls: [WRITE('src/list.js', GOOD)] },
  { toolCalls: [TEST] },
  REPORT,
  { toolCalls: [WRITE('src/list.js', GOOD)] },
  { toolCalls: [TEST] },
  REPORT,
  REPORT,
  REPORT,
  REPORT,
];
const ROUNDS = { agentAudit: true, agentAuditNeedsEvidence: true, agentAuditRounds: 2 };

test('agentAuditNeedsEvidence on: the same finding with file and line is sent back once; the second check lists it as repeated', async () => {
  const { events } = await run({ settings: ROUNDS, replies: TWO_REPORTS, reviewReplies: [SAME_FINDING, SAME_FINDING] });
  const reviews = events.filter((e) => e.type === 'audit-review');
  assert.strictEqual(reviews.length, 2);
  assert.strictEqual(nudgesOf(events, 'audit').length, 1);
  assert.strictEqual(reviews[0].round, 1);
  assert.strictEqual(reviews[0].repeated, undefined);
  assert.deepStrictEqual(reviews[1].repeated, ['A2']);
  assert.deepStrictEqual(reviews[1].violated.map((v) => v.id), ['A2'], 'violated stays the full list');
});

test('agentAuditNeedsEvidence on: another text of the same item is a new finding and is sent back', async () => {
  const { events } = await run({ settings: ROUNDS, replies: TWO_REPORTS, reviewReplies: [SAME_FINDING, OTHER_FINDING] });
  assert.strictEqual(nudgesOf(events, 'audit').length, 2);
  const reviews = events.filter((e) => e.type === 'audit-review');
  assert.strictEqual(reviews[1].repeated, undefined);
});

test('agentAuditNeedsEvidence off: the same finding is sent back both times, no repeated field', async () => {
  const { events } = await run({ settings: { ...ROUNDS, agentAuditNeedsEvidence: false }, replies: TWO_REPORTS, reviewReplies: [SAME_FINDING, SAME_FINDING] });
  assert.strictEqual(nudgesOf(events, 'audit').length, 2);
  for (const e of events.filter((x) => x.type === 'audit-review')) assert.strictEqual(e.repeated, undefined);
});
