const test = require('node:test');
const assert = require('node:assert');
const audit = require('../src/main/audit');
const { estimateTokens } = require('../src/main/context');
const { createPlan } = require('../src/main/agentplan');

// The examples are about a small library and a calendar, nothing from the bench.
const SAMPLE_PATHS = [
  '.env', '.env.local', 'id_rsa', 'keys/a.pem', 'package-lock.json', 'yarn.lock', 'x.lock',
  'node_modules/a/b.js', '.git/config', '.hub-orig/src/a.js', 'src/app.js', 'test/app.test.js',
  'docs/guide.md', 'README.md', 'notes.log', 'requirements.txt',
];

function memRead(files) {
  return (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : '');
}

test('selectFiles: secrets, locks, node_modules and .hub- folders are left out; lists are sorted', () => {
  const sel = audit.selectFiles(SAMPLE_PATHS, 'fix src/app.js and read notes.log');
  assert.deepStrictEqual(sel.named, ['notes.log', 'src/app.js']);
  assert.deepStrictEqual(sel.docs, ['README.md', 'docs/guide.md']);
  assert.deepStrictEqual(sel.tests, ['test/app.test.js']);
  assert.deepStrictEqual(sel.sources, ['requirements.txt', 'src/app.js']);
});

test('selectFiles: a secret named in the task is never named; no duplicates', () => {
  const sel = audit.selectFiles(['.env', 'src/a.js', 'src/a.js'], 'the .env and src/a.js are wrong');
  assert.deepStrictEqual(sel.named, ['src/a.js']);
  assert.deepStrictEqual(sel.sources, ['src/a.js']);
});

test('isSecretPath and isTextPath basic cases', () => {
  assert.strictEqual(audit.isSecretPath('config/.ENV.prod'), true);
  assert.strictEqual(audit.isSecretPath('home/.ssh/config'), true);
  assert.strictEqual(audit.isSecretPath('a\\secrets\\x.txt'), true);
  assert.strictEqual(audit.isSecretPath('src/keys.js'), false);
  assert.strictEqual(audit.isTextPath('Makefile'), true);
  assert.strictEqual(audit.isTextPath('/etc/hosts.md'), false);
  assert.strictEqual(audit.isTextPath('a/../b.js'), false);
  assert.strictEqual(audit.isTextPath('img/logo.png'), false);
});

test('filesBudget and reasoningFor take the smallest limit', () => {
  assert.strictEqual(audit.filesBudget({ ctx: 32000, maxTokens: 40000, reasoning: 8000 }), 14000);
  assert.strictEqual(audit.filesBudget({ ctx: 4000, maxTokens: 40000, reasoning: 0 }), 0);
  assert.strictEqual(audit.reasoningFor({ ctx: 60000, promptTokens: 20000, setting: 8000 }), 8000);
  assert.strictEqual(audit.reasoningFor({ ctx: 40000, promptTokens: 20000, setting: 8000 }), 5744);
  assert.strictEqual(audit.reasoningFor({ ctx: 32000, promptTokens: 20000, setting: 8000 }), 0);
  assert.strictEqual(audit.reasoningFor({ ctx: 1000, promptTokens: 5000, setting: 8000 }), 0);
});

test('numbered gives a path line and numbered text lines', () => {
  assert.strictEqual(audit.numbered('a.js', 'x\ny'), '--- a.js\n1| x\n2| y');
});

test('loadProject: full load when everything fits, with the full header and the file list', () => {
  const files = { 'docs/a.md': 'Rule one.', 'src/b.js': 'let b = 1;' };
  const sel = { docs: ['docs/a.md'], sources: ['src/b.js'], tests: [], named: [] };
  const r = audit.loadProject({ selection: sel, allPaths: ['docs/a.md', 'src/b.js'], read: memRead(files), budget: 100000, truncatedList: [] });
  assert.strictEqual(r.full, true);
  assert.deepStrictEqual(r.included, ['docs/a.md', 'src/b.js']);
  assert.deepStrictEqual(r.omitted, []);
  assert.ok(r.content.startsWith('PROJECT FILES WITH LINE NUMBERS (all text files of the project):\n'));
  assert.ok(r.content.includes('FILE LIST:\ndocs/a.md\nsrc/b.js'));
  assert.ok(r.content.includes('--- src/b.js\n1| let b = 1;'));
});

