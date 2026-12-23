const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults, SCHEMA } = require('../src/main/settings');
const { diffPreview } = require('../src/main/workspace');
const { parseStrictReview, strictReviewMessages, strictReviewBudget, strictReviewPrompt, STRICT_REVIEW_SCHEMA, STRICT_REVIEW_SYSTEM } = require('../src/main/agentreview');

const TASK = { title: 'Unique', role: 'agent', goal: 'Write uniqueBy: 0 and -0 are different keys, NaN is one key.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const EXPLAIN = { ...TASK, title: 'Explain', goal: 'Explain what uniqueBy does.' };
const isReviewer = (req) => Boolean(req.format && req.format.properties && req.format.properties.ok);
const call = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const edit = (p) => call('ws_edit', { path: p, created: false });
const PLAN = { items: ['Read the module', 'Add uniqueBy', 'Run the tests'], matrix: ['0 and -0 -> two items', 'NaN and NaN -> one item'] };
const DIFF_BEFORE = 'const a = 1;\n';
const DIFF_AFTER = 'const a = 2;\n';

// one run: [script] are the agent's answers in order (the last one repeats); the reviewer is answered by [reviewer](n)
function run({ before = DIFF_BEFORE, after = DIFF_AFTER, task = TASK, script, reviewer = () => ({ content: '{"ok":true,"issues":[]}' }), settings = {} }) {
  const reviewerCalls = [];
  const agentSeen = [];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [],
    readText: (p) => (p === 'src/unique.js' ? after : `// content of ${p}`),
    readCheckpoint: () => ({ path: 'src/unique.js', full: true, existed: true, before }),
    run: async (name, args) => ({ ok: true, result: 'ok', edit: { id: 'cp' + Math.random().toString(16).slice(2, 10), path: args.path, created: false, preview: '' } }),
  };
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'asr-strict-')),
    chat: async (req) => {
      if (isReviewer(req)) { reviewerCalls.push(req); return reviewer(reviewerCalls.length, req); }
      agentSeen.push(req.messages);
      return script[Math.min(i++, script.length - 1)];
    },
  });
  return { eng, reviewerCalls, agentSeen };
}

// the agent: plan with matrix, a change, the generic self review, the matrix rows checked, then the report
const CHANGE_SCRIPT = [
  call('ws_plan', PLAN),
  edit('src/unique.js'),
  { content: 'Done.' }, // the generic self review nudge
  { content: 'Reviewed.' }, // the matrix nudge comes next
  call('ws_plan', { check: 1, how: 'test: 0 and -0' }),
  call('ws_plan', { check: 2, how: 'test: NaN' }),
  { content: 'Reviewed.' }, // the strict review runs here
  { content: 'Fixed.' },
  { content: 'Final.' },
];

