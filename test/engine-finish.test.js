// in the agent loop: the repeat guard, the tests at a stop, the facts of the audit check and ws_delete.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { createSnapshot } = require('../src/main/swarmdeps');
const { createGuard } = require('../src/main/swarmguard');
const { guardCheck } = require('../src/main/deletecheck');
const { defaults, SCHEMA } = require('../src/main/settings');
const audit = require('../src/main/audit');

const call = (name, args = {}) => ({ function: { name, arguments: args } });
const WRITE = (p, content) => call('ws_write', { path: p, content });
const TEST = call('ws_test');
const NOTE = (text) => call('ws_note', { text });
const DEL = (p) => call('ws_delete', { path: p });
const REPORT = { content: 'REPORT-TEXT' };
const C = (...toolCalls) => ({ toolCalls });
const ON = { agentRepeatGuard: true, agentStopTests: true, agentDeleteTool: true };
const RULES_MD = '# Lists\nlastOf returns the last item of the list.\n';

const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

/** A real workspace; the test command is a stub: red while some file under src/ or test/ holds the word RED. */
async function run({ replies, agentFn, settings = {}, files = {}, readOnly = false, reviewItem, before, onTest, testDelay }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'finish-proj-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-data-'));
  for (const [rel, text] of Object.entries({ 'docs/rules.md': RULES_MD, 'src/list.js': 'module.exports = {};\n', ...files })) put(root, rel, text);
  const cfg = {
    ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentFallbackModel: '', agentAcceptance: false, agentGate: false,
    agentSelfReview: false, agentStrictReview: false, agentSkillChecklists: false, llamaContextTokens: 32768,
    workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowWorkspaceCommand: true, workspaceTestCommand: 'node --test',
    ...settings,
  };
  const testRuns = [];
  const red = () => ['src', 'test'].some((d) => {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)); } catch { return false; }
    return names.some((n) => !n.endsWith('.hub-off') && fs.readFileSync(path.join(root, d, n), 'utf8').includes('RED'));
  });
  const workspace = createWorkspace({
    getSettings: () => cfg,
    checkpointDir: path.join(data, 'checkpoints'),
    deps: {
      confirmEdit: async () => true,
      runCommand: async () => { const bad = red(); testRuns.push(bad); if (onTest) onTest(root); if (testDelay) await new Promise((r) => setTimeout(r, testDelay)); return { ok: !bad, output: bad ? '# fail 1' : '# pass 1' }; },
    },
  });
  const calls = { agent: [], review: [] };
  const events = [];
  const eng = createEngine({
    workspace,
    getSettings: () => cfg,
    dataDir: data,
    chat: async (req) => {
      const sys = String((req.messages && req.messages[0] && req.messages[0].content) || '');
      if (sys.startsWith(audit.REVIEW_SYSTEM)) {
        calls.review.push(req);
        return { content: JSON.stringify({ items: [reviewItem || { n: 1, status: 'holds', note: 'ok' }] }) };
      }
      if (sys.startsWith(audit.AUDIT_SYSTEM)) {
        return { content: JSON.stringify({ items: [{ rule: 'lastOf returns the last item of the list.', doc_file: 'docs/rules.md', doc_line: 2, quote: 'lastOf returns the last item of the list.', code_file: 'src/list.js', code_line: 1, status: 'violated', note: 'none yet' }] }) };
      }
      calls.agent.push(req);
      const r = agentFn ? agentFn(calls.agent.length, req) : replies[Math.min(calls.agent.length - 1, replies.length - 1)];
      return { content: r.content || '', toolCalls: r.toolCalls || [] };
    },
  });
  const goal = 'Add lastOf to src/list.js.';
  const task = { title: 'Add lastOf', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  if (before) before(root, data);
  await eng.run(task, (e) => events.push(e), undefined, { readOnly });
  return { root, calls, events, testRuns, done: events.find((e) => e.type === 'done') };
}

const results = (events, name) => events.filter((e) => e.type === 'action-result' && e.name === name);
const nudges = (events, kind) => events.filter((e) => e.type === 'nudge' && e.kind === kind);
const stops = (events) => events.filter((e) => e.type === 'stop-tests');
const notRun = (events) => events.filter((e) => e.type === 'action-result' && e.result.startsWith('Not run:'));
const toolNames = (req) => req.tools.map((t) => t.function.name);

