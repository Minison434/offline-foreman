// in the agent loop: the lessons of stopped runs (agentProjectMemory) and the consumers check (agentConsumersCheck).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { createLessons } = require('../src/main/lessons');
const { estimateTokens } = require('../src/main/context');
const { defaults } = require('../src/main/settings');
const audit = require('../src/main/audit');

const call = (name, args = {}) => ({ function: { name, arguments: args } });
const C = (...toolCalls) => ({ toolCalls });
const WRITE = (p, content) => call('ws_write', { path: p, content });
const NOTE = (text) => call('ws_note', { text });
const REPORT = { content: 'REPORT-TEXT' };
const ON = { agentProjectMemory: true, agentConsumersCheck: true };
const HEADER = 'LESSONS FROM EARLIER STOPPED RUNS';
const MEMORY = 'PROJECT MEMORY: when the person states a lasting convention of this project';
const LIST = 'function lastOf(a) { return a[a.length - 1]; }\nfunction firstOf(a) { return a[0]; }\nmodule.exports = { lastOf, firstOf };\n';
const USER = "const { firstOf } = require('./list');\nmodule.exports = (a) => firstOf(a);\n";
const WITHOUT_FIRST = 'function lastOf(a) { return a[a.length - 1]; }\nmodule.exports = { lastOf };\n';
const RED_OUTPUT = 'TypeError: x is not a function\n at test/own.test.js:1';
// a stopped run: a red test of its own, then notes until the step budget ends
const stopped = (i) => [C(WRITE('test/own.test.js', '// RED\n')), C(call('ws_test'))][i - 1] || C(NOTE(`note ${i}`));
const SHORT = { agentMaxSteps: 5 };

const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

function project(files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'els-proj-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'els-data-'));
  const all = { 'docs/rules.md': '# Lists\nlastOf returns the last item of the list.\n', 'src/list.js': LIST, 'src/user.js': USER, ...files };
  for (const [rel, text] of Object.entries(all)) put(root, rel, text);
  return { root, data };
}

/** One engine over one project; each turn() is a run of the same chat. */
function engine({ root, data }, settings = {}, deps = {}) {
  const cfg = {
    ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentFallbackModel: '', agentAcceptance: false, agentGate: false,
    agentSelfReview: false, agentStrictReview: false, agentSkillChecklists: false, llamaContextTokens: 32768,
    workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowWorkspaceCommand: true, workspaceTestCommand: 'node --test',
    ...settings,
  };
  const workspace = createWorkspace({
    getSettings: () => cfg,
    checkpointDir: path.join(data, 'checkpoints'),
    deps: { confirmEdit: async () => true, runCommand: async () => ({ ok: false, output: RED_OUTPUT }), runArgv: async () => ({ ok: true, code: 0, stdout: 'ok', stderr: '', output: 'ok' }), ...deps },
  });
  let reply = null;
  let calls = null;
  const eng = createEngine({
    workspace,
    getSettings: () => cfg,
    dataDir: data,
    chat: async (req) => {
      const sys = String((req.messages && req.messages[0] && req.messages[0].content) || '');
      if (sys.startsWith(audit.REVIEW_SYSTEM)) {
        calls.review.push(req);
        return { content: JSON.stringify({ items: [{ n: 1, status: 'holds', note: 'ok' }] }) };
      }
      if (sys.startsWith(audit.AUDIT_SYSTEM)) {
        return { content: JSON.stringify({ items: [{ rule: 'lastOf returns the last item of the list.', doc_file: 'docs/rules.md', doc_line: 2, quote: 'lastOf returns the last item of the list.', code_file: 'src/list.js', code_line: 1, status: 'violated', note: 'none yet' }] }) };
      }
      calls.agent.push(req);
      const r = reply(calls.agent.length);
      return { content: r.content || '', toolCalls: r.toolCalls || [] };
    },
  });
  const task = { title: 'Edit list', role: 'agent', goal: 'Change src/list.js.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  return async (replies, { readOnly = false, signal } = {}) => {
    reply = typeof replies === 'function' ? replies : (i) => replies[Math.min(i - 1, replies.length - 1)];
    calls = { agent: [], review: [] };
    const events = [];
    await eng.run(task, (e) => events.push(e), signal, { readOnly }).catch((e) => { if (!signal?.aborted) throw e; });
    return { calls, events, done: events.find((e) => e.type === 'done'), system: calls.agent[0].messages[0].content };
  };
}