test('loadProject: degraded load keeps named first, then documents; the rest goes to omitted', () => {
  const named = 'let x = 1;';
  const files = { 'src/a.js': named, 'docs/long.md': 'long text '.repeat(400), 'src/c.js': 'let c = 3;' };
  const sel = { docs: ['docs/long.md'], sources: ['src/c.js'], tests: [], named: ['src/a.js'] };
  const budget = estimateTokens([{ content: audit.numbered('src/a.js', named) }]);
  const r = audit.loadProject({ selection: sel, allPaths: ['src/a.js', 'docs/long.md', 'src/c.js'], read: memRead(files), budget, truncatedList: [] });
  assert.strictEqual(r.full, false);
  assert.deepStrictEqual(r.included, ['src/a.js']);
  assert.deepStrictEqual(r.omitted, ['docs/long.md', 'src/c.js']);
  assert.ok(r.content.startsWith('PROJECT FILES WITH LINE NUMBERS (documents and files named in the task; read the rest yourself):\n'));
});

test('loadProject: a file with a private key is never included', () => {
  const files = { 'src/key.js': 'const k = `-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----`;\n-----x PRIVATE KEY-----', 'src/ok.js': 'let ok = 1;' };
  const sel = { docs: [], sources: ['src/key.js', 'src/ok.js'], tests: [], named: [] };
  const r = audit.loadProject({ selection: sel, allPaths: ['src/key.js', 'src/ok.js'], read: memRead(files), budget: 100000, truncatedList: [] });
  assert.deepStrictEqual(r.included, ['src/ok.js']);
  assert.ok(r.omitted.includes('src/key.js'));
  assert.ok(!r.content.includes('--- src/key.js'));
});

test('parseAudit: good JSON gives the items; garbage and no items array give null', () => {
  const good = JSON.stringify({ items: [
    { rule: 'Books have a unique id.', doc_file: 'docs/a.md', doc_line: 3, quote: 'Each book has a unique id.', code_file: 'src/b.js', code_line: 7, status: 'missing', note: 'no check' },
    { rule: 'bad status', doc_file: 'docs/a.md', doc_line: 4, quote: 'Each book has a unique id.', code_file: '', code_line: 0, status: 'maybe', note: '' },
  ] });
  const items = audit.parseAudit('```json\n' + good + '\n```');
  assert.strictEqual(items.length, 2);
  assert.strictEqual(items[0].status, 'missing');
  assert.strictEqual(items[0].doc_line, 3);
  assert.strictEqual(items[1].status, 'unclear');
  assert.strictEqual(audit.parseAudit('no json at all'), null);
  assert.strictEqual(audit.parseAudit('{"x":1}'), null);
  assert.deepStrictEqual(audit.parseAudit('{"items":[]}'), []);
});

test('parseAudit: a cut answer keeps its complete items (partial), the cut one is dropped', () => {
  const cut = '{"items":[{"rule":"Events do not overlap.","doc_file":"docs/cal.md","doc_line":2,"quote":"Events never overlap.","code_file":"","code_line":0,"status":"unclear","note":"n"},{"rule":"second","doc_fi';
  assert.strictEqual(audit.parseAudit(cut).length, 1);
  const info = audit.parseAuditInfo(cut);
  assert.strictEqual(info.partial, true);
  assert.strictEqual(info.salvaged, 1);
  assert.strictEqual(audit.parseAuditInfo('{"items":[]}').partial, false);
  assert.strictEqual(audit.parseAuditInfo('{"items":[]}').salvaged, 0);
});

