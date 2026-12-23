const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const audit = require('../src/main/audit');

// the audit of the project (setting agentAudit) wired into the agent run: the audit call and the check of the changes are
// told apart by the start of the system text: the audit call and the check. A llama: model gets no req.format, its
// shape is at the end of the system text.

const LIST_JS = 'module.exports = {\n  firstOf: (items) => items[0],\n};\n';
const RULES_MD = '# Lists\nfirstOf returns the first item of the list.\nlastOf returns the last item of the list.\n';
const GOAL = 'Add lastOf to src/list.js as the rules in docs/rules.md say.';
const GOOD = 'module.exports = {\n  firstOf: (items) => items[0],\n  lastOf: (items) => items[items.length - 1],\n};\n';
const WRITE = (p, content) => ({ type: 'function', function: { name: 'ws_write', arguments: { path: p, content } } });
const TEST = { type: 'function', function: { name: 'ws_test', arguments: {} } };
const REPORT = { content: 'REPORT-TEXT' };
const FIRST_HOLDS = { rule: 'firstOf returns the first item of the list.', doc_file: 'docs/rules.md', doc_line: 2, quote: 'firstOf returns the first item of the list.', code_file: 'src/list.js', code_line: 2, status: 'holds', note: 'it is there' };
const LAST_VIOLATED = { rule: 'lastOf returns the last item of the list.', doc_file: 'docs/rules.md', doc_line: 3, quote: 'lastOf returns the last item of the list.', code_file: '', code_line: 0, status: 'violated', note: 'no lastOf yet' };
const FAKE = { rule: 'something the file never says', doc_file: 'docs/rules.md', doc_line: 1, quote: 'this sentence is not in the file at all', code_file: '', code_line: 0, status: 'holds', note: '' };
const AUDIT_REPLY = JSON.stringify({ items: [FIRST_HOLDS, LAST_VIOLATED, FAKE] });

const allText = (req) => JSON.stringify(req);
const sysOf = (req) => String((req.messages && req.messages[0] && req.messages[0].content) || '');
const isAuditReq = (req) => sysOf(req).startsWith(audit.AUDIT_SYSTEM);
const isReviewReq = (req) => sysOf(req).startsWith(audit.REVIEW_SYSTEM);
const auditNudges = (events) => events.filter((e) => e.type === 'nudge' && e.kind === 'audit');
const doneOf = (events) => events.find((e) => e.type === 'done');
const auditEvents = (events) => events.filter((e) => e.type === 'audit');