const lessonsOf = ({ root, data }) => createLessons({ dataDir: data, root });
const lessonEvents = (events) => events.filter((e) => e.type === 'lessons');
const asked = (events) => events.filter((e) => e.type === 'nudge' && e.kind === 'consumers');

test('settings off: the system message is unchanged, no lessons file, no consumers message', async () => {
  const p = project();
  lessonsOf(p).add([{ key: 'k', text: 'an old lesson' }]);
  const before = fs.readFileSync(lessonsOf(p).file, 'utf8');
  const { system, events } = await engine(p, SHORT)(stopped);
  assert.ok(!system.includes(HEADER) && !system.includes(MEMORY), system);
  assert.strictEqual(lessonEvents(events).length, 0);
  assert.strictEqual(fs.readFileSync(lessonsOf(p).file, 'utf8'), before);
  const q = project();
  const second = await engine(q, SHORT)([C(WRITE('src/list.js', WITHOUT_FIRST)), REPORT]);
  assert.strictEqual(asked(second.events).length, 0);
  assert.ok(!fs.existsSync(path.join(q.data, 'lessons')));
});

test('a run stopped by the step budget with red tests writes a lesson; the next run sees it', async () => {
  const p = project();
  const turn = engine(p, { ...SHORT, ...ON });
  const first = await turn(stopped);
  assert.ok(first.done.problems.includes('step budget used'), JSON.stringify(first.done.problems));
  assert.ok(first.system.includes(MEMORY));
  assert.ok(!first.system.includes(HEADER));
  assert.deepStrictEqual(lessonEvents(first.events), [{ type: 'lessons', added: 1, file: lessonsOf(p).file }]);
  assert.deepStrictEqual(lessonsOf(p).list().map((l) => l.text), ['tests were red at the stop: test/own.test.js (TypeError, "x" is not a function)']);
  const next = await engine(p, ON)([REPORT]);
  assert.ok(next.system.includes(HEADER) && next.system.includes('- tests were red at the stop: test/own.test.js'), next.system);
});

test('the second turn of a chat keeps the same system message', async () => {
  const p = project();
  lessonsOf(p).add([{ key: 'k', text: 'first lesson' }]);
  const turn = engine(p, ON);
  const first = await turn([REPORT]);
  lessonsOf(p).add([{ key: 'k2', text: 'second lesson' }]);
  const second = await turn([REPORT]);
  assert.ok(second.calls.agent[0].messages.length > 2, 'the session continues');
  assert.strictEqual(second.system, first.system);
});

test('a run that ends with a report writes no lesson; a read-only run gets no memory and no consumers check', async () => {
  const p = project();
  const r = await engine(p, ON)([C(call('ws_test')), REPORT]);
  assert.strictEqual(lessonEvents(r.events).length, 0);
  assert.ok(!fs.existsSync(path.join(p.data, 'lessons')));
  const q = project();
  lessonsOf(q).add([{ key: 'k', text: 'first lesson' }]);
  const ro = await engine(q, ON)([REPORT], { readOnly: true });
  assert.ok(!ro.system.includes(HEADER) && !ro.system.includes(MEMORY));
});

test('a removed export used by a file that was not opened: one message, not repeated', async () => {
  const p = project();
  const { events, done } = await engine(p, ON)([C(WRITE('src/list.js', WITHOUT_FIRST)), REPORT]);
  assert.strictEqual(asked(events).length, 1);
  assert.match(asked(events)[0].text, /src\/user\.js uses `firstOf` of src\/list\.js \(removed\)[\s\S]*Then report\.$/);
  assert.ok(done);
});

test('only a function body changed: no message', async () => {
  const p = project();
  const { events } = await engine(p, ON)([C(WRITE('src/list.js', LIST.replace('a[0]', 'a.at(0)'))), REPORT]);
  assert.strictEqual(asked(events).length, 0);
});