const RAW_ITEM = '{"rule":"Events do not overlap.","quote":"Events never overlap.","status":"holds"}';
const RAW_ITEM2 = '{"rule":"Second rule.","quote":"Second quote here.","status":"violated"}';

test('parseItems: the object, a bare array, a fence and text around, each gives the same items', () => {
  const obj = audit.parseItems('{"items":[' + RAW_ITEM + ']}');
  assert.deepStrictEqual(obj, { items: [JSON.parse(RAW_ITEM)], partial: false });
  assert.deepStrictEqual(audit.parseItems('[' + RAW_ITEM + ',' + RAW_ITEM2 + ']').items.length, 2);
  assert.strictEqual(audit.parseItems('[' + RAW_ITEM + ']').partial, false);
  const wrapped = audit.parseItems('Here is my answer:\n```json\n{"items":[' + RAW_ITEM + ']}\n```\nDone.');
  assert.deepStrictEqual(wrapped.items, [JSON.parse(RAW_ITEM)]);
  assert.strictEqual(wrapped.partial, false);
  const arrWrapped = audit.parseItems('Answer: [' + RAW_ITEM + '] end.');
  assert.strictEqual(arrWrapped.items.length, 1);
  const repaired = audit.parseItems('{"items":[{"rule":"it\\\'s","quote":"x","status":"holds"}]}');
  assert.strictEqual(repaired.items[0].rule, "it's");
  assert.strictEqual(repaired.items.length, 1);
});

test('parseItems: a cut answer gives the complete top-level objects, partial true; nested objects are not items', () => {
  const cut = '{"items":[' + RAW_ITEM + ',' + RAW_ITEM2 + ',{"rule":"third","quote":"x","sub":{"a":1},"stat';
  const p = audit.parseItems(cut);
  assert.strictEqual(p.partial, true);
  assert.strictEqual(p.items.length, 2);
  assert.strictEqual(p.items[1].rule, 'Second rule.');
  const nested = audit.parseItems('{"items":[{"rule":"r","quote":"q","sub":[{"x":1}],"status":"holds"}');
  assert.strictEqual(nested.items.length, 1);
  assert.strictEqual(nested.partial, true);
});

test('parseItems: an item without status or with status maybe is unclear; garbage and no items give null; empty items is whole', () => {
  const noStatus = audit.parseAudit('{"items":[{"rule":"r","quote":"q"}]}');
  assert.strictEqual(noStatus[0].status, 'unclear');
  const maybe = audit.parseAudit('{"items":[{"rule":"r","quote":"q","status":"maybe"}]}');
  assert.strictEqual(maybe[0].status, 'unclear');
  assert.strictEqual(audit.parseItems('total garbage, no brackets'), null);
  assert.strictEqual(audit.parseItems('{"items":['), null);
  assert.strictEqual(audit.parseItems('{"other":1, "more":{"a":1}'), null);
  assert.strictEqual(audit.parseItems(null), null);
  assert.deepStrictEqual(audit.parseItems('{"items":[]}'), { items: [], partial: false });
  assert.deepStrictEqual(audit.parseAuditInfo('{"items":[]}'), { items: [], partial: false, salvaged: 0 });
});

test('parseItems: items without rule or quote are dropped by the normaliser', () => {
  const info = audit.parseAuditInfo('{"items":[{"quote":"q","status":"holds"},{"rule":"r","status":"holds"},' + RAW_ITEM + ']}');
  assert.strictEqual(info.items.length, 1);
  assert.strictEqual(info.items[0].rule, 'Events do not overlap.');
});