function makeProject(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-proj-'));
  const files = { 'docs/rules.md': RULES_MD, 'src/list.js': LIST_JS, 'test/list.test.js': "require('node:assert'); require('../src/list.js');\n", ...extra };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

/**
 * opts.audit: the setting agentAudit (undefined = not set). replies: the agent's answers in order (the last one repeats).
 * auditReply / auditThrow / reviewReply / reviewThrow: what the audit call and the check answer. violateN: the rule number
 * the check calls violated. extra: more project files.
 */
async function run(opts = {}) {
  const root = makeProject(opts.extra || {});
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-data-'));
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: opts.model ?? 'llama:main-model', agentAcceptance: false, agentGate: false, traceTurns: false, llamaContextTokens: opts.ctx ?? 32768, canTest: true };
  if (opts.audit !== undefined) cfg.agentAudit = opts.audit;
  if (opts.rounds !== undefined) cfg.agentAuditRounds = opts.rounds;
  if (opts.maxSteps !== undefined) cfg.agentMaxSteps = opts.maxSteps;
  const ws = {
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
      if (name === 'ws_test') return { ok: true, result: '# pass 1\n# fail 0' };
      if (name === 'ws_read' && opts.failRead) return { ok: false, result: 'no such file' };
      if (name === 'ws_tree') return { ok: true, result: 'docs/\n  rules.md\nsrc/\n  list.js\n' + (opts.extra && opts.extra['src/big.js'] ? '  big.js\n' : '') + 'test/\n  list.test.js\n' };
      if (name === 'ws_find') return { ok: true, result: Object.keys({ 'docs/rules.md': 1, 'src/list.js': 1, 'test/list.test.js': 1, ...(opts.extra || {}) }).join('\n') + '\n' };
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
  const calls = { agent: [], audit: [], review: [] };
  const events = [];
  const replies = opts.replies || [REPORT];
  const eng = createEngine({
    workspace: ws,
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
        if (opts.reviewThrow) throw new Error(opts.reviewThrow);
        if (opts.reviewReply) return { content: opts.reviewReply };
        const k = (String(req.messages[1].content).match(/^\d+\. /gm) || []).length;
        const violate = opts.violateN !== undefined && (opts.violateCalls === undefined || calls.review.length <= opts.violateCalls);
        const items = Array.from({ length: k }, (_, i) => ({ n: i + 1, status: violate && i + 1 === opts.violateN ? 'violated' : 'holds', note: 'checked' }));
        return { content: JSON.stringify({ items }) };
      }
      calls.agent.push(req);
      if (opts.agentFn) return opts.agentFn(req);
      const r = replies[Math.min(calls.agent.length - 1, replies.length - 1)];
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  const task = { title: 'Add lastOf', role: 'agent', goal: GOAL, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  await eng.run(task, (e) => events.push(e));
  return { calls, events, root };
}

// the stop-path tests: a plan call changes nothing (no progress), the agent answers from a phase machine
const PLAN_CALL = { type: 'function', function: { name: 'ws_plan', arguments: { items: ['check lastOf'] } } };
const READ_MISSING = { type: 'function', function: { name: 'ws_read', arguments: { path: 'src/missing.js' } } };
const BAD_WIP = LIST_JS + '// work in progress\n';
const RETURNED = (req) => req.messages.filter((m) => String(m.content).startsWith('An independent check')).length;
// every assistant message with tool_calls is followed by one role 'tool' message per call (no gap before a user message)
function toolPairsOk(messages) {
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    for (let k = 1; k <= m.tool_calls.length; k += 1) {
      if ((messages[i + k] || {}).role !== 'tool') return false;
    }
  }
  return true;
}

const GOOD_RUN = [{ toolCalls: [WRITE('src/list.js', GOOD)] }, { toolCalls: [TEST] }, REPORT];

test('1: audit not set: no audit call, no project files in the prompt, the report is verified as before', async () => {
  const { calls, events } = await run({ replies: GOOD_RUN });
  assert.strictEqual(calls.audit.length, 0);
  assert.strictEqual(calls.review.length, 0);
  assert.ok(!calls.agent[0].messages.some((m) => String(m.content).startsWith('PROJECT FILES WITH LINE NUMBERS')), 'no project files message');
  assert.strictEqual(auditEvents(events).length, 0);
  const done = doneOf(events);
  assert.ok(done, 'done');
  assert.deepStrictEqual(done.edits, ['src/list.js']);
  assert.strictEqual(done.verified, true);
  assert.ok(!done.content.includes('Not verified by the audit'));
});

test('2: full path: project files with line numbers, one audit call, fake quote rejected, violated point in plan, check gets 2 messages and holds -> verified', async () => {
  const { calls, events } = await run({ audit: true, replies: GOOD_RUN });
  assert.strictEqual(calls.audit.length, 1, 'one audit call');
  assert.ok(calls.agent[0].messages.some((m) => String(m.content).startsWith('PROJECT FILES WITH LINE NUMBERS') && String(m.content).includes('1| ')), 'numbered lines in the first request');
  const ev = auditEvents(events).find((e) => e.items);
  assert.ok(ev, 'audit event with items');
  assert.strictEqual(ev.items.length, 2);
  assert.strictEqual(ev.rejected.length, 1, 'fake quote rejected');
  assert.ok(calls.agent.some((r) => r.messages.some((m) => String(m.content).includes('The project was checked against its documents and the task.') && String(m.content).includes('A2. [violated]'))), 'violated point in the plan message');
  assert.ok(calls.agent.some((r) => r.messages.some((m) => String(m.content).includes('Audit points') && String(m.content).includes('A2.'))), 'violated point in the plan block');
  assert.ok(calls.review.length >= 1, 'check ran');
  for (const r of calls.review) {
    assert.strictEqual(r.messages.length, 2, 'check gets exactly two messages');
    assert.ok(!allText(r.messages).includes('REPORT-TEXT'), 'no agent answer text in the check');
  }
  const done = doneOf(events);
  assert.strictEqual(done.verified, true);
  assert.deepStrictEqual(done.problems, []);
});

test('3: check says violated: the agent gets one message per round, then the report says not done (audit A2)', async () => {
  for (const rounds of [1, 2]) {
    // the agent writes, tests and reports; after each sent-back message it writes again (the replies are told apart by the messages)
    let handled = 0;
    let last = null;
    const agentFn = (req) => {
      const returns = req.messages.filter((m) => String(m.content).startsWith('An independent check')).length;
      if (returns > handled || last === null) { handled = returns; last = 'W'; return { toolCalls: [WRITE('src/list.js', GOOD)] }; }
      if (last === 'W') { last = 'T'; return { toolCalls: [TEST] }; }
      last = 'R';
      return REPORT;
    };
    const { events, calls } = await run({ audit: true, rounds, violateN: 2, agentFn });
    assert.strictEqual(auditNudges(events).length, rounds, `rounds ${rounds}`);
    assert.ok(calls.agent.length >= 3);
    const done = doneOf(events);
    assert.strictEqual(done.verified, false);
    assert.ok(done.problems.some((p) => p.startsWith('not done (audit A2)')), 'not done line');
    assert.ok(/Not verified by the audit: not done: /.test(done.content), 'in the report');
  }
});

test('4a: the audit call throws: work goes on, the audit error is in the event and in the report, verified false', async () => {
  const { events } = await run({ audit: true, auditThrow: 'boom', replies: GOOD_RUN });
  const ev = auditEvents(events).find((e) => e.error);
  assert.ok(ev && ev.error === 'boom');
  const done = doneOf(events);
  assert.ok(done, 'the run still reports');
  assert.strictEqual(done.edits.length, 1, 'the change was made');
  assert.ok(done.problems.includes('audit: boom'));
  assert.strictEqual(done.verified, false);
  assert.ok(done.content.includes('Not verified by the audit'));
});

test('4b: the audit answer is garbage: error event, work goes on', async () => {
  const { events } = await run({ audit: true, auditReply: 'not json at all', replies: GOOD_RUN });
  assert.ok(auditEvents(events).some((e) => e.error === 'the audit answer could not be read'));
  const done = doneOf(events);
  assert.ok(done);
  assert.strictEqual(done.verified, false);
});

test('4c: the check throws: error event with phase review, the report carries the reason, verified false', async () => {
  const { events } = await run({ audit: true, reviewThrow: 'rboom', replies: GOOD_RUN });
  assert.ok(auditEvents(events).some((e) => e.phase === 'review' && e.error === 'rboom'));
  const done = doneOf(events);
  assert.ok(done.problems.includes('audit: rboom'));
  assert.strictEqual(done.verified, false);
});

test('4d: the check answers garbage: error event with phase review, verified false', async () => {
  const { events } = await run({ audit: true, reviewReply: 'garbage', replies: GOOD_RUN });
  assert.ok(auditEvents(events).some((e) => e.phase === 'review' && e.error === 'the answer of the check could not be read'));
  assert.strictEqual(doneOf(events).verified, false);
});

test('5: small context window with big files: degraded to documents and named files, no error', async () => {
  const big = Array.from({ length: 400 }, (_, i) => `export const value${i} = ${i} * 2; // filler line number ${i}`).join('\n') + '\n';
  const { events, calls } = await run({ audit: true, ctx: 16000, extra: { 'src/big.js': big }, replies: GOOD_RUN });
  const ev = auditEvents(events).find((e) => e.items);
  assert.ok(ev, 'audit ran');
  assert.strictEqual(ev.full, false);
  assert.ok(!auditEvents(events).some((e) => e.error), 'no error');
  assert.ok(calls.audit.length === 1);
});

test('6: .env with a secret named in the task and a *.pem key never reach any model request', async () => {
  const extra = { '.env': 'API_KEY=TOPSECRETVALUE123\n', 'keys/server.pem': '-----BEGIN PRIVATE KEY-----\nKEYDATA987\n' };
  const root = makeProject(extra);
  const goal = `${GOAL} Check the .env file and keys/server.pem too.`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-data-'));
  const requests = [];
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: false, agentGate: false, llamaContextTokens: 32768, agentAudit: true };
  const ws = {
    enabled: () => true, root: () => root, canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], hideFiles: () => async () => [],
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name) => {
      if (name === 'ws_tree') return { ok: true, result: '.env\nkeys/\n  server.pem\ndocs/\n  rules.md\nsrc/\n  list.js\n' };
      if (name === 'ws_find') return { ok: true, result: '.env\nkeys/server.pem\ndocs/rules.md\nsrc/list.js\n' };
      if (name === 'ws_write') { fs.writeFileSync(path.join(root, 'src/list.js'), GOOD); return { ok: true, result: 'written', edit: { path: 'src/list.js', created: false, id: 'cp-1', preview: '' } }; }
      return { ok: true, result: 'text' };
    },
  };
  let agentN = 0;
  const eng = createEngine({
    workspace: ws, getSettings: () => cfg, dataDir,
    chat: async (req) => {
      requests.push(req);
      if (isAuditReq(req)) return { content: AUDIT_REPLY };
      if (isReviewReq(req)) return { content: JSON.stringify({ items: [{ n: 1, status: 'holds', note: 'ok' }, { n: 2, status: 'holds', note: 'ok' }] }) };
      agentN += 1;
      if (agentN === 1) return { content: '', toolCalls: [WRITE('src/list.js', GOOD)] };
      return { content: 'REPORT-TEXT' };
    },
  });
  const task = { title: 'Add lastOf', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  await eng.run(task, () => {});
  assert.ok(requests.some(isAuditReq), 'audit requests were made');
  for (const r of requests) {
    const text = allText(r);
    assert.ok(!text.includes('TOPSECRETVALUE123'), 'env value not sent');
    assert.ok(!text.includes('KEYDATA987'), 'key not sent');
  }
});