test('with agentAudit the list reaches the check of the changes, and the named file too', async () => {
  const p = project();
  const { calls } = await engine(p, { ...ON, agentAudit: true })([C(WRITE('src/list.js', WITHOUT_FIRST)), REPORT]);
  assert.ok(calls.review.length >= 1);
  const sent = calls.review[0].messages[1].content;
  assert.ok(sent.includes('src/user.js uses `firstOf` of src/list.js (removed)'), sent);
  assert.ok(sent.includes("require('./list')"), sent);
});

test('the system message grows by at most 3000 tokens with 20 long lessons', async () => {
  const files = { 'AGENTS.md': 'rule line\n'.repeat(900), '.localhub/rules.md': '## Learned\n' + '- learned fact\n'.repeat(400) };
  const off = await engine(project(files))([REPORT]);
  const p = project(files);
  lessonsOf(p).add(Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, text: `${i} ${'Ж'.repeat(236)}` })));
  const on = await engine(p, ON)([REPORT]);
  assert.ok(on.system.includes(HEADER));
  const size = (s) => estimateTokens([{ content: s }]);
  const growth = size(on.system) - size(off.system);
  console.log(`system growth: ${growth} tokens`);
  assert.ok(growth > 0 && growth <= 3000, String(growth));
});

const GREEN = { runCommand: async () => ({ ok: true, output: 'ok' }) };
const L = {
  one: { key: 'tests:test/a.test.js', text: 'tests were red at the stop: test/a.test.js' },
  two: { key: 'tests:test/a.test.js,test/b.test.js', text: 'tests were red at the stop: test/a.test.js, test/b.test.js' },
  bare: { key: 'tests:TypeError', text: 'tests were red at the stop: TypeError' },
};
const TESTS = { 'test/a.test.js': '// a\n', 'test/b.test.js': '// b\n' };
const keys = (p) => lessonsOf(p).list().map((l) => l.key);
const seeded = (lessons = Object.values(L)) => {
  const p = project(TESTS);
  lessonsOf(p).add(lessons);
  return p;
};
const RUN = (command) => C(call('ws_run', { command }));
const SHELL = { ...ON, allowShell: true };
const ran = (r) => assert.ok(r.done.actions.some((a) => a.name === 'ws_run' && a.ok), JSON.stringify(r.done.actions));

test('a green whole set removes every lesson about tests; the block stays the same to the end of the run', async () => {
  const p = seeded();
  const r = await engine(p, ON, GREEN)([C(call('ws_test')), C(NOTE('after')), REPORT]);
  assert.deepStrictEqual(keys(p), []);
  assert.ok(r.calls.agent.length >= 3);
  for (const req of r.calls.agent) assert.strictEqual(req.messages[0].content, r.system);
  assert.ok(r.system.includes(L.one.text));
  assert.deepStrictEqual(lessonEvents(r.events), [{ type: 'lessons', added: 0, removed: 3, file: lessonsOf(p).file }]);
  const next = await engine(p, ON)([REPORT]);
  assert.ok(!next.system.includes(HEADER), next.system);
});

test('a green test file removes only the lessons whose files all passed', async () => {
  const p = seeded();
  ran(await engine(p, SHELL)([RUN('node --test test/a.test.js'), REPORT]));
  assert.deepStrictEqual(keys(p), [L.two.key, L.bare.key]);
  ran(await engine(p, SHELL)([RUN('node --test test/a.test.js test/b.test.js'), REPORT]));
  assert.deepStrictEqual(keys(p), [L.bare.key]);
});

test('a filtered run, an edit after the run, a red test, a test command with a filter: nothing is removed', async () => {
  const all = Object.values(L).map((l) => l.key);
  const p = seeded();
  ran(await engine(p, SHELL)([RUN('node --test --test-name-pattern=x test/a.test.js test/b.test.js'), REPORT]));
  assert.deepStrictEqual(keys(p), all);
  ran(await engine(p, SHELL)([RUN('node --test test/a.test.js'), C(WRITE('src/list.js', LIST.replace('a[0]', 'a.at(0)'))), REPORT]));
  assert.deepStrictEqual(keys(p), all);
  await engine(p, ON, GREEN)([C(call('ws_test')), C(WRITE('src/list.js', LIST)), REPORT]);
  assert.deepStrictEqual(keys(p), all);
  await engine(p, ON)([C(call('ws_test')), REPORT]);
  assert.deepStrictEqual(keys(p), all);
  await engine(p, { ...ON, workspaceTestCommand: 'node --test --test-name-pattern=x' }, GREEN)([C(call('ws_test')), REPORT]);
  assert.deepStrictEqual(keys(p), all);
});