test('by default the strict reviewer is called once and sees the task, the diff of the change and the matrix', async () => {
  const { eng, reviewerCalls } = run({ script: CHANGE_SCRIPT });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(reviewerCalls.length, 1);
  const user = String(reviewerCalls[0].messages[1].content);
  assert.match(user, /TASK:\n[^\n]*uniqueBy/);
  assert.match(user, /--- src\/unique\.js\n@@ line 1 @@\n- const a = 1;\n\+ const a = 2;/);
  assert.match(user, /INPUT\/ERROR MATRIX:\n1\. 0 and -0 -> two items\n2\. NaN and NaN -> one item/);
  assert.strictEqual(reviewerCalls[0].format, STRICT_REVIEW_SCHEMA);
  const sr = events.filter((e) => e.type === 'strict-review');
  assert.deepStrictEqual(sr, [{ type: 'strict-review', ok: true, issues: [] }]);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('defects from the strict reviewer go back to the agent once; the reviewer is not called a second time', async () => {
  const issue = 'uniqueBy([0, -0]) returns 1 item, the task needs 2';
  const { eng, reviewerCalls, agentSeen } = run({
    script: [...CHANGE_SCRIPT.slice(0, 6), { content: 'Reviewed.' }, edit('src/unique.js'), { content: 'Fixed.' }, { content: 'Final.' }],
    reviewer: () => ({ content: JSON.stringify({ ok: false, issues: [issue] }) }),
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(reviewerCalls.length, 1);
  const sent = agentSeen.flat().map((m) => String(m.content || ''));
  assert.ok(sent.some((x) => x.includes('reviewer with fresh context thinks these defects exist') && x.includes(issue)));
  assert.strictEqual(events.filter((e) => e.type === 'strict-review' && e.ok === false).length, 1);
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).content, 'Fixed.');
});

test('an answer that says ok sends nothing more to the agent', async () => {
  const { eng, agentSeen } = run({ script: CHANGE_SCRIPT, reviewer: () => ({ content: '{"ok":true,"issues":[]}' }) });
  await eng.run(TASK, () => {});
  assert.ok(!agentSeen.flat().some((m) => String(m.content || '').includes('reviewer with fresh context')));
});

test('with agentStrictReview off the reviewer is never called', async () => {
  const { eng, reviewerCalls } = run({ script: CHANGE_SCRIPT, settings: { agentStrictReview: false }, reviewer: () => ({ content: '{"ok":false,"issues":["x"]}' }) });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(reviewerCalls.length, 0);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('a reviewer that fails or answers nonsense never blocks the agent', async () => {
  const bad = run({ script: CHANGE_SCRIPT, reviewer: () => { throw new Error('HTTP 500: boom'); } });
  const e1 = [];
  await bad.eng.run(TASK, (e) => e1.push(e));
  assert.strictEqual(e1.at(-1).type, 'done');
  const junk = run({ script: CHANGE_SCRIPT, reviewer: () => ({ content: 'not json at all' }) });
  const e2 = [];
  await junk.eng.run(TASK, (e) => e2.push(e));
  assert.strictEqual(e2.at(-1).type, 'done');
});

test('without any change the strict reviewer is not called', async () => {
  const { eng, reviewerCalls } = run({ task: EXPLAIN, script: [{ content: 'It sums the items.' }] });
  const events = [];
  await eng.run(EXPLAIN, (e) => events.push(e));
  assert.strictEqual(reviewerCalls.length, 0);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('parseStrictReview: ok and issues must agree, unreadable answers mean ok, issues are cut', () => {
  assert.deepStrictEqual(parseStrictReview('{"ok":false,"issues":[]}'), { ok: true, issues: [] });
  assert.deepStrictEqual(parseStrictReview('{"ok":true,"issues":["x"]}'), { ok: false, issues: ['x'] });
  assert.deepStrictEqual(parseStrictReview('{"ok":true,"issues":[]}'), { ok: true, issues: [] });
  assert.deepStrictEqual(parseStrictReview('{"ok":false,"issues":["   ", 5, ""]}'), { ok: true, issues: [] });
  assert.deepStrictEqual(parseStrictReview('{"ok":false,"issues":["  a  ", 5, ""]}'), { ok: false, issues: ['a'] });
  assert.deepStrictEqual(parseStrictReview('oops'), { ok: true, issues: [] });
  assert.deepStrictEqual(parseStrictReview(''), { ok: true, issues: [] });
  assert.deepStrictEqual(parseStrictReview(undefined), { ok: true, issues: [] });
  assert.deepStrictEqual(parseStrictReview('[]'), { ok: true, issues: [] });
  assert.deepStrictEqual(parseStrictReview('{"ok":false,"issues":"nope"}'), { ok: true, issues: [] });
  const long = parseStrictReview(JSON.stringify({ ok: false, issues: Array.from({ length: 9 }, (_, i) => `${i} ` + 'y'.repeat(400)) }));
  assert.strictEqual(long.ok, false);
  assert.strictEqual(long.issues.length, 6);
  assert.ok(long.issues.every((x) => x.length <= 300));
});

test('strictReviewMessages: the goal and the source are cut, the matrix is numbered, the diff is cut but keeps every file header', () => {
  const task = { goal: 'g'.repeat(5000), source: 's'.repeat(3000) };
  const msgs = strictReviewMessages({ task, matrix: [{ text: 'row a' }, 'row b'], diff: '', budget: 9000 });
  const user = String(msgs[1].content);
  assert.strictEqual(msgs[0].role, 'system');
  assert.ok(user.includes('g'.repeat(3000)) && !user.includes('g'.repeat(3001)));
  assert.ok(user.includes('s'.repeat(1500)) && !user.includes('s'.repeat(1501)));
  assert.match(user, /1\. row a\n2\. row b/);

  const files = Array.from({ length: 20 }, (_, i) => `--- src/f${i}.js\n@@ line 1 @@\n- ${'x'.repeat(300)}\n+ ${'y'.repeat(300)}`).join('\n');
  const cut = strictReviewMessages({ task: { goal: 'small' }, matrix: [], diff: files, budget: 2000 });
  const text = String(cut[1].content);
  for (let i = 0; i < 20; i += 1) assert.ok(text.includes(`--- src/f${i}.js`), `header ${i} kept`);
  assert.ok(text.length < 2000 + 400, `size ${text.length}`);
  assert.ok(text.includes('not shown'));
});

test('strictReviewPrompt lists the issues and tells the agent what to do', () => {
  const p = strictReviewPrompt(['first defect', 'second defect']);
  assert.match(p, /reviewer with fresh context thinks these defects exist:\n1\. first defect\n2\. second defect/);
  assert.match(p, /add a test/);
  assert.match(p, /leave the code as it is/);
});

test('the setting agentStrictReview exists, defaults to on and has a Russian text', () => {
  const entry = SCHEMA.find((s) => s.key === 'agentStrictReview');
  assert.ok(entry);
  assert.strictEqual(entry.group, 'Models');
  assert.strictEqual(entry.status, 'active');
  assert.strictEqual(defaults().agentStrictReview, true);
});

// ---- a diff that does not fit: new code first, every omission counted

const block = (p, before, after) => `--- ${p}\n${diffPreview(before, after, Infinity)}`;
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
const oldModule = lines(600, (i) => `  for (let i${i} = 0; i${i} < list.length; i${i}++) out.push(list[i${i}]);`);
const newModule = lines(100, (i) => `export const f${i} = (x) => x.map((v) => v + ${i});`);
const ask = (diff, budget = 9000) => {
  const msgs = strictReviewMessages({ task: { goal: 'g' }, diff, budget });
  const user = String(msgs[1].content);
  return { system: msgs[0].content, user, diff: user.slice(user.indexOf('DIFF:\n') + 6), size: user.length };
};

test('a whole rewrite of a large file: all the new code is shown and the omitted removals are counted', () => {
  const r = ask(block('src/utils.js', oldModule, newModule));
  for (let i = 0; i < 100; i += 1) assert.ok(r.diff.includes(`+ export const f${i} = `), `new line ${i}`);
  assert.match(r.diff, /^--- src\/utils\.js\n@@ line 1 @@\n/);
  const shown = r.diff.split('\n').filter((l) => l.startsWith('- ')).length;
  assert.match(r.diff, new RegExp(`\\.\\.\\. \\(${600 - shown} removed lines not shown\\)`));
  assert.ok(r.size <= 9000 + 10, `size ${r.size}`);
  assert.ok(r.system.startsWith(STRICT_REVIEW_SYSTEM));
  assert.match(r.system, /Report no defect about code that is not shown/);
});

test('the engine sends the new code of a rewritten module to the reviewer', async () => {
  const { eng, reviewerCalls } = run({ script: CHANGE_SCRIPT, before: oldModule, after: newModule });
  await eng.run(TASK, () => {});
  const user = String(reviewerCalls[0].messages[1].content);
  assert.ok(user.includes('+ export const f0 = ') && user.includes('+ export const f99 = '));
});

test('a diff that fits goes byte for byte, with the same system prompt', () => {
  const diff = [block('a.js', 'x\r\ny\r\n', 'x\r\nz\r\n'), block('b.js', '', lines(200, (i) => `n${i}`))].join('\n');
  const r = ask(diff);
  assert.strictEqual(r.diff, diff);
  assert.strictEqual(r.system, STRICT_REVIEW_SYSTEM);
});

test('many files: every name and @@ line is kept and the limit holds', () => {
  const diff = Array.from({ length: 12 }, (_, i) => block(`src/f${i}.js`, lines(80, (j) => `old ${j}`), lines(80, (j) => `new ${i} ${j}`))).join('\n');
  const r = ask(diff, 6000);
  for (let i = 0; i < 12; i += 1) assert.ok(r.diff.includes(`--- src/f${i}.js\n@@ line 1 @@`) && r.diff.includes(`+ new ${i} 0`), `file ${i}`);
  assert.ok(r.size <= 6000 + 10, `size ${r.size}`);
});

test('one huge file and several small ones: the small ones are whole, the huge one gets what they leave', () => {
  const small = [1, 2, 3].map((i) => block(`s${i}.js`, 'a = 1;', `a = ${i + 1};`));
  const r = ask([block('big.js', '', lines(2000, (i) => `value${i} = ${i};`)), ...small].join('\n'));
  for (const s of small) assert.ok(r.diff.includes(s));
  assert.match(r.diff, /\.\.\. \(\d+ added lines not shown\)/);
  assert.ok(r.size <= 9000 + 10 && r.size > 8500, `size ${r.size}`);
});

test('only removals: as many as fit, the rest counted', () => {
  const r = ask(block('a.js', oldModule, ''));
  const shown = r.diff.split('\n').filter((l) => l.startsWith('- ')).length;
  assert.ok(shown > 50);
  assert.match(r.diff, new RegExp(`\\.\\.\\. \\(${600 - shown} removed lines not shown\\)`));
  assert.ok(r.size <= 9000 + 10);
});

test('a new file that does not fit is shown from the top with the rest counted', () => {
  const r = ask(block('new.js', '', lines(1000, (i) => `const v${i} = ${i};`)));
  assert.ok(r.diff.includes('+ const v0 = 0;'));
  const shown = r.diff.split('\n').filter((l) => l.startsWith('+ ')).length;
  assert.match(r.diff, new RegExp(`\\.\\.\\. \\(${1000 - shown} added lines not shown\\)`));
  assert.ok(r.size <= 9000 + 10);
});

test('a very long line is clipped and does not hide the lines after it', () => {
  const r = ask(block('a.js', '', `const data = "${'z'.repeat(50000)}";\nconst after = 1;`));
  assert.match(r.diff, /more characters of this line not shown/);
  assert.ok(r.diff.includes('+ const after = 1;'));
  assert.ok(r.size <= 9000 + 10);
});

test('two edits far apart: both new lines are shown although the hunk repeats the code between them', () => {
  const before = lines(500, (i) => `const keep${i} = ${i};`);
  const after = before.replace('const keep1 = 1;', 'const first = true;').replace('const keep498 = 498;', 'const second = true;');
  const r = ask(block('a.js', before, after), 3000);
  assert.ok(r.diff.includes('+ const first = true;') && r.diff.includes('+ const second = true;'));
  assert.ok(r.size <= 3000 + 10);
});

test('CRLF files: new code is shown and the limit holds', () => {
  const r = ask(block('a.js', oldModule.replace(/\n/g, '\r\n'), newModule.replace(/\n/g, '\r\n')));
  assert.ok(r.diff.includes('+ export const f99 = (x) => x.map((v) => v + 99);'));
  assert.ok(r.size <= 9000 + 10);
});

test('a budget too small for any line keeps the file names and the counts', () => {
  const r = ask([block('a.js', oldModule, newModule), block('b.js', oldModule, newModule)].join('\n'), 100);
  assert.strictEqual(r.diff, '--- a.js\n... (600 removed lines not shown)\n... (100 added lines not shown)\n--- b.js\n... (600 removed lines not shown)\n... (100 added lines not shown)');
});

test('the budget follows the window of the reviewer: 9000 for small windows and the CPU, at most 30000', () => {
  assert.strictEqual(strictReviewBudget(2048), 9000);
  assert.strictEqual(strictReviewBudget(32768), 9000);
  assert.strictEqual(strictReviewBudget(65536), 16384);
  assert.strictEqual(strictReviewBudget(131072), 30000);
  assert.strictEqual(strictReviewBudget(131072, { cpu: true }), 9000);
  assert.strictEqual(strictReviewBudget(undefined), 9000);
});

test('the engine gives a 128k window the larger budget', async () => {
  const { eng, reviewerCalls } = run({ script: CHANGE_SCRIPT, before: oldModule, after: newModule, settings: { llamaContextTokens: 131072 } });
  await eng.run(TASK, () => {});
  const user = String(reviewerCalls[0].messages[1].content);
  assert.ok(user.length > 20000 && user.length <= 30010, `size ${user.length}`);
});