test('settings: the new keys are off by default, arm a2 turns them on', () => {
  const d = defaults();
  for (const k of ['agentDeleteTool', 'agentRepeatGuard', 'agentStopTests', 'agentAuditFacts', 'agentAuditNeedsEvidence']) assert.strictEqual(d[k], false, k);
  assert.strictEqual(d.agentStopTestSteps, 15);
  const spec = SCHEMA.find((x) => x.key === 'agentStopTestSteps');
  assert.deepStrictEqual([spec.min, spec.max, spec.group], [3, 40, 'Models']);
});

test('all off: a repeated write runs again, the system runs no tests, no ws_delete tool', async () => {
  const write = C(WRITE('src/a.test.js', '// RED\n'));
  const { events, testRuns, calls, done } = await run({ replies: [write, write, REPORT] });
  assert.strictEqual(results(events, 'ws_write').length, 2);
  assert.strictEqual(notRun(events).length, 0);
  assert.strictEqual(stops(events).length, 0);
  assert.strictEqual(testRuns.length, 0);
  assert.ok(!toolNames(calls.agent[0]).includes('ws_delete'));
  assert.ok(!done.content.includes('Tests are RED'));
});

test('repeat guard: the identical write runs once and the run stops as no progress long before the budget', async () => {
  const { events, done } = await run({ settings: { agentRepeatGuard: true, agentMaxSteps: 100 }, replies: [C(WRITE('src/list.js', 'module.exports = 1;\n'))] });
  assert.strictEqual(results(events, 'ws_write').filter((e) => !e.result.startsWith('Not run:')).length, 1);
  assert.strictEqual(events.filter((e) => e.type === 'edit').length, 1);
  assert.ok(done.problems.includes('no progress'), JSON.stringify(done.problems));
  assert.ok(done.attempts < 40, String(done.attempts));
});

test('repeat guard: a test after an edit still runs, a test without one does not', async () => {
  const { testRuns, events } = await run({
    settings: { agentRepeatGuard: true },
    replies: [C(TEST), C(TEST), C(WRITE('src/list.js', 'module.exports = 2;\n')), C(TEST), REPORT],
  });
  assert.strictEqual(testRuns.length, 2);
  assert.strictEqual(notRun(events).length, 1);
});

test('stop tests: a red own test at a report sends back exactly once, the second report is accepted and says RED', async () => {
  const { events, done } = await run({
    settings: { agentStopTests: true },
    replies: [C(WRITE('src/list.js', 'module.exports = 3;\n'), WRITE('test/own.test.js', '// RED\n'), TEST), REPORT],
  });
  const back = nudges(events, 'stop-tests');
  assert.strictEqual(back.length, 1);
  assert.ok(back[0].text.includes('YOU created (test/own.test.js)'), back[0].text);
  assert.deepStrictEqual(stops(events).map((e) => [e.ok, e.onlyOwn, e.returned]), [[false, true, true], [false, true, false]]);
  const after = events.slice(events.indexOf(back[0]) + 1);
  assert.strictEqual(nudges(after, 'tests-failed').length + nudges(after, 'tests-not-run').length, 0);
  assert.ok(done.content.includes('Tests are RED at the stop (only your own new test(s) test/own.test.js fail)'), done.content);
  assert.strictEqual(done.verified, false);
});

test('stop tests: an old test deleted and written again is not called the agent own test', async () => {
  const { events } = await run({
    settings: ON,
    files: { 'test/old.test.js': '// fine\n' },
    replies: [C(DEL('test/old.test.js')), C(WRITE('test/old.test.js', '// RED\n'), TEST), REPORT],
  });
  assert.strictEqual(stops(events)[0].onlyOwn, false);
});