test('parseReview: a missing rule number is unanswered, an unknown status is not holds; partial is marked', () => {
  const items = [{ id: 'A1', rule: 'Rule one', doc_file: 'docs/spec.md', doc_line: 2, quote: 'quote one here' }, { id: 'A2', rule: 'Rule two', doc_file: 'task', doc_line: 0, quote: 'quote two here' }];
  const missing = audit.parseReview('{"items":[{"n":1,"status":"holds","note":""}]}', items);
  assert.deepStrictEqual(missing.unanswered, ['A2']);
  assert.deepStrictEqual(missing.violated, []);
  assert.strictEqual(missing.partial, undefined);
  assert.strictEqual('salvaged' in missing, false);
  const unknown = audit.parseReview('{"items":[{"n":1,"status":"holds","note":""},{"n":2,"status":"yes","note":""}]}', items);
  assert.deepStrictEqual(unknown.unanswered, ['A2']);
  const cut = audit.parseReview('{"items":[{"n":2,"status":"violated","note":"no"},{"n":1,"status":"holds"', items);
  assert.strictEqual(cut.partial, true);
  assert.strictEqual(cut.salvaged, 1);
  assert.deepStrictEqual(cut.unanswered, ['A1']);
  assert.strictEqual(cut.violated[0].item.id, 'A2');
});

test('ANSWER_TOKENS, the shapes and predictFor: the big window gets the answer room plus the reasoning', () => {
  assert.strictEqual(audit.ANSWER_TOKENS, 14000);
  assert.strictEqual(audit.AUDIT_SHAPE, 'The reply is one JSON object of this form: {"items":[{"rule":"...","doc_file":"...","doc_line":1,"quote":"...","code_file":"...","code_line":1,"status":"holds|violated|missing|unclear","note":"..."}]}');
  assert.strictEqual(audit.REVIEW_SHAPE, 'The reply is one JSON object of this form: {"items":[{"n":1,"status":"holds|violated","note":"..."}]}');
  assert.strictEqual(audit.predictFor({ ctx: 100000, promptTokens: 10000, reasoning: 8000 }), 22000);
  assert.strictEqual(audit.predictFor({ ctx: 100000, promptTokens: 10000, reasoning: 0 }), 14000);
  assert.strictEqual(audit.predictFor({ ctx: 20000, promptTokens: 10000, reasoning: 8000 }), 9744);
  assert.strictEqual(audit.predictFor({ ctx: 10000, promptTokens: 10000, reasoning: 0 }), 1);
});

const VFILES = { 'docs/spec.md': 'Intro line.\nThe service must answer quickly always.\nLast line.\nAnother rule here, nothing.' };
const TASK = 'Add a cache. The button must stay blue always.';

test('verifyItems: a document quote is confirmed and the line is fixed; a task quote is confirmed', () => {
  const items = [
    { rule: 'Answer fast.', doc_file: 'docs/spec.md', doc_line: 9, quote: 'The service must answer quickly always.', code_file: '', code_line: 0, status: 'missing', note: '' },
    { rule: 'Button blue.', doc_file: 'task', doc_line: 0, quote: 'The button must stay blue always.', code_file: '', code_line: 0, status: 'unclear', note: '' },
  ];
  const r = audit.verifyItems(items, { read: memRead(VFILES), taskText: TASK, max: 10 });
  assert.deepStrictEqual(r.rejected, []);
  assert.strictEqual(r.items.length, 2);
  assert.strictEqual(r.items[0].id, 'A1');
  assert.strictEqual(r.items[0].doc_file, 'docs/spec.md');
  assert.strictEqual(r.items[0].doc_line, 2);
  assert.strictEqual(r.items[1].id, 'A2');
  assert.strictEqual(r.items[1].doc_file, 'task');
  assert.strictEqual(r.items[1].doc_line, 0);
});

test('verifyItems: an invented quote is rejected; a duplicate rule and anything past max are rejected too', () => {
  const base = { doc_file: 'docs/spec.md', doc_line: 2, code_file: '', code_line: 0, status: 'missing', note: '' };
  const items = [
    { ...base, rule: 'Invented.', quote: 'This sentence is not anywhere in the files.' },
    { ...base, rule: 'Answer fast.', quote: 'The service must answer quickly always.' },
    { ...base, rule: 'answer FAST.', quote: 'The service must answer quickly always.' },
    { ...base, rule: 'Last line rule.', quote: 'Last line.' },
  ];
  const r = audit.verifyItems(items, { read: memRead(VFILES), taskText: TASK, max: 1 });
  assert.deepStrictEqual(r.rejected.map((x) => x.why), ['quote', 'dup', 'over']);
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].id, 'A1');
});

