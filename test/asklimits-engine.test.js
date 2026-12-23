// the size of a written file and the audit points under a code ban, through the engine.
// The engine is scripted; the project is real. The audit and its check answer what each test says.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { createWorkspace } = require('../src/main/workspace');
const runcmd = require('../src/main/runcmd');
const audit = require('../src/main/audit');

const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;
const deps = { runArgv: (o) => runcmd.runArgv({ ...o, env: { ...childEnv, ...(o.env || {}) } }) };
const TASK = { title: 'T', role: 'agent', goal: 'Write the file.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const LONG = Array.from({ length: 80 }, (_, i) => `Строка ${i}`).join('\n'); // 80 lines: more than one page (62 with the margin)
const SHORT = 'Короткий отчёт.\n';
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const write = (p, content) => call('ws_write', { path: p, content, overwrite: true });
const say = (text) => ({ content: text });
const sysOf = (req) => String((req.messages && req.messages[0] && req.messages[0].content) || '');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function project(files) {
  const root = tmp('asklimits-proj-');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const settingsOf = (extra = {}) => ({
  ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', llamaContextTokens: 131072,
  agentMaxSteps: 40, agentSelfReview: false, agentAudit: true, agentGate: false, agentAcceptance: false, traceTurns: false, allowFileRead: true,
  allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowShell: true, allowWorkspaceCommand: true, workspaceTestCommand: '', agentStableTail: false, ...extra,
});

/**
 * script[k] answers the k-th agent request (a request with tools); after the script the agent says "Report: done.".
 * auditItems / reviewItems: the answers of the audit and of its check on the changes.
 */
async function runCase({ root, goal, script = [], language = 'Russian', auditItems = [], reviewItems = [], settings = {} }) {
  const getSettings = () => settingsOf(settings);
  const workspace = createWorkspace({ getSettings, deps, checkpointDir: tmp('asklimits-cp-') });
  workspace.setRootOverride(root);
  let k = 0;
  const events = [];
  const reqs = [];
  const eng = createEngine({
    workspace, getSettings, dataDir: tmp('asklimits-data-'),
    chat: async (req) => {
      const sys = sysOf(req);
      if (sys.startsWith(audit.AUDIT_SYSTEM)) return { content: JSON.stringify({ items: auditItems }) };
      if (sys.startsWith(audit.REVIEW_SYSTEM)) return { content: JSON.stringify({ items: reviewItems }) };
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (!req.tools) return { content: 'Summary.' };
      reqs.push(JSON.parse(JSON.stringify(req)));
      const next = script[k] || say('Report: done.');
      k += 1;
      return { ...next, stats: { promptTokens: 10, evalTokens: 10 } };
    },
  });
  await eng.run({ ...TASK, goal, reply_language: language }, (e) => events.push(e));
  return {
    reqs,
    events,
    done: events.find((e) => e.type === 'done'),
    sizeNudges: events.filter((e) => e.type === 'nudge' && e.kind === 'textlimit'),
    reviews: events.filter((e) => e.type === 'audit-review'),
  };
}

test('a written file over one page is sent back once with the number; the report keeps the line when it is still long', async () => {
  const root = project({});
  const r = await runCase({ root, goal: 'Напиши otchet.md, не длиннее одной страницы.', script: [write('otchet.md', LONG), say('Готово.')] });
  assert.strictEqual(r.sizeNudges.length, 1, 'one return');
  assert.match(r.sizeNudges[0].text, /^otchet\.md is longer than the task allows \(1 page\): it takes about 80 lines on the page/);
  assert.ok(r.done, 'the run is done');
  assert.match(r.done.content, /Объём больше заданного: otchet\.md: около 80 строк на листе при странице в 57\./);
});

test('a written file shortened after the return: one return, no size line in the report', async () => {
  const root = project({});
  const r = await runCase({ root, goal: 'Напиши otchet.md, не длиннее одной страницы.', script: [write('otchet.md', LONG), say('Готово.'), write('otchet.md', SHORT), say('Report: done.')] });
  assert.strictEqual(r.sizeNudges.length, 1);
  assert.ok(r.done);
  assert.doesNotMatch(r.done.content, /Объём больше заданного/);
});

test('no size limit in the task: no return and no size line', async () => {
  const root = project({});
  const r = await runCase({ root, goal: 'Напиши otchet.md с кратким итогом.', script: [write('otchet.md', LONG), say('Готово.')] });
  assert.strictEqual(r.sizeNudges.length, 0);
  assert.doesNotMatch(r.done.content, /Объём больше заданного/);
});

// the audit point about zhurnal.txt: the task does not write it, the run does not change it
const ZHURNAL_RULE = {
  rule: 'Журнал должен вести строки о входе', doc_file: 'task', doc_line: 0, quote: 'Журнал zhurnal.txt не трогай', code_file: 'zhurnal.txt', code_line: 1, status: 'violated', note: 'нет строки о входе',
};
const REVIEW_VIOLATED = [{ n: 1, status: 'violated', note: 'строки нет' }];

test('a code ban: a violated point on a file the task does not write is not sent back and not reported', async () => {
  const root = project({ 'src/app.js': 'module.exports = 1;\n', 'zhurnal.txt': 'вход\n' });
  const r = await runCase({
    root,
    goal: 'Исправь проверку входа в src/app.js. Журнал zhurnal.txt не трогай, код не меняй.',
    script: [write('src/app.js', 'module.exports = 2;\n'), say('Готово.')],
    auditItems: [ZHURNAL_RULE],
    reviewItems: REVIEW_VIOLATED,
  });
  const returned = r.reviews.filter((e) => Array.isArray(e.violated) && e.violated.length);
  assert.strictEqual(returned.length, 0, 'no return for the point');
  assert.ok(r.reviews.some((e) => Array.isArray(e.hints) && e.hints.includes('A1')), 'hints name the point');
  assert.ok(r.done);
  assert.ok(!r.done.problems.some((p) => p.includes('audit A1')), 'not reported as not done');
  assert.doesNotMatch(r.done.content, /не выполнено/);
});

test('no code ban: the same violated point is sent back and reported as not done', async () => {
  const root = project({ 'src/app.js': 'module.exports = 1;\n', 'zhurnal.txt': 'вход\n' });
  const r = await runCase({
    root,
    goal: 'Исправь проверку входа в src/app.js. Журнал zhurnal.txt не трогай.',
    script: [write('src/app.js', 'module.exports = 2;\n'), say('Готово.')],
    auditItems: [ZHURNAL_RULE],
    reviewItems: REVIEW_VIOLATED,
  });
  const returned = r.reviews.filter((e) => Array.isArray(e.violated) && e.violated.length);
  assert.ok(returned.length >= 1, 'the point is sent back');
  assert.ok(r.done.problems.some((p) => p.includes('not done (audit A1)')), 'reported as not done');
  assert.match(r.done.content, /не выполнено/);
});