test('7: a report with no change while the audit has a violated point: verified false, not done', async () => {
  const { events } = await run({ audit: true, replies: [REPORT] });
  const done = doneOf(events);
  assert.ok(done, 'done');
  assert.strictEqual(done.verified, false);
  assert.ok(done.problems.some((p) => p.startsWith('not done (audit A2)')));
});

test('8: a permanent test of the agent stays on disk after the report, a *.tmp.test.js is removed', async () => {
  const { root } = await run({
    audit: true,
    replies: [{ toolCalls: [WRITE('src/list.js', GOOD), WRITE('test/keep.test.js', "require('node:assert');\n"), WRITE('test/scratch.tmp.test.js', "require('node:assert');\n")] }, { toolCalls: [TEST] }, REPORT],
  });
  assert.ok(fs.existsSync(path.join(root, 'test/keep.test.js')), 'permanent test kept');
  assert.ok(!fs.existsSync(path.join(root, 'test/scratch.tmp.test.js')), 'tmp test removed');
});

test('9: llama model: the audit and the check send no format, and their system text ends with the shape', async () => {
  const { calls } = await run({ audit: true, replies: GOOD_RUN });
  assert.ok(calls.audit.length === 1 && calls.review.length === 1);
  for (const req of [calls.audit[0], calls.review[0]]) {
    assert.ok(!('format' in req), 'no format key for llama');
  }
  assert.ok(sysOf(calls.audit[0]).endsWith('\n' + audit.AUDIT_SHAPE), 'audit shape at the end of the system text');
  assert.ok(sysOf(calls.review[0]).endsWith('\n' + audit.REVIEW_SHAPE), 'check shape at the end of the system text');
});

