// a live run wrote the same note 22 times in 24 steps, every copy went with every request, and it ended with
// "no progress" and a list of 26 notes instead of a report.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { addNote, stopParts } = require('../src/main/notes');

const TASK = { title: 'T', role: 'agent', goal: 'Write the page.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const note = (text) => call('ws_note', { text });
const NOTE = 'Стан: усі файли створені, тести проходили. Залишок: додати тест у test/a.test.js, запустити тести, звіт.';

/** model(k, request) answers the k-th agent request; a request without tools is the report asked at a stop. */
async function run({ model, report = 'Report: the page is written; the new test is not done.', task = TASK, settings = {} }) {
  const requests = [];
  const reports = [];
  const events = [];
  const runs = [];
  let edits = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => true, lint: () => [], readText: () => '',
    tools: () => [],
    run: async (name, args) => {
      runs.push(name);
      if (name === 'ws_write') { edits += 1; return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: `e${edits}`, preview: '' } }; }
      return { ok: true, result: name === 'ws_read' ? `text of ${args.path}` : 'pass 3 fail 0' };
    },
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', agentFallbackModel: 'llama:main', llamaContextTokens: 131072, agentAudit: false, agentGate: false, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'noteloop-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (!req.tools) { reports.push(req.messages[req.messages.length - 1].content); return { content: report }; }
      requests.push({ messages: JSON.parse(JSON.stringify(req.messages)), tools: req.tools.map((x) => x.function.name) });
      return model(requests.length - 1);
    },
  });
  await eng.run(task, (e) => events.push(e));
  return { requests, reports, events, runs, done: events.find((e) => e.type === 'done') };
}
const results = (r, name) => r.events.filter((e) => e.type === 'action-result' && e.name === name).map((e) => e.result);
const noteBlock = (messages) => String((messages.find((m) => m.role === 'user' && String(m.content).includes('YOUR WORKING NOTES')) || {}).content || '');

test('the loop of one note: at most 3 calls in a row are offered, one copy is kept, the reflection asks for an action, the stop has a report', async () => {
  const r = await run({ model: (k) => (k === 0 ? call('ws_write', { path: 'page.html', content: 'x' }) : note(NOTE)) });
  const withTool = r.requests.map((q) => q.tools.includes('ws_note'));
  assert.deepStrictEqual(withTool.slice(0, 5), [true, true, true, true, false], 'the tool is taken away after the third call');
  assert.ok(withTool.slice(4).every((v) => !v), 'and stays away while nothing else is done');
  const said = results(r, 'ws_note');
  assert.match(said[0], /^noted \(1 notes\)/);
  assert.match(said[1], /Already written down/);
  assert.match(said[2], /Not saved: 2 notes in a row/);
  const last = r.requests[r.requests.length - 1].messages;
  assert.strictEqual(noteBlock(last).split(NOTE).length - 1, 1, 'one copy of the note in the request');
  const nudges = r.events.filter((e) => e.type === 'nudge' && e.kind === 'reflect');
  assert.ok(nudges.length >= 1);
  assert.ok(!nudges[0].text.includes('write with ws_note'), nudges[0].text);
  assert.ok(nudges[0].text.includes('Do not call ws_note') && nudges[0].text.includes('додати тест'), nudges[0].text);
  assert.strictEqual(r.reports.length, 1, 'one call without tools');
  assert.match(r.done.content, /^Stopped: no progress after several different approaches\. Changed files: page\.html\. The tests were not run after the last edit/);
  assert.ok(r.done.content.includes('Report: the page is written'));
  assert.strictEqual(r.done.verified, false);
  assert.ok(r.done.problems.includes('no progress'));
});

test('no report from the model: a short one from the hub in the owner language, each file once, the last note only', async () => {
  const r = await run({
    report: '',
    task: { ...TASK, reply_language: 'Russian' },
    model: (k) => (k < 3 ? call('ws_write', { path: 'page.html', content: `v${k}` }) : note(k % 2 ? 'первая заметка' : 'вторая заметка')),
  });
  assert.match(r.done.content, /^Остановлено: работа перестала продвигаться\. Изменённые файлы: page\.html\. После последней правки тесты не запускались/);
  assert.strictEqual(r.done.content.split('page.html').length - 1, 1);
  assert.strictEqual(r.done.content.split('заметка').length - 1, 2, 'the label and one note'); // "Последняя заметка агента" + the note
});