test('stop tests: red at the step budget returns with reserve steps', async () => {
  const { events, done } = await run({
    settings: { agentStopTests: true, agentMaxSteps: 5, agentStopTestSteps: 4 },
    agentFn: (n) => (n === 1 ? C(WRITE('src/list.js', '// RED\n')) : C(NOTE(`note ${n}`))),
  });
  assert.strictEqual(nudges(events, 'stop-tests').length, 1);
  assert.strictEqual(results(events, 'ws_note').length, 8);
  assert.ok(done.content.startsWith('Stopped after 9 steps'), done.content);
  assert.ok(done.content.includes('Tests are RED at the stop (project tests fail)'), done.content);
});

test('stop tests: a stop with green tests adds nothing and the tests run once', async () => {
  const { events, testRuns, done } = await run({
    settings: { agentStopTests: true, agentMaxSteps: 5 },
    agentFn: (n) => (n === 1 ? C(WRITE('src/list.js', 'module.exports = 4;\n')) : C(NOTE(`note ${n}`))),
  });
  assert.strictEqual(testRuns.length, 1);
  assert.strictEqual(nudges(events, 'stop-tests').length, 0);
  assert.ok(!done.content.includes('Tests are RED'));
});

test('ws_delete: deleting a changed file does not break the run or the audit check; the check gets the facts', async () => {
  const { calls, events, done, root } = await run({
    settings: { ...ON, agentAudit: true, agentAuditFacts: true },
    files: { 'src/gone.js': 'module.exports = 0;\n' },
    replies: [C(WRITE('src/list.js', 'module.exports = 5;\n'), WRITE('src/new.js', 'x\n'), DEL('src/gone.js')), C(TEST), REPORT],
  });
  assert.strictEqual(results(events, 'ws_delete')[0].ok, true);
  assert.ok(!fs.existsSync(path.join(root, 'src/gone.js')));
  assert.strictEqual(events.filter((e) => e.type === 'audit' && e.error).length, 0);
  const req = calls.review[0];
  const user = req.messages[1].content;
  assert.ok(user.includes('ALL CHANGED FILES (complete list):\n- src/list.js (changed)\n- src/new.js (created)\n- src/gone.js (deleted)'), user);
  assert.ok(user.includes('TEST RUN (made by the system just now):\npassed'), user);
  assert.ok(req.messages[0].content.includes('made by the system'));
  assert.strictEqual(done.verified, true, JSON.stringify(done.problems));
});

test('audit facts off: the check request has none of them', async () => {
  const { calls } = await run({ settings: { agentAudit: true }, replies: [C(WRITE('src/list.js', 'module.exports = 6;\n')), C(TEST), REPORT] });
  assert.ok(!JSON.stringify(calls.review[0].messages).includes('made by the system'));
});

test('audit facts: the system runs the tests itself when the agent did not', async () => {
  const { calls, testRuns } = await run({
    settings: { agentAudit: true, agentAuditFacts: true, agentMaxSteps: 5 },
    agentFn: (n) => (n === 1 ? C(WRITE('src/list.js', 'module.exports = 7;\n')) : REPORT),
  });
  assert.strictEqual(testRuns.length, 1);
  assert.ok(calls.review[0].messages[1].content.includes('TEST RUN (made by the system just now):\npassed'));
});

test('ws_delete: refused in a read-only run', async () => {
  const { events, root, calls } = await run({ settings: ON, readOnly: true, replies: [C(DEL('src/list.js')), REPORT] });
  assert.ok(!toolNames(calls.agent[0]).includes('ws_delete'));
  assert.strictEqual(results(events, 'ws_delete')[0].result, 'this check is read-only: do not change files');
  assert.ok(fs.existsSync(path.join(root, 'src/list.js')));
});