test('10: not a llama model: the audit and the check keep format and have no shape in the system text', async () => {
  const { calls, events } = await run({ audit: true, model: 'qwen-test', replies: GOOD_RUN });
  assert.ok(calls.audit.length === 1 && calls.review.length === 1, 'both calls made');
  assert.ok(calls.audit[0].format, 'audit has format');
  assert.ok(calls.review[0].format, 'check has format');
  assert.ok(!sysOf(calls.audit[0]).includes(audit.AUDIT_SHAPE), 'no audit shape');
  assert.ok(!sysOf(calls.review[0]).includes(audit.REVIEW_SHAPE), 'no check shape');
  assert.ok(!auditEvents(events).some((e) => e.error), 'no error');
});

test('11: num_predict on a big window is the answer room (14000) plus the reasoning', async () => {
  const { calls } = await run({ audit: true, replies: GOOD_RUN });
  const reasoning = defaults().agentAuditReasoningBudget ?? 8000;
  assert.strictEqual(calls.audit[0].options.num_predict, 14000 + reasoning);
  assert.strictEqual(calls.review[0].options.num_predict, 14000 + reasoning);
});

test('12: a cut audit answer: the complete items are used, the event says partial and salvaged, the points go into the plan', async () => {
  const cut = `{"items":[${JSON.stringify(LAST_VIOLATED)},${JSON.stringify(FIRST_HOLDS)},{"rule":"half`;
  const { calls, events } = await run({ audit: true, auditReply: cut, replies: GOOD_RUN });
  const ev = auditEvents(events).find((e) => e.items);
  assert.ok(ev, 'audit ran');
  assert.strictEqual(ev.partial, true);
  assert.strictEqual(ev.salvaged, 2);
  assert.ok(ev.items.some((it) => it.status === 'violated'), 'the violated point is kept');
  assert.ok(String(calls.agent[0].messages.map((m) => m.content).join('\n')).includes('lastOf returns the last item of the list'), 'the open point is in the plan message');
});