test('ordinary work with a few notes is as before', async () => {
  const script = [call('ws_read', { path: 'a.js' }), note('Found: the page needs a header.'), call('ws_write', { path: 'page.html', content: 'x' }), note('The page is written, run the tests next.'), note('Check also the phone number on the page.'), call('ws_test'), { content: 'Done.' }];
  const r = await run({ model: (k) => script[k] || { content: 'Done.' } });
  assert.deepStrictEqual(results(r, 'ws_note'), ['noted (1 notes)', 'noted (2 notes)', 'noted (3 notes)']);
  assert.ok(r.requests.every((q) => q.tools.includes('ws_note')));
  assert.strictEqual(r.reports.length, 0);
});

test('a plan update that changes nothing and a third same command are not run, and do not end a row of notes', async () => {
  const items = ['one step', 'two step', 'three step'];
  const script = [
    call('ws_plan', { items }), call('ws_write', { path: 'page.html', content: 'x' }),
    call('ws_run', { command: 'node build.mjs' }), call('ws_run', { command: ' node  build.mjs ' }), call('ws_run', { command: 'node build.mjs' }),
    call('ws_plan', { update: 1, status: 'done' }), note('first note'), call('ws_plan', { update: 1, status: 'done' }), note('second note'), note('third note'),
    call('ws_write', { path: 'page.html', content: 'y' }), call('ws_run', { command: 'node build.mjs' }), { content: 'Done.' },
  ];
  const r = await run({ settings: { planRequireMatrix: false }, model: (k) => script[k] || { content: 'Done.' } });
  assert.strictEqual(r.runs.filter((n) => n === 'ws_run').length, 3, 'the third is not run; after the edit it runs again');
  assert.ok(r.requests[4].messages.some((m) => m.role === 'tool' && m.content.startsWith('(The same call gave this same answer at step 3')));
  assert.match(results(r, 'ws_run')[2], /Not run: this exact call gave the same answer at steps 3 and 4/);
  assert.match(results(r, 'ws_plan')[2], /Nothing changed/);
  assert.match(results(r, 'ws_note')[2], /Not saved/);
});

test('addNote: a repeat adds nothing, a newer state takes the place of the older one, different findings stay', () => {
  const notes = [];
  assert.strictEqual(addNote(notes, 'Стан: файли a.js і b.js створені, тести 3 з 5. Залишок: тест, звіт.'), 'added');
  assert.strictEqual(addNote(notes, 'стан: файли a.js і b.js створені, тести 3 з 5. залишок: тест, звіт'), 'duplicate');
  assert.strictEqual(addNote(notes, 'Стан: файли a.js і b.js створені, тести 5 з 5. Залишок: звіт.'), 'replaced');
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(addNote(notes, 'groupBy: keys go through String()'), 'added');
  assert.strictEqual(addNote(notes, 'countBy: keys go through String()'), 'added');
  assert.strictEqual(addNote(notes, 'The config is read from config.json at the start of build.mjs'), 'added');
});

test('stopParts: what the hub knows about the tests', () => {
  const p = (lastTest, changedSinceTest) => stopParts({ kind: 'steps', language: '', value: 5, files: ['a', 'a'], lastTest, changedSinceTest, note: '' });
  assert.strictEqual(p({ ok: true }, false).tests, 'Tests after the last edit: passed.');
  assert.strictEqual(p({ ok: true }, true).tests, 'The tests were not run after the last edit: it is not checked.');
  assert.strictEqual(p(null, false).tests, 'The tests were not run.');
  assert.strictEqual(p(null, false).head, 'Stopped after 5 steps (the step budget). Changed files: a.');
});

test('the loop of one search: run twice, then refused however it is written; a changed answer or an edit starts again', async () => {
  const search = (extra) => call('ws_search', { path: 'lang/a.json', query: 'tech.T1.name', ...extra });
  const script = [search(), search({ max: 40 }), ...Array.from({ length: 8 }, () => call('ws_search', { query: ' tech.T1.name', path: './lang/a.json' })), call('ws_write', { path: 'page.html', content: 'x' }), search()];
  const r = await run({ model: (k) => script[k] || { content: 'Done.' } });
  assert.strictEqual(r.runs.filter((n) => n === 'ws_search').length, 3, 'two, and one after the edit');
  assert.match(results(r, 'ws_search')[2], /Not run: this exact call gave the same answer/);
});

test('a tool call written as text instead of the report is not shown to the owner', async () => {
  const r = await run({ report: '<tool_call>\n<function=ws_note>\n<parameter=text>\nPROBLEM\n</parameter>\n</function>\n</tool_call>', settings: { agentMaxSteps: 5 }, model: (k) => call('ws_read', { path: `f${k}.js` }) });
  assert.strictEqual(r.reports.length, 1);
  assert.ok(!/tool_call|<function|PROBLEM/.test(r.done.content), r.done.content);
  assert.match(r.done.content, /^Stopped after 5 steps/);
});