test('ws_delete under the swarm guard: no saved copy, outside and past the limit are refused, a normal delete passes', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'finish-guard-')));
  for (const rel of ['src/a.js', 'src/b.js', '-c.js']) put(root, rel, 'x\n');
  put(root, 'src/big.js', `${'a'.repeat(1024)}\n`.repeat(450)); // above the copy limit
  put(root, '-big.js', `${'a'.repeat(1024)}\n`.repeat(450));
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap, maxDeletes: 2 });
    const del = (p, guard = g) => guardCheck(guard, 'ws_delete', { path: p });
    assert.strictEqual(del(' src/big.js ').why, 'has no saved copy');
    assert.strictEqual(del('-big.js').why, 'has no saved copy');
    assert.strictEqual(del('src/a"b.js').noAsk, true);
    assert.strictEqual(del('src/a\nb.js').noAsk, true);
    assert.strictEqual(del('src/a.js'), null);
    assert.strictEqual(del('-c.js'), null);
    assert.match(del('src/b.js').why, /past 2 deleted/);
    const copy = createGuard({ root, snap, copy: { realRoot: path.join(os.tmpdir(), 'finish-real'), linked: [] } });
    assert.strictEqual(del('../outside.js', copy).why, 'is outside the project copy');
  } finally {
    snap.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ws_delete outside the project is not run', async () => {
  const { events } = await run({ settings: ON, replies: [C(DEL('../outside.js')), REPORT] });
  assert.strictEqual(results(events, 'ws_delete')[0].ok, false);
});

for (const [name, quote] of [['the changed-file list', '- src/new.js (created)'], ['the test run', 'TEST RUN (made by the system just now):']]) {
  test(`audit facts with evidence: a quote from ${name} grounds the finding`, async () => {
    const { events } = await run({
      settings: { agentAudit: true, agentAuditFacts: true, agentAuditNeedsEvidence: true },
      replies: [C(WRITE('src/new.js', 'x\n')), C(TEST), REPORT],
      reviewItem: { n: 1, status: 'violated', note: 'still not there', quote },
    });
    const review = events.find((e) => e.type === 'audit-review');
    assert.strictEqual(review.ungrounded, undefined, JSON.stringify(review));
    assert.ok(nudges(events, 'audit').length >= 1);
  });
}

test('audit facts with evidence: a quote that is in no shown text stays ungrounded', async () => {
  const { events, calls } = await run({
    settings: { agentAudit: true, agentAuditFacts: true, agentAuditNeedsEvidence: true },
    replies: [C(WRITE('src/new.js', 'x\n')), C(TEST), REPORT],
    reviewItem: { n: 1, status: 'violated', note: 'still not there', quote: 'words that nobody was shown' },
  });
  assert.deepStrictEqual(events.find((e) => e.type === 'audit-review').ungrounded, ['A1']);
  assert.strictEqual(nudges(events, 'audit').length, 0);
  const sys = calls.review[0].messages[0].content;
  assert.ok(sys.includes('made by the system') && sys.includes(audit.EVIDENCE_ASK), sys);
});

test('stop tests on: a red run at the report gives one stop-tests nudge and no tests-failed nudge; off: tests-failed as before', async () => {
  const red = (extra) => ({
    settings: { agentStopTests: extra },
    replies: [C(WRITE('src/list.js', '// RED\n'), TEST), REPORT],
  });
  const on = await run(red(true));
  assert.strictEqual(nudges(on.events, 'tests-failed').length, 0);
  assert.strictEqual(nudges(on.events, 'stop-tests').length, 1);
  const off = await run(red(false));
  assert.ok(nudges(off.events, 'tests-failed').length >= 1, 'with stop tests off the failed-tests nudge still fires');
});

for (const [name, item, grounded] of [
  ['an unchanged file is named by file and line', { file: 'src/other.js', line: 1 }, true],
  ['a document is named by file and line', { file: 'docs/rules.md', line: 1 }, true],
  ['a line past the end of an unchanged file', { file: 'src/other.js', line: 9999 }, false],
  ['a file that does not exist', { file: 'src/none.js', line: 1 }, false],
]) {
  test(`audit evidence outside the changed files: ${name}`, async () => {
    const { events } = await run({
      files: { 'src/other.js': 'module.exports = 1;\n' },
      settings: { agentAudit: true, agentAuditFacts: true, agentAuditNeedsEvidence: true },
      replies: [C(WRITE('src/new.js', 'x\n')), C(TEST), REPORT],
      reviewItem: { n: 1, status: 'violated', note: 'this file was forgotten', ...item },
    });
    assert.strictEqual(events.find((e) => e.type === 'audit-review').ungrounded === undefined, grounded);
  });
}

