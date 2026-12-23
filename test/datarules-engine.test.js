// rules for working with data tables, and the date columns the answer did not use.
// The engine is scripted; the project is real. The rules message is a user message after the task message.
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
const { createDataRules, RULES_PREFIX, codeRequest, parseTable, readTable, dateLags } = require('../src/main/datarules');

const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;
const deps = { runArgv: (o) => runcmd.runArgv({ ...o, env: { ...childEnv, ...(o.env || {}) } }) };
const TASK = { title: 'T', role: 'agent', goal: 'Look at the data.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const GOAL = 'Look at the data and tell me: shall we switch off the reminder letters?';
const SMALL = 32768;
// two date columns with differences that are not constant: the facts line is made for it
const DATES_CSV = 'placed,shipped\n2026-03-01,2026-03-03\n2026-03-02,2026-03-03\n2026-03-03,2026-03-07\n2026-03-04,2026-03-05\n2026-03-05,2026-03-06\n2026-03-06,2026-03-06\n2026-03-07,2026-03-12\n2026-03-08,2026-03-09\n2026-03-09,2026-03-12\n2026-03-10,2026-03-11\n';
const DAY = 86400000;
const BASE = Date.UTC(2026, 2, 1);
const pad2 = (n) => String(n).padStart(2, '0');
/** day number (ms) to DD.MM.YYYY */
const dmy = (ms) => { const d = new Date(ms); return `${pad2(d.getUTCDate())}.${pad2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`; };
/** table from text, parsed the way the module reads files */
function tableFrom(files, rel) {
  const root = project(files);
  return readTable(path.join(root, rel), rel);
}
const ORDERS = 'order_id,created_at,amount,status\n1,2024-01-05,100,paid\n2,2024-01-09,250,open\n3,2024-02-11,80,paid\n4,2024-02-14,300,paid\n5,2024-03-02,120,open\n';
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const write = (p, content) => call('ws_write', { path: p, content, overwrite: true });
const say = (text) => ({ content: text });
const sysOf = (req) => String((req.messages && req.messages[0] && req.messages[0].content) || '');
const rulesOf = (req) => req.messages.filter((m) => m.role === 'user' && String(m.content).startsWith(RULES_PREFIX));

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datarules-proj-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const settingsOf = (extra = {}) => ({
  ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', llamaContextTokens: 131072,
  agentMaxSteps: 40, agentSelfReview: false, agentAudit: true, agentGate: false, agentAcceptance: false, traceTurns: false, allowFileRead: true,
  allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowShell: true, allowWorkspaceCommand: true, workspaceTestCommand: '', agentStableTail: false, ...extra,
});

/** The scripted agent: script[k] answers the k-th agent request (a request with tools); then a plain answer. */
async function runData({ root, script = [], goal = GOAL, language = 'Russian', settings = {} }) {
  const getSettings = () => settingsOf(settings);
  const workspace = createWorkspace({ getSettings, deps, checkpointDir: tmp('datarules-cp-') });
  workspace.setRootOverride(root);
  let k = 0;
  const events = [];
  const reqs = [];
  let summaries = 0;
  const eng = createEngine({
    workspace, getSettings, dataDir: tmp('datarules-data-'),
    chat: async (req) => {
      const sys = sysOf(req);
      if (sys.startsWith(audit.AUDIT_SYSTEM) || sys.startsWith(audit.REVIEW_SYSTEM)) return { content: JSON.stringify({ items: [] }) };
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (!req.tools) {
        summaries += 1;
        return { content: 'Summary.' };
      }
      reqs.push(JSON.parse(JSON.stringify(req)));
      const next = script[k] || say('Report: done.');
      k += 1;
      const n = Math.ceil(JSON.stringify(req.messages).length / 3);
      return { ...next, stats: { promptTokens: n, evalTokens: 10 } };
    },
  });
  await eng.run({ ...TASK, goal, reply_language: language }, (e) => events.push(e));
  return {
    reqs,
    summaries,
    done: events.find((e) => e.type === 'done'),
    nudges: events.filter((e) => e.type === 'nudge' && e.kind === 'datarules'),
  };
}

test('active: a folder of 3 tables and a letter file gives the rules once in the first agent request', async () => {
  const root = project({ 'orders.csv': ORDERS, 'returns.csv': 'id,date\n1,2024-01-01\n2,2024-01-02\n', 'letters.csv': 'id,sent\n1,yes\n2,no\n', 'letter.md': 'Reminder letters.\n' });
  const r = await runData({ root, script: [say('Done.')] });
  assert.ok(r.reqs.length >= 1);
  const found = rulesOf(r.reqs[0]);
  assert.strictEqual(found.length, 1);
  assert.match(found[0].content, /hypothesis/);
  assert.ok(found[0].content.length <= 900 + RULES_PREFIX.length + 1);
});

test('not active: code in the project, a csv only in test/fixtures, a fix task: no rules, no nudge', async () => {
  const root = project({ 'src/a.js': 'module.exports = 1;\n', 'src/b.js': 'module.exports = 2;\n', 'test/fixtures/x.csv': ORDERS });
  const on = await runData({ root, goal: 'почини парсер csv', language: 'Russian', settings: { agentAudit: true }, script: [say('Done.')] });
  const off = await runData({ root, goal: 'почини парсер csv', language: 'Russian', settings: { agentAudit: false }, script: [say('Done.')] });
  for (const r of [on, off]) {
    assert.strictEqual(r.nudges.length, 0);
    assert.strictEqual(r.reqs.reduce((x, q) => x + rulesOf(q).length, 0), 0);
  }
  assert.strictEqual(on.reqs.length, off.reqs.length);
});

test('the rules are a separate user message after the system and the task message', async () => {
  const root = project({ 'orders.csv': ORDERS, 'returns.csv': 'id,date\n1,2024-01-01\n' });
  const withRules = await runData({ root, script: [say('Done.')] });
  const without = await runData({ root, settings: { agentAudit: false }, script: [say('Done.')] });
  const a = withRules.reqs[0].messages;
  const b = without.reqs[0].messages;
  assert.strictEqual(a[0].content, b[0].content);
  assert.strictEqual(a[1].content, b[1].content);
  assert.strictEqual(rulesOf(without.reqs[0]).length, 0);
  assert.strictEqual(a.indexOf(rulesOf(withRules.reqs[0])[0]), 2);
});

test('after compaction the rules message is still there exactly once', async () => {
  const files = { 'orders.csv': ORDERS, 'dates.csv': DATES_CSV };
  for (let i = 0; i < 40; i += 1) files[`notes/big${i}.txt`] = `${String(i).padStart(4, '0')} ${'abc def '.repeat(500)}`;
  const root = project(files);
  const script = [];
  for (let i = 0; i < 40; i += 1) script.push(call('ws_read', { path: `notes/big${i}.txt` }));
  const r = await runData({ root, script, settings: { llamaContextTokens: SMALL } });
  assert.ok(r.summaries > 0, 'the small window must condense at least once');
  const last = rulesOf(r.reqs[r.reqs.length - 1]);
  assert.strictEqual(last.length, 1);
  // the facts are in that one message, exactly once
  assert.strictEqual(last[0].content.split('Facts about time between date columns').length - 1, 1);
});

test('an unused date column: exactly one nudge, dates first, with an example value', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const r = await runData({ root, script: [say('Orders: 5 cases, 3 paid.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
  const text = r.nudges[0].text;
  assert.match(text, /These columns of the data were not used/);
  assert.match(text, /orders\.csv: created_at \(e\.g\. 2024-01-05\)/);
  assert.match(text, /orders\.csv: amount \(e\.g\. 100\)/);
  assert.ok(text.indexOf('created_at') < text.indexOf('amount'));
  assert.ok(!text.includes('order_id'));
});

test('a date used in a python script (df[\'Дата\'] and r["Дата"]): no nudge', async () => {
  const root = project({ 'sales.csv': 'id,Дата\n1,2024-01-05\n2,2024-01-09\n' });
  const code = "import csv\nfor r in csv.DictReader(open('sales.csv')):\n    print(r[\"Дата\"])\ndf['Дата'].min()\n";
  const r = await runData({ root, script: [write('check.py', code), say('Sales: 2 cases.')] });
  assert.strictEqual(r.nudges.length, 0);
});

test('a date used in a js script (r.date and r[\'Дата\']): no nudge', async () => {
  const root = project({ 'visits.csv': 'id,date\n1,2024-01-05\n2,2024-01-09\n' });
  const r = await runData({ root, script: [write('check.js', "rows.map((r) => r.date);\n"), say('Visits: 2 cases.')] });
  assert.strictEqual(r.nudges.length, 0);
});

test('access by number (row[3] in a script): the table is silent, no nudge', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const r = await runData({ root, script: [write('parse.js', 'const v = row[3];\n'), say('Orders: 5 cases.')] });
  assert.strictEqual(r.nudges.length, 0);
});

test('access by number (cut -f4 orders.csv in a command): no nudge', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const r = await runData({ root, script: [call('ws_run', { command: 'cut -f4 orders.csv' }), say('Orders: 5 cases.')] });
  assert.strictEqual(r.nudges.length, 0);
});

test('the final answer explains the date column: no nudge', async () => {
  const root = project({ 'visits.csv': 'id,created_at\n1,2024-01-05\n2,2024-01-09\n3,2024-02-11\n' });
  const r = await runData({ root, script: [say('Visits: 3 cases, the created_at column is the only date.')] });
  assert.strictEqual(r.nudges.length, 0);
});

test('a constant column and a unique id column: no nudge for them', async () => {
  const root = project({ 'calls.csv': 'id,created_at,channel\n1,2024-01-05,email\n2,2024-01-09,email\n3,2024-02-11,email\n' });
  const r = await runData({ root, script: [say('Calls: 3 cases, dates in created_at.')] });
  assert.strictEqual(r.nudges.length, 0);
});

test('a unique id column is not listed in the nudge', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const r = await runData({ root, script: [say('Orders: 5 cases.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
  assert.ok(!r.nudges[0].text.includes('order_id'));
});

test('after the nudge the date is still unused: report line in done, Russian and English', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const ru = await runData({ root, language: 'Russian', script: [say('Orders: 5 cases.'), say('Five cases, no trend.')] });
  assert.match(ru.done.content, /Столбцы с датами не учтены в разборе: orders\.csv: created_at\./);
  const en = await runData({ root, language: 'English', script: [say('Orders: 5 cases.'), say('Five cases, no trend.')] });
  assert.match(en.done.content, /Date columns not used in the analysis: orders\.csv: created_at\./);
});

test('delimiter ; with BOM and quoted fields works: the date column is listed', async () => {
  const text = '\uFEFF"order_id";"created at";"note"\n"1";"2024-01-05";"a, b"\n"2";"2024-01-09";"c"\n"3";"2024-02-11";"d, e"\n';
  const root = project({ 'orders.csv': text });
  const r = await runData({ root, script: [say('Orders: 3 cases.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /orders\.csv: created at \(e\.g\. 2024-01-05\)/);
});

test('a broken file (unterminated quote): no rules, no nudge', async () => {
  const root = project({ 'orders.csv': 'order_id,created_at\n1,"2024-01-05\n2,2024-01-09\n' });
  const r = await runData({ root, script: [say('Orders: 2 cases.'), say('Done.')] });
  assert.strictEqual(r.reqs.reduce((x, q) => x + rulesOf(q).length, 0), 0);
  assert.strictEqual(r.nudges.length, 0);
});

test('headers with other case and extra spaces match; the answer names them: no nudge', async () => {
  const root = project({ 'visits.csv': '  Created   AT  ,id\n2024-01-05,1\n2024-01-09,2\n2024-02-11,3\n' });
  const r = await runData({ root, script: [say('Visits: 3 cases, created at is in January and February.')] });
  assert.strictEqual(r.nudges.length, 0);
});

test('unit: codeRequest tells a fix or a code change from a report', () => {
  assert.strictEqual(codeRequest('почини парсер csv'), true);
  assert.strictEqual(codeRequest('Напиши отчёт по заказам'), false);
  assert.strictEqual(codeRequest('write a report'), false);
  assert.strictEqual(codeRequest('Add a test for orders'), true);
  assert.strictEqual(codeRequest('shall we switch off the reminder letters?'), false);
});

test('unit: parseTable keeps quoted newlines and "" escapes', () => {
  const rows = parseTable('a,b\n"x ""y""","line\nnext"\n', ',');
  assert.deepStrictEqual(rows, [['a', 'b'], ['x "y"', 'line\nnext']]);
  assert.strictEqual(parseTable('a,"b\n', ','), null);
});

test('unit: start_date does not count as the date header; the module is inert when the root fails', () => {
  const root = project({ 'visits.csv': 'id,date\n1,2024-01-05\n2,2024-01-09\n' });
  const dr = createDataRules({ root: () => root, taskText: () => GOAL, priorFiles: [] });
  assert.match(dr.askBack([], 'start_date is used here'), /visits\.csv: date \(e\.g\. 2024-01-05\)/);
  const bad = createDataRules({ root: () => { throw new Error('no root'); }, taskText: () => GOAL });
  assert.strictEqual(bad.rules(), '');
  assert.strictEqual(bad.askBack([], ''), '');
  assert.strictEqual(bad.report('x', 'Russian', []), '');
});

// review fixes: each test fails before the fix

test('a table is named by its file name with extension: "the orders" does not name orders.csv', async () => {
  const root = project({ 'a.js': 'module.exports = 1;\n', 'b.js': 'module.exports = 2;\n', 'orders.csv': ORDERS });
  const off = await runData({ root, goal: 'Look at the orders.', script: [say('Done.')] });
  const on = await runData({ root, goal: 'Look at orders.csv.', script: [say('Done.')] });
  assert.strictEqual(rulesOf(off.reqs[0]).length, 0);
  assert.strictEqual(rulesOf(on.reqs[0]).length, 1);
});

test('the delimiter comes from the first line: a ; file with see,"abc in a field is read', async () => {
  const root = project({ 'visits.csv': 'id;comment;date\n1;see,"abc;2024-01-05\n2;ok;2024-01-09\n3;fine;2024-02-11\n' });
  const r = await runData({ root, script: [say('Visits: 3 cases.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /visits\.csv: date \(e\.g\. 2024-01-05\)/);
});

test('unit: 1 or 2 digit day and month are dates: 2026-3-5, 5.3.2026, 5/3/26', () => {
  const root = project({ 'visits.csv': 'id,ymd,dmy,short\n1,2026-3-5,5.3.2026,5/3/26\n2,2026-3-6,6.3.2026,6/3/26\n3,2026-3-9,9.3.2026,9/3/26\n' });
  const dr = createDataRules({ root: () => root, taskText: () => GOAL, priorFiles: [] });
  dr.askBack([], '');
  const rep = dr.report('x', 'English', []);
  assert.match(rep, /visits\.csv: ymd/);
  assert.match(rep, /visits\.csv: dmy/);
  assert.match(rep, /visits\.csv: short/);
});

test('unit: "app" is a whole word in codeRequest: appointments is not code', () => {
  assert.strictEqual(codeRequest('Add the appointments count to the report'), false);
  assert.strictEqual(codeRequest('Write an app for the orders'), true);
});

test('an id-like column is an id only as a word or camel Id: paid and valid are not ids', async () => {
  const root = project({ 'payments.csv': 'paid,valid,orderId\n10,1.5,A1\n20,2.5,A2\n30,3.5,A3\n' });
  const r = await runData({ root, script: [say('Payments: 3 cases.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /payments\.csv: paid \(e\.g\. 10\)/);
  assert.match(r.nudges[0].text, /payments\.csv: valid \(e\.g\. 1\.5\)/);
  assert.ok(!r.nudges[0].text.includes('orderId'));
});

test('access by number in a split or csv.reader script (p[3], p[2]): the table is silent', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const a = await runData({ root, script: [write('total.py', "p = line.strip().split(',')\ntotal += float(p[3])\n"), say('Orders: 5 cases.')] });
  const b = await runData({ root, script: [write('rows.py', 'import csv\nfor p in csv.reader(f):\n    print(p[2])\n'), say('Orders: 5 cases.')] });
  assert.strictEqual(a.nudges.length, 0);
  assert.strictEqual(b.nudges.length, 0);
});

test('a report with markdown [text][1] and x[1] is prose: the date nudge still happens', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const r = await runData({ root, script: [write('report.md', 'Orders: see [notes][1] and x[1], 5 cases.\n'), say('Orders: 5 cases.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
});

// facts about the time between date columns, script tasks, the header line

test('dateLags: exact numbers for DD.MM.YYYY dates with empty later dates', () => {
  const rows = [
    ['01.03.2026', '03.03.2026'],
    ['02.03.2026', '05.03.2026'],
    ['03.03.2026', '04.03.2026'],
    ['04.03.2026', ''],
    ['05.03.2026', '09.03.2026'],
    ['06.03.2026', '06.03.2026'],
    ['07.03.2026', '10.03.2026'],
    ['08.03.2026', ''],
    ['09.03.2026', '12.03.2026'],
    ['10.03.2026', '11.03.2026'],
  ];
  // diffs of the 8 rows with both dates: 2 3 1 4 0 3 3 1 -> median 2.5, p90 4 (nearest rank), max 4
  // latest ordered 10.03.2026; from 06.03 on (last - 4 days): 5 rows, 1 of them with shipped empty (08.03)
  const text = `order;ordered;shipped;amount\n${rows.map((r, i) => [i + 1, r[0], r[1], 10 + i].join(';')).join('\n')}\n`;
  const t = tableFrom({ 'orders.csv': text }, 'orders.csv');
  assert.deepStrictEqual(dateLags([t]), [{ file: 'orders.csv', from: 'ordered', to: 'shipped', pairs: 8, median: 2.5, p90: 4, max: 4, lastFrom: '2026-03-10', recent: 5, recentEmpty: 1 }]);
});

test('dateLags: a constant difference (start and end of a period) gives no line', () => {
  const rows = [];
  for (let i = 0; i < 10; i += 1) rows.push(`${dmy(BASE + i * DAY)};${dmy(BASE + (i + 7) * DAY)}`);
  const t = tableFrom({ 'periods.csv': `start;end\n${rows.join('\n')}\n` }, 'periods.csv');
  assert.deepStrictEqual(dateLags([t]), []);
});

test('dateLags: fewer than 8 rows with both dates give no line', () => {
  const rows = [];
  for (let i = 0; i < 7; i += 1) rows.push(`${dmy(BASE + i * DAY)},${dmy(BASE + (i + 1 + (i % 3)) * DAY)}`);
  const t = tableFrom({ 'few.csv': `a,b\n${rows.join('\n')}\n` }, 'few.csv');
  assert.deepStrictEqual(dateLags([t]), []);
});

test('dateLags: rows going both ways (no 90% majority) give no line', () => {
  const rows = [];
  for (let i = 0; i < 10; i += 1) rows.push(`${dmy(BASE + (10 + i) * DAY)},${dmy(BASE + (10 + i + (i % 2 === 0 ? 3 : -3)) * DAY)}`);
  const t = tableFrom({ 'both.csv': `a,b\n${rows.join('\n')}\n` }, 'both.csv');
  assert.deepStrictEqual(dateLags([t]), []);
});

test('dateLags: slash dates with no clear order (no part above 12) give no date column', () => {
  const rows = [];
  for (let i = 0; i < 10; i += 1) rows.push(`${1 + (i % 9)}/${2 + (i % 8)}/2026,${3 + (i % 7)}/${1 + (i % 10)}/2026`);
  const t = tableFrom({ 'slash.csv': `d1,d2\n${rows.join('\n')}\n` }, 'slash.csv');
  assert.deepStrictEqual(dateLags([t]), []);
});

test('the rules text is at most 2600 characters with many long columns', () => {
  const names = [0, 1, 2, 3].map((k) => `a_very_long_column_name_${'x'.repeat(50)}_${k}`);
  const rows = [];
  for (let i = 0; i < 12; i += 1) {
    const base = BASE + i * DAY;
    rows.push(names.map((_, k) => dmy(base + k * (1 + (i % 2)) * DAY)).join(','));
  }
  const root = project({ 'long.csv': `${names.join(',')}\n${rows.join('\n')}\n` });
  const text = createDataRules({ root: () => root, taskText: () => GOAL, priorFiles: [] }).rules();
  assert.ok(text.length <= 2600, `length ${text.length}`);
  assert.match(text, /Facts about time between date columns \(computed by the hub\):/);
  const lines = text.split('\n').filter((l) => l.includes(' rows with both'));
  assert.ok(lines.length >= 1 && lines.length < 6, `fact lines ${lines.length}`);
  assert.match(text, /The later event of the most recent rows may simply not have happened yet/);
});

test('a script task gives no rules: need + script word, script word + need, a missing code file name', () => {
  const root = project({ 'vygruzka.csv': ORDERS });
  const rulesFor = (task) => createDataRules({ root: () => root, taskText: () => task, priorFiles: [] }).rules();
  // both forms in one text
  assert.strictEqual(rulesFor('Нужен скрипт otchet.py, запуск python3 otchet.py vygruzka.csv, он создаёт otchet.md'), '');
  // need word, script word: only this
  assert.strictEqual(rulesFor('Нужна программа для разбора выгрузки'), '');
  assert.strictEqual(rulesFor('We need a tool to count the orders'), '');
  // script word, need word: only this
  assert.strictEqual(rulesFor('Скрипт нужен, чтобы считать заказы'), '');
  // a code file name that is not in the folder: only this
  assert.strictEqual(rulesFor('Запусти otchet.py по выгрузке vygruzka.csv'), '');
  // a report stays on
  assert.match(rulesFor('Разбери выгрузку и напиши отчёт'), /hypothesis/);
});

test('a 20000-row table with date columns: createDataRules and rules() take under 1 second', () => {
  const lines = ['order_id,ordered,shipped,closed,amount'];
  for (let i = 0; i < 20000; i += 1) {
    const o = BASE + (i % 300) * DAY;
    const closed = i % 4 === 0 ? '' : dmy(o + (2 + (i % 7)) * DAY);
    lines.push(`${i},${dmy(o)},${dmy(o + (1 + (i % 5)) * DAY)},${closed},${i % 90}`);
  }
  const root = project({ 'big.csv': `${lines.join('\n')}\n` });
  const c0 = process.cpuUsage(); // not the clock: other work on the machine must not fail it
  const text = createDataRules({ root: () => root, taskText: () => GOAL, priorFiles: [] }).rules();
  const cpu = process.cpuUsage(c0);
  const ms = (cpu.user + cpu.system) / 1000;
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.match(text, /big\.csv: ordered -> shipped/);
});

test('lines[0] of a split into lines is a header: access by names still gives the nudge', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const code = "lines = text.split('\\n')\nheader = lines[0].split(',')\nidx = header.index('amount')\n";
  const r = await runData({ root, script: [write('parse.py', code), say('Orders: 5 cases.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /orders\.csv: created_at/);
});

test('const [head, ...rest] = text.split(newline): the nudge still happens', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const code = "const [head, ...rest] = text.split('\\n');\nconst col = head.split(',').indexOf('amount');\n";
  const r = await runData({ root, script: [write('parse.js', code), say('Orders: 5 cases.'), say('Done.')] });
  assert.strictEqual(r.nudges.length, 1);
  assert.match(r.nudges[0].text, /orders\.csv: created_at/);
});

test('rows[0][3] after a split into lines: the table is silent, no nudge', async () => {
  const root = project({ 'orders.csv': ORDERS });
  const code = "const rows = text.split('\\n').map((l) => l.split(','));\nconst v = rows[0][3];\n";
  const r = await runData({ root, script: [write('parse.js', code), say('Orders: 5 cases.')] });
  assert.strictEqual(r.nudges.length, 0);
});