test('13: an unreadable audit answer: the event carries raw (the first 500 characters)', async () => {
  const garbage = 'x'.repeat(700);
  const { events } = await run({ audit: true, auditReply: garbage, replies: GOOD_RUN });
  const ev = auditEvents(events).find((e) => e.error === 'the audit answer could not be read');
  assert.ok(ev, 'error event');
  assert.strictEqual(ev.raw, garbage.slice(0, 500));
  assert.strictEqual(doneOf(events).verified, false);
});

test('14: the check answers not for every rule: verified false, not confirmed; an unreadable check answer carries raw', async () => {
  const onlyFirst = '{"items":[{"n":1,"status":"holds","note":"ok"}]}';
  const { events } = await run({ audit: true, reviewReply: onlyFirst, replies: GOOD_RUN });
  const done = doneOf(events);
  assert.strictEqual(done.verified, false);
  assert.ok(done.problems.some((p) => p.startsWith('not confirmed (audit A2)')), 'A2 not confirmed');
  const bad = await run({ audit: true, reviewReply: 'garbage check', replies: GOOD_RUN });
  const ev = auditEvents(bad.events).find((e) => e.phase === 'review' && e.error);
  assert.ok(ev && ev.raw === 'garbage check', 'raw in the check event');
});

test('15a: stop without progress and a violated point: the check runs, the agent is sent back once, works on, the next stop is checked again', async () => {
  let phase = 'bad';
  const agentFn = (req) => {
    if (phase === 'bad') { phase = 'plan'; return { toolCalls: [WRITE('src/list.js', BAD_WIP)] }; }
    if (phase === 'plan') {
      if (RETURNED(req) === 0) return { toolCalls: [PLAN_CALL] };
      phase = 'good';
    }
    if (phase === 'good') { phase = 'test'; return { toolCalls: [WRITE('src/list.js', GOOD)] }; }
    if (phase === 'test') { phase = 'report'; return { toolCalls: [TEST] }; }
    return REPORT;
  };
  const { calls, events } = await run({ audit: true, violateN: 2, violateCalls: 1, agentFn });
  assert.strictEqual(calls.review.length, 2, 'the check ran at the stop and again at the report');
  assert.strictEqual(auditNudges(events).length, 1, 'one message back');
  const idx = calls.agent.findIndex((r) => RETURNED(r) > 0);
  assert.ok(idx >= 0, 'the agent got the message');
  const back = calls.agent[idx];
  assert.ok(toolPairsOk(back.messages), 'every tool call has its answer before the message');
  assert.ok(String(back.messages[back.messages.length - 1].content).includes('A2.'), 'the violated point is in the message');
  assert.ok(calls.agent.length >= idx + 3, 'the run went on after the message (write, test, report)');
  const done = doneOf(events);
  assert.deepStrictEqual([...new Set(done.edits)], ['src/list.js']);
  assert.strictEqual(done.verified, true);
});