test('verifyItems: a quote from a missing file is rejected with why quote', () => {
  const r = audit.verifyItems([{ rule: 'x rule', doc_file: 'nope.md', doc_line: 1, quote: 'some words here', status: 'missing', note: '' }], { read: memRead(VFILES), taskText: TASK, max: 5 });
  assert.strictEqual(r.items.length, 0);
  assert.strictEqual(r.rejected[0].why, 'file');
});

test('openItems, itemLine and planMessage', () => {
  const items = [
    { id: 'A1', rule: 'Rule text', doc_file: 'docs/spec.md', doc_line: 2, quote: 'q quote here', code_file: 'src/a.js', code_line: 5, status: 'violated', note: 'why' },
    { id: 'A2', rule: 'Task rule', doc_file: 'task', doc_line: 0, quote: 'task quote text', code_file: '', code_line: 0, status: 'missing', note: '' },
    { id: 'A3', rule: 'Fine rule', doc_file: 'docs/spec.md', doc_line: 3, quote: 'Last line.', code_file: 'src/a.js', code_line: 1, status: 'holds', note: 'ok' },
  ];
  assert.deepStrictEqual(audit.openItems(items).map((i) => i.id), ['A1', 'A2']);
  assert.strictEqual(audit.itemLine(items[0]), 'A1. [violated] Rule text (docs/spec.md:2 "q quote here") code: src/a.js:5 - why');
  assert.strictEqual(audit.itemLine(items[1]), 'A2. [missing] Task rule (task "task quote text")');
  const msg = audit.planMessage(audit.openItems(items));
  assert.ok(msg.includes('never *.tmp.test.js'));
  assert.ok(msg.includes('\n\nA1. [violated]'));
  assert.ok(msg.endsWith('A2. [missing] Task rule (task "task quote text")'));
});

test('reviewContext: changed files come first, no status or note, and the budget is kept', () => {
  const items = [{ id: 'A1', rule: 'Rule one', doc_file: 'docs/spec.md', doc_line: 2, quote: 'quote one here', code_file: 'src/a.js', code_line: 1, status: 'violated', note: 'SECRETNOTE' }];
  const files = [
    { path: 'src/a.js', text: 'x = 1', changed: false },
    { path: 'src/b.js', text: 'y = 2', changed: true },
  ];
  const docs = [{ path: 'docs/spec.md', text: 'Rule one is here.' }];
  const r = audit.reviewContext({ taskText: 'Do it', items, files, docs, budget: 100000 });
  assert.ok(r.content.indexOf('--- src/b.js (changed)') < r.content.indexOf('--- src/a.js (not changed)'));
  assert.ok(r.content.includes('RULES:\n1. Rule one (docs/spec.md:2 "quote one here")'));
  assert.ok(!r.content.includes('SECRETNOTE'));
  assert.ok(!r.content.includes('violated'));
  assert.deepStrictEqual(r.omitted, []);
  assert.deepStrictEqual(r.omittedChanged, []);
});