test('"kept failing" and "refused a change" go when the same tool succeeds on the same file', async () => {
  const p = seeded([
    { key: 'fail:ws_write:src/list.js', text: 'ws_write kept failing on src/list.js' },
    { key: 'denied:ws_write:src/list.js', text: 'the person refused a change to src/list.js' },
    { key: 'denied:ws_edit:src/list.js', text: 'edit refused' },
    { key: 'fail:ws_write:src/user.js', text: 'ws_write kept failing on src/user.js' },
  ]);
  await engine(p, ON)([C(WRITE('src/list.js', LIST.replace('a[0]', 'a.at(0)'))), REPORT]);
  assert.deepStrictEqual(keys(p), ['denied:ws_edit:src/list.js', 'fail:ws_write:src/user.js']);
});

test('a lesson earned again in the same run stays', async () => {
  const p = project();
  await engine(p, { ...SHORT, ...ON })(stopped);
  const [key] = keys(p);
  // green first, then red again after an edit: the stop earns the same lesson
  let green = true;
  const deps = { runCommand: async () => { const ok = green; green = false; return { ok, output: ok ? 'ok' : RED_OUTPUT }; } };
  await engine(p, { ...SHORT, ...ON }, deps)((i) => [C(call('ws_test')), C(WRITE('test/own.test.js', '// RED 2\n')), C(call('ws_test'))][i - 1] || C(NOTE(`n ${i}`)));
  assert.deepStrictEqual(keys(p), [key]);
});

test('the person refuses a change twice: a lesson about it', async () => {
  const p = project();
  const r = await engine(p, { ...ON, confirmWorkspaceEdits: true }, { confirmEdit: async () => false })(
    [C(WRITE('src/list.js', WITHOUT_FIRST)), C(WRITE('src/list.js', LIST.replace('a[0]', 'a.at(0)'))), REPORT]);
  assert.ok(r.done.problems.includes('the change was not allowed'), JSON.stringify(r.done.problems));
  assert.deepStrictEqual(lessonsOf(p).list().map((l) => [l.key, l.text]), [['denied:ws_write:src/list.js', 'the person refused a change to src/list.js']]);
});

test('the owner stops a run with red tests: no lesson is written and none is removed', async () => {
  const p = seeded([{ key: 'fail:ws_write:test/own.test.js', text: 'ws_write kept failing on test/own.test.js' }]);
  const before = fs.readFileSync(lessonsOf(p).file, 'utf8');
  const stop = new AbortController();
  const r = await engine(p, ON)((i) => {
    if (i < 3) return stopped(i);
    stop.abort();
    return REPORT;
  }, { signal: stop.signal });
  assert.strictEqual(lessonEvents(r.events).length, 0);
  assert.strictEqual(fs.readFileSync(lessonsOf(p).file, 'utf8'), before);
});

test('memory off or a read-only run removes nothing', async () => {
  const p = seeded();
  await engine(p, {}, GREEN)([C(call('ws_test')), REPORT]);
  await engine(p, ON, GREEN)([C(call('ws_test')), REPORT], { readOnly: true });
  assert.strictEqual(keys(p).length, 3);
});

test('a lesson that could not be written is told: deferred, and lost', async () => {
  const later = project();
  const { file } = lessonsOf(later);
  fs.mkdirSync(`${file}.${process.pid}.tmp`, { recursive: true }); // the lessons file cannot be replaced
  const first = await engine(later, { ...SHORT, ...ON })(stopped);
  assert.deepStrictEqual(lessonEvents(first.events), [{ type: 'lessons', added: 0, deferred: 1, file }]);
  const gone = project();
  fs.writeFileSync(path.join(gone.data, 'lessons'), 'not a folder');
  const second = await engine(gone, { ...SHORT, ...ON })(stopped);
  assert.deepStrictEqual(lessonEvents(second.events), [{ type: 'lessons', added: 0, lost: 1, file: lessonsOf(gone).file }]);
});