test('15b: stop without progress and no violated point: the check runs, nothing is sent back, the stop is as before', async () => {
  let first = true;
  const agentFn = () => {
    if (first) { first = false; return { toolCalls: [WRITE('src/list.js', GOOD)] }; }
    return { toolCalls: [PLAN_CALL] };
  };
  const { calls, events } = await run({ audit: true, agentFn });
  assert.ok(calls.review.length >= 1, 'the check ran');
  assert.strictEqual(auditNudges(events).length, 0, 'no message back');
  assert.ok(doneOf(events).problems.includes('no progress'), 'the stop is the no-progress stop');
});

test('15c: rounds used up: at most one message back, the run ends, the report says not done (audit A2)', async () => {
  let phase = 'bad';
  const agentFn = (req) => {
    if (phase === 'bad') { phase = 'plan'; return { toolCalls: [WRITE('src/list.js', BAD_WIP)] }; }
    if (phase === 'plan') {
      if (RETURNED(req) === 0) return { toolCalls: [PLAN_CALL] };
      phase = 'again';
    }
    if (phase === 'again') { phase = 'plan2'; return { toolCalls: [WRITE('src/list.js', BAD_WIP + '// again\n')] }; }
    return { toolCalls: [PLAN_CALL] };
  };
  const { calls, events } = await run({ audit: true, rounds: 1, violateN: 2, agentFn });
  assert.strictEqual(auditNudges(events).length, 1, 'one message back');
  assert.strictEqual(calls.review.length, 2, 'the second stop is checked, but nothing is sent back');
  const done = doneOf(events);
  assert.strictEqual(done.verified, false);
  assert.ok(done.problems.some((p) => p.startsWith('not done (audit A2)')), 'not done line');
  assert.ok(/Not verified by the audit: not done: /.test(done.content), 'in the report');
});

test('15d: the check throws at the stop: the stop is as before, the problem is audit: <error>', async () => {
  let first = true;
  const agentFn = () => {
    if (first) { first = false; return { toolCalls: [WRITE('src/list.js', GOOD)] }; }
    return { toolCalls: [PLAN_CALL] };
  };
  const { calls, events } = await run({ audit: true, reviewThrow: 'boom', agentFn });
  assert.ok(calls.review.length >= 1, 'the check was called');
  assert.ok(auditEvents(events).some((e) => e.phase === 'review' && e.error === 'boom'), 'error event');
  assert.strictEqual(auditNudges(events).length, 0);
  const done = doneOf(events);
  assert.ok(done.problems.includes('audit: boom'), 'audit: boom in problems');
  assert.strictEqual(done.verified, false);
});

test('15e: step budget used: the check of the changes still runs, its points are not lost', async () => {
  let first = true;
  const agentFn = () => {
    if (first) { first = false; return { toolCalls: [WRITE('src/list.js', GOOD)] }; }
    return { toolCalls: [PLAN_CALL] };
  };
  const { calls, events } = await run({ audit: true, maxSteps: 5, agentFn });
  assert.strictEqual(calls.review.length, 1, 'checked once');
  assert.ok(!auditEvents(events).some((e) => e.skipped), 'not skipped');
  assert.ok(!doneOf(events).problems.some((p) => p.includes('the step budget is used')));
});

test('15f: time budget used: the check is not called, the event says skipped, the problems say why', async () => {
  const realNow = Date.now;
  let shift = 0;
  let n = 0;
  Date.now = () => realNow() + shift;
  try {
    const agentFn = () => {
      n += 1;
      if (n === 1) return { toolCalls: [WRITE('src/list.js', GOOD)] };
      if (n === 2) shift = 5 * 3600000; // the budget is over from the next step on
      return { toolCalls: [PLAN_CALL] };
    };
    const { calls, events } = await run({ audit: true, agentFn });
    assert.strictEqual(calls.review.length, 0, 'no check');
    assert.ok(auditEvents(events).some((e) => e.phase === 'review' && e.skipped === 'the time budget is used'), 'skipped event');
    const done = doneOf(events);
    assert.ok(done.problems.some((p) => p.includes('the time budget is used')), 'problems say why');
  } finally {
    Date.now = realNow;
  }
});