test('reviewContext: a tight budget keeps TASK, RULES and the changed file; the rest is omitted', () => {
  const items = [{ id: 'A1', rule: 'Rule one', doc_file: 'docs/spec.md', doc_line: 2, quote: 'quote one here', code_file: '', code_line: 0, status: 'missing', note: '' }];
  const head = estimateTokens([{ content: 'TASK:\nDo it' }]) + estimateTokens([{ content: 'RULES:\n1. Rule one (docs/spec.md:2 "quote one here")' }]);
  const changedBlock = audit.numbered('src/b.js (changed)', 'y = 2');
  const files = [
    { path: 'src/a.js', text: 'x = 1', changed: false },
    { path: 'src/b.js', text: 'y = 2', changed: true },
    { path: 'src/c.js', text: '', changed: true },
  ];
  const docs = [{ path: 'docs/spec.md', text: 'Rule one is here.' }];
  const r = audit.reviewContext({ taskText: 'Do it', items, files, docs, budget: head + estimateTokens([{ content: changedBlock }]) });
  assert.ok(r.content.includes('--- src/b.js (changed)'));
  assert.ok(!r.content.includes('--- src/a.js'));
  assert.deepStrictEqual(r.omittedChanged, ['src/c.js']);
  assert.deepStrictEqual(r.omitted, ['src/a.js', 'docs/spec.md']);
});

test('reviewContext: a missing file is shown as not existing', () => {
  const r = audit.reviewContext({ taskText: 't', items: [], files: [{ path: 'new.js', text: '', changed: true }], docs: [], budget: 100000 });
  assert.ok(r.content.includes('--- new.js (changed)\n(the file does not exist)'));
});

test('parseReview: violated, unanswered, garbage and the empty list', () => {
  const items = [{ id: 'A1', rule: 'Rule one', doc_file: 'docs/spec.md', doc_line: 2, quote: 'quote one here' }, { id: 'A2', rule: 'Rule two', doc_file: 'task', doc_line: 0, quote: 'quote two here' }];
  const ok = audit.parseReview('{"items":[{"n":1,"status":"violated","note":"no check"},{"n":2,"status":"holds","note":"ok"}]}', items);
  assert.strictEqual(ok.violated.length, 1);
  assert.strictEqual(ok.violated[0].item.id, 'A1');
  assert.strictEqual(ok.violated[0].note, 'no check');
  assert.deepStrictEqual(ok.unanswered, []);
  const part = audit.parseReview('{"items":[{"n":1,"status":"holds","note":""},{"n":2,"status":"maybe","note":""}]}', items);
  assert.deepStrictEqual(part.unanswered, ['A2']);
  assert.deepStrictEqual(part.violated, []);
  assert.strictEqual(audit.parseReview('{"items":[{"n":2,"status":"maybe","note":""}]}', items), null);
  assert.strictEqual(audit.parseReview('just words', items), null);
  assert.strictEqual(audit.parseReview('{"items":[{"n":9,"status":"holds","note":""}]}', items), null);
  assert.deepStrictEqual(audit.parseReview('{"items":[]}', []), { violated: [], unanswered: [] });
});

test('returnMessage lists each violated item with its id', () => {
  const m = audit.returnMessage([{ item: { id: 'A1', rule: 'Rule one', doc_file: 'docs/spec.md', doc_line: 2, quote: 'quote one here' }, note: 'missing' }]);
  assert.ok(m.startsWith('An independent check of the changes found rules that are still not satisfied.'));
  assert.ok(m.endsWith('A1. Rule one (docs/spec.md:2 "quote one here") - missing'));
});

test('audit state: rounds run out', () => {
  const st = audit.createAuditState({ rounds: 2 });
  assert.strictEqual(st.canReturn(), true);
  assert.strictEqual(st.useRound(), 1);
  assert.strictEqual(st.canReturn(), true);
  assert.strictEqual(st.useRound(), 2);
  assert.strictEqual(st.canReturn(), false);
  assert.strictEqual(st.round(), 2);
  assert.strictEqual(audit.createAuditState({ rounds: 0 }).canReturn(), false);
});