// hidden files left by a process that is gone: a journal with a dead pid, as hideFiles writes it
const leftHidden = (taken) => (root, data) => {
  const from = path.join(root, 'test', 'x.test.js');
  put(root, 'test/x.test.js.hub-off', '// fine\n');
  if (taken) put(root, 'test/x.test.js', '// new\n');
  const pid = require('child_process').spawnSync(process.execPath, ['-e', '']).pid;
  put(data, 'checkpoints/hidden-t.journal', JSON.stringify({ pid, pairs: [{ from, to: `${from}.hub-off` }] }));
};
const hiddenEvents = (events) => events.filter((e) => e.type === 'hidden-files').map((e) => [e.restored, e.left]);

test('hidden files of an interrupted run come back at the start: an event, no line in the report', async () => {
  const { events, done, root } = await run({ replies: [REPORT], before: leftHidden(false) });
  assert.deepStrictEqual(hiddenEvents(events), [[['test/x.test.js'], []]]);
  assert.ok(fs.existsSync(path.join(root, 'test', 'x.test.js')));
  assert.ok(!done.content.includes('x.test.js'), done.content);
});

test('hidden files that cannot come back are named in the event and the report', async () => {
  const { events, done } = await run({ replies: [REPORT], before: leftHidden(true) });
  assert.deepStrictEqual(hiddenEvents(events), [[[], ['test/x.test.js']]]);
  assert.match(done.content, /could not be restored[^\n]*test\/x\.test\.js/);
});

test('stop tests: an own test that cannot be given back is in the stop-tests event and in the report', async () => {
  const { events, done } = await run({
    settings: { agentStopTests: true },
    replies: [C(WRITE('test/own.test.js', '// RED\n')), REPORT],
    onTest: (root) => { if (fs.existsSync(path.join(root, 'test', 'own.test.js.hub-off'))) put(root, 'test/own.test.js', '// RED\n'); },
  });
  assert.deepStrictEqual(stops(events)[0].left, ['test/own.test.js']);
  assert.match(done.content, /could not be given back[^\n]*test\/own\.test\.js/);
});

const LATE = { testTimeoutSec: 0.05 }; // the stub command takes longer than this: the run counts as stopped

test('stop tests: a run stopped at the time limit does not send the agent back and is not called red', async () => {
  const { events, done } = await run({
    settings: { agentStopTests: true, ...LATE }, testDelay: 80,
    replies: [C(WRITE('src/list.js', 'module.exports = 3;\n'), WRITE('test/own.test.js', '// RED\n')), REPORT],
  });
  assert.strictEqual(nudges(events, 'stop-tests').length, 0);
  assert.deepStrictEqual(stops(events).map((e) => [e.ok, e.timedOut, e.returned]), [[false, true, false]]);
  assert.match(done.content, /did not finish in time/);
  assert.doesNotMatch(done.content, /Tests are RED/);
  assert.ok(done.problems.includes('the project tests did not finish in time'), JSON.stringify(done.problems));
  assert.ok(!done.problems.some((p) => p.startsWith('the project tests fail')), JSON.stringify(done.problems));
  assert.strictEqual(done.verified, false);
});

test('without stop tests: a timed out ws_test is not "the last run FAILED"', async () => {
  // RED makes the stub command unsuccessful, which is what a command stopped at the limit looks like
  const { events, done } = await run({ settings: LATE, testDelay: 80, replies: [C(WRITE('src/list.js', '// RED\n'), TEST), REPORT] });
  assert.strictEqual(nudges(events, 'tests-failed').length, 0);
  assert.ok(done.problems.includes('the project tests did not finish in time'), JSON.stringify(done.problems));
  assert.strictEqual(done.verified, false);
});

test('the same timed out call three times: the agent is not told that the call fails', async () => {
  const { events } = await run({ settings: LATE, testDelay: 80, files: { 'src/bad.js': '// RED\n' }, replies: [C(TEST), C(TEST), C(TEST), REPORT] });
  const third = results(events, 'ws_test')[2].result;
  assert.match(third, /did not finish in time each time/);
  assert.doesNotMatch(third, /it fails each time/);
});