test('15g: stuck in a loop (six identical failing calls) with a violated point: the agent is sent back and works on', async () => {
  let phase = 'bad';
  const agentFn = (req) => {
    if (phase === 'bad') { phase = 'read'; return { toolCalls: [WRITE('src/list.js', BAD_WIP)] }; }
    if (phase === 'read') {
      if (RETURNED(req) === 0) return { toolCalls: [READ_MISSING] };
      phase = 'good';
    }
    if (phase === 'good') { phase = 'test'; return { toolCalls: [WRITE('src/list.js', GOOD)] }; }
    if (phase === 'test') { phase = 'report'; return { toolCalls: [TEST] }; }
    return REPORT;
  };
  const { calls, events } = await run({ audit: true, violateN: 2, violateCalls: 1, failRead: true, agentFn });
  assert.strictEqual(auditNudges(events).length, 1, 'one message back');
  const idx = calls.agent.findIndex((r) => RETURNED(r) > 0);
  assert.ok(idx >= 0 && toolPairsOk(calls.agent[idx].messages), 'the message comes after answered tool calls');
  assert.strictEqual(calls.review.length, 2);
  assert.strictEqual(doneOf(events).verified, true);
});

test('15h: audit off: a stop without progress makes no audit event and no check call', async () => {
  let first = true;
  const agentFn = () => {
    if (first) { first = false; return { toolCalls: [WRITE('src/list.js', GOOD)] }; }
    return { toolCalls: [PLAN_CALL] };
  };
  const { calls, events } = await run({ audit: false, agentFn });
  assert.strictEqual(calls.audit.length, 0);
  assert.strictEqual(calls.review.length, 0);
  assert.strictEqual(auditEvents(events).length, 0);
  assert.ok(doneOf(events).problems.includes('no progress'));
});


test('a rule about the report is judged with the report in hand, and a fixed report is checked again', async () => {
  const rule = 'At the end write the cause of the bug.';
  const auditReply = JSON.stringify({ items: [{ rule, doc_file: 'task', doc_line: 0, quote: GOAL.slice(0, 20), code_file: '', code_line: 0, status: 'missing', note: '' }] });
  let k = 0;
  const agentFn = () => {
    k += 1;
    if (k === 1) return { toolCalls: [WRITE('src/list.js', GOOD)] };
    return { content: k < 3 ? 'done' : 'done, the cause was X' };
  };
  const { calls, events } = await run({ audit: true, auditReply, violateN: 1, violateCalls: 1, agentFn });
  assert.strictEqual(calls.review.length, 2);
  assert.match(calls.review[0].messages[1].content, /THE REPORT OF THE AUTHOR[\s\S]*done/);
  assert.match(calls.review[1].messages[1].content, /the cause was X/);
  assert.ok(!doneOf(events).problems.some((p) => p.includes('audit')));
});

test('a violated rule found when the steps are used up gets a reserve to fix it', async () => {
  let k = 0;
  const agentFn = (req) => {
    k += 1;
    if (RETURNED(req)) return k % 2 ? { toolCalls: [WRITE('src/list.js', `${GOOD}// fixed\n`)] } : REPORT;
    return k === 1 ? { toolCalls: [WRITE('src/list.js', GOOD)] } : { toolCalls: [READ_MISSING] };
  };
  const { calls, events } = await run({ audit: true, maxSteps: 5, violateN: 2, violateCalls: 1, agentFn });
  assert.strictEqual(auditNudges(events).length, 1, 'sent back after the last step');
  assert.strictEqual(calls.review.length, 2);
  assert.ok(!doneOf(events).problems.some((p) => p.includes('audit') || p === 'step budget used'), JSON.stringify(doneOf(events).problems));
});

test('with the audit on there is no self-review and no matrix nudge; without it both stay', async () => {
  const PLAN = { type: 'function', function: { name: 'ws_plan', arguments: { items: ['a', 'b', 'c'], matrix: ['empty list -> undefined'] } } };
  const replies = [{ toolCalls: [PLAN] }, { toolCalls: [WRITE('src/list.js', GOOD)] }, { toolCalls: [TEST] }, REPORT];
  const kinds = async (auditOn) => (await run({ audit: auditOn, replies })).events.filter((e) => e.type === 'nudge').map((e) => e.kind);
  const on = await kinds(true);
  assert.ok(!on.includes('self-review') && !on.includes('matrix'), on.join());
  const off = await kinds(false);
  assert.ok(off.includes('self-review') && off.includes('matrix'), off.join());
});