test('the last tenth of the step budget: one message to finish, check and report', async () => {
  const r = await run({ settings: { agentMaxSteps: 30 }, model: (k) => call('ws_read', { path: `f${k}.js` }) });
  const said = r.events.filter((e) => e.type === 'nudge' && e.kind === 'steps-left');
  assert.strictEqual(said.length, 1);
  assert.match(said[0].text, /^3 steps are left/);
});

/** A real workspace and real commands: check.js ends with the code written in data.txt. */
async function runReal({ script, maxSteps = 40, language = 'Russian' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-'));
  fs.writeFileSync(path.join(root, 'data.txt'), '0');
  fs.writeFileSync(path.join(root, 'check.js'), "const c = Number(require('fs').readFileSync('data.txt', 'utf8')); console.log('# tests ' + (c ? 32 : 22)); process.exit(c);\n");
  const getSettings = () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', llamaContextTokens: 131072, agentMaxSteps: maxSteps, agentAudit: false, agentGate: false, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowShell: true, allowWorkspaceCommand: true, workspaceTestCommand: '' });
  const { createWorkspace } = require('../src/main/workspace');
  const workspace = createWorkspace({ getSettings, checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-c-')) });
  workspace.setRootOverride(root);
  const events = [];
  let k = 0;
  const eng = createEngine({
    workspace, getSettings, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-d-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (!req.tools) return { content: 'Report.' };
      const next = script[k] || { content: 'Done: no errors, exit code 0.' };
      k += 1;
      return next;
    },
  });
  await eng.run({ ...TASK, goal: 'Change data.', reply_language: language }, (e) => events.push(e));
  return { events, done: events.find((e) => e.type === 'done'), nudges: events.filter((e) => e.type === 'nudge' && e.kind === 'fresh-check') };
}
const check = () => call('ws_run', { command: 'node check.js' });
const set = (v) => call('ws_write', { path: 'data.txt', content: v, overwrite: true });
const report = () => call('ws_write', { path: 'REPORT.md', content: 'Ошибок не найдено, код 0, 22 теста.' });

test('an edit after the check: the agent is sent back once; still not run, the hub runs it and the report says it fails', async () => {
  const r = await runReal({ script: [check(), report(), set('1')] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /Run them again now/);
  assert.strictEqual(r.events.filter((e) => e.type === 'check-rerun').length, 1);
  assert.match(r.done.content, /Проверка перед сдачей[\s\S]*`node check\.js`: перезапущена после последней правки, код 1 \(ОШИБКА\)/);
  assert.match(r.done.content, /в REPORT\.md указано тестов: 22, а последний запуск дал: 32/);
  assert.match(r.events.find((e) => e.type === 'check-note').rows.join('\n'), /REPORT\.md сказано, что ошибок нет/);
  assert.strictEqual(r.done.verified, false);
  assert.ok(r.done.problems.some((p) => p.includes('a check fails after the last edit: node check.js')));
});

test('the step budget is used with a stale check: the hub runs it itself', async () => {
  const script = [check(), set('1'), ...Array.from({ length: 10 }, (_, i) => call('ws_read', { path: 'check.js', start: String(i + 1) }))];
  const r = await runReal({ script, maxSteps: 5 });
  assert.strictEqual(r.events.filter((e) => e.type === 'check-rerun').length, 1);
  assert.match(r.done.content, /код 1 \(ОШИБКА\)/);
});

test('a check run after the last edit, then only the report text changes: nothing is asked and nothing is added', async () => {
  const r = await runReal({ script: [set('0'), check(), call('ws_write', { path: 'REPORT.md', content: 'Код 0, 22 теста.' })] });
  assert.strictEqual(r.nudges.length, 0);
  assert.strictEqual(r.events.filter((e) => e.type === 'check-rerun').length, 0);
  assert.ok(!r.done.content.includes('Проверка перед сдачей'));
});

test('the last run after the last edit failed and the report file says it is clean: said in the report', async () => {
  const r = await runReal({ script: [check(), set('1'), check(), report()] });
  assert.match(r.done.content, /`node check\.js`: последний запуск, код 1/);
  assert.match(r.events.find((e) => e.type === 'check-note').rows.join('\n'), /ошибок нет или код 0/);
  assert.strictEqual(r.done.verified, false);
});

test('createCheckLedger: a talkative variant of a check is the same check; lookups are not checks', () => {
  const { createCheckLedger } = require('../src/main/freshcheck');
  const led = createCheckLedger(() => '');
  led.noteRun('ws_run', { command: 'python3 -m unittest discover test -v' }, { ok: false, result: 'exit code 1' });
  led.noteRun('ws_run', { command: 'git status' }, { ok: true, result: 'exit code 0' });
  led.noteEdit({ path: 'a.py' });
  led.noteRun('ws_run', { command: 'python3 -m unittest discover test' }, { ok: true, result: 'exit code 0' });
  assert.deepStrictEqual(led.stale(), []);
  assert.strictEqual(led.note('English'), '');
});

test('a command that changed files is not run again by the hub: it could undo later edits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rerun-'));
  fs.writeFileSync(path.join(root, 'out.txt'), 'old');
  fs.writeFileSync(path.join(root, 'gen.js'), "require('fs').writeFileSync('out.txt', 'generated');\n");
  fs.writeFileSync(path.join(root, 'ok.js'), "process.exit(0);\n");
  const { createWorkspace } = require('../src/main/workspace');
  const ws = createWorkspace({ getSettings: () => ({ ...defaults(), allowFileRead: true, allowShell: true }), checkpointDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rerun-c-')) });
  ws.setRootOverride(root);
  assert.strictEqual(await ws.rerun('node ok.js'), null, 'it did not run yet');
  await ws.run('ws_run', { command: 'node gen.js' });
  await ws.run('ws_run', { command: 'node ok.js' });
  assert.strictEqual(await ws.rerun('node gen.js'), null);
  assert.strictEqual((await ws.rerun('node ok.js')).ok, true);
});

test('what counts as a check: tests, builds, a project file that is there; not file commands, one-off code or scratch files', () => {
  const { checkKind } = require('../src/main/freshcheck');
  const exists = (p) => p !== 'gone.js';
  for (const c of ['mkdir shared', 'mv a.py b.py', 'cp a b', 'rm x.js', 'node -e "console.log(1)"', 'python3 -c "print(1)"', 'node calc.tmp.js', 'node test/x.tmp.test.js', 'node gone.js', 'git status', 'npm install']) {
    assert.strictEqual(checkKind(c, exists), null, c);
  }
  const part = ['python3 -m unittest discover -s tests -k clean', 'node --test tests/reports.test.js', 'node --test --test-name-pattern=x test/', 'python3 tests/test_device_guard.py LogThrottle', 'pytest tests/test_a.py'];
  for (const c of part) assert.deepStrictEqual([checkKind(c, exists).type, checkKind(c, exists).whole], ['test', false], c);
  for (const c of ['python3 -m unittest discover -s tests -b', 'node --test tests/', 'node --test --test-reporter=dot', 'npm test', 'pytest -q', 'go test ./...', 'cargo test']) assert.strictEqual(checkKind(c, exists).whole, true, c);
  assert.strictEqual(checkKind('npm run lint', exists).type, 'build');
  assert.strictEqual(checkKind('python3 charging/smb-hc.py', exists).type, 'run');
});

test('a green run of the whole suite closes its parts; the note is two lines at most and the rows go to the journal', () => {
  const { createCheckLedger } = require('../src/main/freshcheck');
  const ok = { ok: true, result: 'exit code 0\nRan 3 tests' };
  const bad = { ok: false, result: 'exit code 1' };
  const l = createCheckLedger(() => '', { exists: () => true });
  const run = (command, r) => l.noteRun('ws_run', { command }, r, false, 2000);
  run('python3 -m unittest discover -s tests -k a', ok);
  run('python3 -m unittest discover -s tests -k b', bad);
  run('mkdir shared', ok);
  l.noteEdit({ path: 'x.py' });
  assert.strictEqual(l.stale().length, 2);
  run('python3 -m unittest discover -s tests -b', ok);
  assert.strictEqual(l.stale().length, 0);
  assert.strictEqual(l.askText(), '');
  assert.strictEqual(l.note('Russian'), '');
  assert.deepStrictEqual(l.problems(), []);
  for (const f of ['a', 'b', 'c', 'd']) run(`node ${f}.js`, ok);
  l.noteEdit({ path: 'y.py' });
  const note = l.note('Russian');
  assert.strictEqual(note.split('\n').length, 2);
  assert.match(note, /и ещё 3/);
  assert.strictEqual(l.details('Russian').length, 5, 'the old whole run stands for its parts');
});

test('the parts of the suite run one by one: the agent is told to run it whole, with the time it takes', () => {
  const { createCheckLedger } = require('../src/main/freshcheck');
  const l = createCheckLedger(() => '', { exists: () => true });
  const ok = { ok: true, result: 'exit code 0' };
  const run = (command) => l.noteRun('ws_run', { command }, ok, false, 2000);
  assert.strictEqual(run('python3 -m unittest discover -s tests'), '');
  const hints = ['a', 'b', 'c', 'c', 'd'].map((k) => run(`python3 -m unittest discover -s tests -k ${k}`));
  assert.match(hints[2], /Run the whole test suite once.*It takes 2 s/);
  assert.deepStrictEqual(hints.filter(Boolean).length, 1);
});