test('audit state: problems in each branch', () => {
  const st = audit.createAuditState({ rounds: 2 });
  const items = [
    { id: 'A1', rule: 'Rule one', status: 'violated' },
    { id: 'A2', rule: 'Rule two', status: 'holds' },
  ];
  st.setItems(items);
  assert.deepStrictEqual(st.problems(0), ['not done (audit A1): Rule one']);
  assert.deepStrictEqual(st.problems(1), ['audit: the changes were not checked against the list']);
  st.record({ violated: [{ item: items[0], note: 'x' }], unanswered: ['A2'] }, 1);
  assert.strictEqual(st.reviewedAt(), 1);
  assert.deepStrictEqual(st.problems(1), ['not done (audit A1): Rule one', 'not confirmed (audit A2): Rule two']);
  assert.strictEqual(st.note(1), 'Not verified by the audit: not done: Rule one.\nnot confirmed: Rule two.');
  assert.strictEqual(st.note(1, 'Russian'), 'Сверка с заданием: не выполнено: Rule one.\nне подтверждено: Rule two.');
  st.record({ violated: [], unanswered: [] }, 2);
  assert.deepStrictEqual(st.problems(2), []);
  assert.strictEqual(st.note(2), '');
  assert.deepStrictEqual(st.items().map((i) => i.id), ['A1', 'A2']);
});

test('audit state: a failed audit sticks; a failed check clears on the next good record', () => {
  const st = audit.createAuditState({ rounds: 2 });
  st.setItems([]);
  st.fail('no answer');
  st.record({ violated: [], unanswered: [] }, 0);
  assert.deepStrictEqual(st.problems(0), ['audit: no answer']);

  const st2 = audit.createAuditState({ rounds: 2 });
  st2.setItems([]);
  st2.fail('check broke', 3);
  assert.strictEqual(st2.reviewedAt(), 3);
  assert.deepStrictEqual(st2.problems(3), ['audit: check broke']);
  st2.record({ violated: [], unanswered: [] }, 3);
  assert.deepStrictEqual(st2.problems(3), []);
});

test('agent plan: pinned audit points survive set() and come first in the block', () => {
  const plan = createPlan();
  assert.strictEqual(plan.has(), false);
  assert.strictEqual(plan.block(), '');
  plan.pin(['Rule one must hold', 'Rule two must hold']);
  assert.strictEqual(plan.has(), true);
  assert.strictEqual(plan.block().startsWith('Audit points (fix each or show that it holds):\n- Rule one must hold\n- Rule two must hold'), true);
  assert.strictEqual(plan.set(['step a', 'step b', 'step c']).ok, true);
  assert.ok(plan.block().startsWith('Audit points (fix each or show that it holds):'));
  assert.ok(plan.block().includes('Plan:\n1. [pending] step a'));
  assert.strictEqual(plan.allDone(), false);
});

test('skip(reason): the not-checked point carries the reason until the next record', () => {
  const st = audit.createAuditState({ rounds: 2 });
  st.setItems([{ id: 'A1', rule: 'firstOf returns the first item.', status: 'holds' }]);
  assert.deepStrictEqual(st.problems(3), ['audit: the changes were not checked against the list']);
  st.skip('the step budget is used');
  assert.deepStrictEqual(st.problems(3), ['audit: the changes were not checked against the list: the step budget is used']);
  st.record({ violated: [], unanswered: [] }, 3);
  assert.deepStrictEqual(st.problems(3), []);
});

test('a rule about the report is told from a rule about the code', () => {
  const { isReportRule, createAuditState: state } = require('../src/main/audit');
  assert.ok(isReportRule({ doc_file: 'task', rule: 'В конце нужно кратко написать причину и проверки', quote: '' }));
  assert.ok(isReportRule({ doc_file: 'task', rule: 'At the end, state what could not be checked', quote: '' }));
  assert.ok(!isReportRule({ doc_file: 'task', rule: 'Write the report file zvit.md for the client', quote: '' }));
  assert.ok(!isReportRule({ doc_file: 'README.md', rule: 'At the end write the total', quote: '' }));
  const st = state({ rounds: 1 });
  st.setItems([{ id: 'A1', rule: 'At the end write the cause', doc_file: 'task', quote: 'q', status: 'missing' }]);
  assert.deepStrictEqual(st.problems(0), [], 'not judged before there is a report');
});
