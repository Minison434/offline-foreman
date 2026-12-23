// (setting agentClaimsCheck): claims of new text for people against the sources. The model is a stub.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const claims = require('../src/main/claims');
const { findHardcoded } = require('../src/main/hardcode');
const { createFolderMark } = require('../src/main/claimfiles');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const SOURCE = 'Адреса: вул. Садова, 3.\nПрацюємо щодня з 9 до 19.\nУ неділю ми вихідні.\nСтрижка коштує 300 грн, оплата готівкою.\n';
const PAGE = 'Ми чекаємо на вас на вулиці Садовій.\nСтрижка у нас коштує 300 грн для всіх.\nПісля стрижки даруємо вам каву безкоштовно.\nМи працюємо щодня з 9 до 19 без вихідних.\n';
const OWNER = 'Зроби сторінку за відповідями з answers.txt, нічого не вигадуй.';

const item = (claim_quote, status, source_quote = '', source_quote2 = '') => ({ file: 'page.md', claim_quote, status, source_quote, source_quote2, note: 'n' });
const INVENTED = item('даруємо вам каву безкоштовно', 'no_source');
const CONFLICT = item('щодня з 9 до 19', 'conflict', 'Працюємо щодня з 9 до 19', 'У неділю ми вихідні');
const answer = (...items) => JSON.stringify({ items });

function make({ files = { 'answers.txt': SOURCE, 'page.md': PAGE }, replies, ownerText = OWNER, room = 20000, before = '' }) {
  const asked = [];
  const c = claims.createClaimsCheck({
    ownerText,
    read: (p) => files[p] || '',
    original: () => before,
    room: () => room,
    ask: async (req) => {
      asked.push(req);
      const r = replies[Math.min(asked.length - 1, replies.length - 1)];
      if (r instanceof Error) throw r;
      return r;
    },
  });
  const run = (n = 1, mayReturn = true, p = 'page.md') => c.check({ edits: Array.from({ length: n }, () => ({ path: p, id: 'x' })), readFiles: new Set(['answers.txt']), mayReturn });
  return { c, asked, run, files };
}

test('what is a text for people is read from the changed lines', () => {
  assert.ok(claims.textOfChange('page.md', '', PAGE));
  assert.ok(claims.textOfChange('clients/a/config.json', '{}', '{\n "text": "Гарантія шість місяців на всю нашу роботу в майстерні, оплата готівкою після огляду машини"\n}'));
  assert.ok(claims.textOfChange('content.js', '', 'export default {\n  text: "Гарантія шість місяців на всю роботу",\n};'));
  assert.ok(claims.textOfChange('index.html', '', '<p class="x">Гарантія шість місяців на всю роботу</p>'));
  assert.strictEqual(claims.textOfChange('src/a.js', '', "function f(a) {\n  if (!a) throw new Error('the value was not given here');\n  return a.map((x) => x + 1);\n}"), null);
  assert.strictEqual(claims.textOfChange('src/a.py', '', 'def f(a):\n    """Return the sum of all the items."""\n    return sum(a)\n'), null);
  assert.strictEqual(claims.textOfChange('a.css', '', '.a { color: red; }'), null);
  assert.strictEqual(claims.textOfChange('test/a.md', '', PAGE), null);
  assert.strictEqual(claims.textOfChange('page.md', PAGE, PAGE), null);
});

test('an invented claim goes back, with the file and the quote; the report follows the file', async () => {
  const t = make({ replies: [answer(INVENTED, item('Стрижка у нас коштує 300 грн', 'supported', 'Стрижка коштує 300 грн'))] });
  const r = await t.run(1);
  assert.match(r.back, /1\. page\.md: "даруємо вам каву безкоштовно" - not in the source/);
  assert.ok(!r.back.includes('300'));
  assert.match(t.asked[0].content, /answers\.txt \(named by the owner\)/);
  assert.match(t.asked[0].content, /ADDED TEXT:/);
  assert.match(t.c.report(), /даруємо вам каву/);
  t.files['page.md'] = 'Стрижка у нас коштує 300 грн для всіх.\nМи чекаємо на вас на вулиці Садовій, приходьте.\n';
  assert.strictEqual(t.c.report(), '');
});

test('invented quotes are dropped: of the text and of the sources', async () => {
  const t = make({ replies: [answer(item('доставка додому за годину', 'no_source'), item('даруємо вам каву безкоштовно', 'conflict', 'кава платна для всіх', 'кава безкоштовна для всіх'))] });
  const r = await t.run(1);
  assert.strictEqual(r.back, null);
  assert.strictEqual(r.event.dropped, 2);
  assert.strictEqual(t.c.report(), '');
});

test('quotes are compared without case, spaces, quote marks and markup', () => {
  assert.ok(claims.inTexts('«ДАРУЄМО  вам каву».', ['даруємо вам *каву*'], 6));
  assert.ok(!claims.inTexts('даруємо чай', ['даруємо каву'], 6));
});

test('a contradiction of the sources is reported with both quotes', async () => {
  const r = await make({ replies: [answer(CONFLICT)] }).run(1);
  assert.match(r.back, /contradict each other: "Працюємо щодня з 9 до 19" \/ "У неділю ми вихідні"/);
});

test('a text that says otherwise than the source: one real quote is enough, a made-up second one is not used', async () => {
  const r = await make({ replies: [answer(item('коштує 300 грн для всіх', 'differs', 'Стрижка коштує 300 грн'), item('щодня з 9 до 19', 'conflict', 'У неділю ми вихідні', 'такого рядка нема зовсім'))] }).run(1);
  assert.match(r.back, /not what the source says: "Стрижка коштує 300 грн"/);
  assert.match(r.back, /not what the source says: "У неділю ми вихідні"/);
  assert.ok(!r.back.includes('такого рядка'));
});

test('the same remark in several places is one point', async () => {
  const two = [item('щодня з 9 до 19', 'conflict', 'Працюємо щодня з 9 до 19', 'У неділю ми вихідні'), item('працюємо щодня з 9 до 19 без вихідних', 'conflict', 'Працюємо щодня з 9 до 19.', 'У неділю ми вихідні.'), item('без вихідних', 'conflict', 'У неділю ми вихідні', 'Працюємо щодня з 9 до 19')];
  const t = make({ replies: [answer(...two, INVENTED, { ...INVENTED, file: 'b.md' })] });
  const r = await t.run(1);
  assert.strictEqual(r.event.findings.length, 2);
  assert.ok(r.back.includes('2. ') && !r.back.includes('3. '));
  assert.strictEqual(t.c.report().split('\n').length, 3);
});

test('"supported" with a source quote that does not exist: the report only, five lines at most', async () => {
  const quotes = ['чекаємо на вас', 'вулиці Садовій', 'Стрижка у нас', '300 грн для всіх', 'даруємо вам каву', 'Ми працюємо', 'без вихідних'];
  const t = make({ replies: [answer(...quotes.map((q) => item(q, 'supported', 'такого в джерелі нема')))] });
  assert.strictEqual((await t.run(1)).back, null);
  const lines = t.c.report().split('\n');
  assert.strictEqual(lines.length, 5); // the head, three remarks, "and N more"
  assert.match(lines[1], /^- page\.md: "чекаємо на вас" - not confirmed by a source$/);
  assert.strictEqual(lines[4], 'and 2 more');
});

test('a file the owner named is a source whatever its extension', () => {
  const files = { 'prices.js': 'x', 'style.css': 'y', 'other.js': 'z' };
  const out = claims.sourceFiles({ ownerText: 'Візьми ціни з prices.js і style.css', readFiles: new Set(Object.keys(files)), changed: new Set(), read: (p) => files[p] || '' });
  assert.deepStrictEqual(out.map((f) => f.path), ['prices.js', 'style.css']);
});

test('a clean text: no message, no report line', async () => {
  const t = make({ replies: [answer(item('Стрижка у нас коштує 300 грн', 'supported', 'Стрижка коштує 300 грн'))] });
  const r = await t.run(1);
  assert.strictEqual(r.back, null);
  assert.deepStrictEqual(r.event.findings, []);
  assert.strictEqual(t.c.report(), '');
});

test('code only: the model is not called', async () => {
  const t = make({ files: { 'src/a.js': 'const x = 1;\nmodule.exports = (a) => a + x;\n' }, replies: [answer(INVENTED)] });
  assert.strictEqual((await t.run(1, true, 'src/a.js')).event, null);
  assert.strictEqual(t.asked.length, 0);
});

test('two rounds at most and a finding is not sent twice', async () => {
  const more = item('чекаємо на вас на вулиці', 'no_source');
  const last = item('коштує 300 грн для всіх', 'no_source');
  const t = make({ replies: [answer(INVENTED), answer(INVENTED, more), answer(last)] });
  assert.match((await t.run(1)).back, /каву/);
  t.files['page.md'] += 'Приходьте до нас уже цієї суботи зранку.\n';
  const second = (await t.run(2)).back;
  assert.ok(second.includes('чекаємо') && !second.includes('каву'));
  t.files['page.md'] += 'Приходьте також у наступну суботу ввечері.\n';
  assert.strictEqual((await t.run(3)).back, null);
  assert.strictEqual(t.asked.length, 2);
  assert.strictEqual(t.c.report().split('\n').length, 3);
});

test('a broken answer: an error event, no message', async () => {
  const r = await make({ replies: ['not json at all'] }).run(1);
  assert.strictEqual(r.back, null);
  assert.match(r.event.error, /could not be read/);
});

test('a big text: cut to the window; with cut sources "not in the source" is not claimed', async () => {
  const big = 'Ми дуже раді бачити вас у нашому салоні щодня.\n'.repeat(3000);
  const t = make({ files: { 'answers.txt': SOURCE, 'page.md': PAGE + big }, replies: [answer(INVENTED)], room: 3000 });
  const r = await t.run(1);
  assert.ok(t.asked[0].content.length < 30000);
  assert.strictEqual(r.event.partial, true);
  assert.match(r.back, /каву/); // the sources are whole, only the added text is cut
  const s = make({ files: { 'answers.txt': SOURCE + big, 'page.md': PAGE }, replies: [answer(INVENTED)], room: 3000 });
  assert.strictEqual((await s.run(1)).back, null);
  assert.match(s.c.report(), /^No sources found, the statements were not checked/);
});

test('with named sources another config that was read is not a source', () => {
  const files = { 'answers.txt': SOURCE, 'clients/other/config.json': '{"a":1}', 'notes.md': 'x y' };
  const out = claims.sourceFiles({ ownerText: OWNER, readFiles: new Set(Object.keys(files)), changed: new Set(), read: (p) => files[p] || '' });
  assert.deepStrictEqual(out.map((f) => [f.path, f.named]), [['answers.txt', true], ['notes.md', false]]);
});

test('the claims check is off by default', () => {
  assert.strictEqual(defaults().agentClaimsCheck, false);
});

test('the report speaks the language of the owner, the message to the agent stays English', async () => {
  const c = claims.createClaimsCheck({ ownerText: OWNER, read: (p) => ({ 'page.md': PAGE, 'answers.txt': SOURCE })[p] || '', original: () => '', room: () => 20000, language: () => 'Russian', ask: async (req) => { assert.match(req.system, /Write every "note" in Russian/); return answer(INVENTED); } });
  const r = await c.check({ edits: [{ path: 'page.md' }], readFiles: new Set(), mayReturn: true });
  assert.match(r.back, /not in the source materials/);
  assert.match(c.report(), /^Не подтверждено источниками[^\n]*\n- page\.md: "даруємо вам каву безкоштовно" - нет в исходных материалах$/);
});

test('a guess about a cause stated as a fact is a remark', async () => {
  const r = await make({ replies: [answer(item('Після стрижки даруємо вам каву', 'guess'))] }).run(1);
  assert.match(r.back, /a guess about a cause stated as a fact/);
  const hedged = await make({ files: { 'answers.txt': SOURCE, 'page.md': `${PAGE}Мабуть, саме тому людей у неділю більше.\n` }, replies: [answer(item('Мабуть, саме тому людей у неділю більше', 'guess'))] }).run(1);
  assert.strictEqual(hedged.back, null);
});

test('documents of the project are sources without a ws_read, never one the run changed', () => {
  const files = { 'fakty.md': 'x', 'page.md': PAGE, 'a.json': '{}', 'big.js': 'x' };
  const out = claims.sourceFiles({ ownerText: 'Зроби текст за списком фактів', readFiles: new Set(), documents: Object.keys(files), changed: new Set(['page.md']), read: (p) => files[p] || '' });
  assert.deepStrictEqual(out.map((f) => f.path), ['fakty.md', 'a.json']);
});

test('no source at all: "not in the source" is not claimed, one line says so', async () => {
  const t = make({ files: { 'page.md': PAGE }, replies: [answer(INVENTED)] });
  const r = await t.run(1);
  assert.strictEqual(r.back, null);
  assert.strictEqual(r.event.unchecked, true);
  assert.strictEqual(t.c.report(), 'No sources found, the statements were not checked against them.');
});

test('almost everything "not in the source": the agent is not sent back, the event says so', async () => {
  const words = PAGE.split(/[ \n]+/);
  const many = Array.from({ length: 8 }, (_, i) => item(words.slice(i * 3, i * 3 + 3).join(' '), 'no_source'));
  const t = make({ replies: [answer(...many)] });
  const r = await t.run(1);
  assert.deepStrictEqual([r.back, r.event.suspect, t.c.report()], [null, true, '']);
});

test('the order of the sources: named, opened or named by a command, the rest', () => {
  const files = { 'facts.md': 'a', 'brief.txt': 'b', 'prices.json': '{}', 'notes.md': 'c', 'package.json': '{}' };
  const out = claims.sourceFiles({ ownerText: 'Дивись brief.txt', readFiles: new Set(), commands: ['cat notes.md'], documents: Object.keys(files), changed: new Set(), read: (p) => files[p] || '' });
  assert.deepStrictEqual(out.map((f) => f.path), ['brief.txt', 'notes.md', 'facts.md']);
  const free = claims.sourceFiles({ ownerText: 'Зроби сторінку', readFiles: new Set(), documents: Object.keys(files), changed: new Set(), read: (p) => files[p] || '' });
  assert.deepStrictEqual(free.map((f) => f.path), Object.keys(files).filter((p) => p !== 'package.json'));
});

test('no answer with reasoning: one more call without it', async () => {
  const t = make({ replies: ['I have thought about this long enough', answer(INVENTED)] });
  assert.match((await t.run(1)).back, /каву/);
  assert.deepStrictEqual(t.asked.map((a) => Boolean(a.noThink)), [false, true]);
});

test('a text written by a command is checked and the script is named as the thing to fix', async () => {
  const files = { 'answers.txt': SOURCE, 'client.md': PAGE, 'out.csv': PAGE };
  const c = claims.createClaimsCheck({ ownerText: OWNER, read: (p) => files[p] || '', original: () => '', room: () => 20000, documents: () => ['answers.txt'],
    outputs: () => [{ path: 'client.md', before: '' }, { path: 'out.csv', before: '' }], ask: async () => answer({ ...INVENTED, file: 'client.md' }) });
  const r = await c.check({ edits: [], readFiles: new Set(), mayReturn: true });
  assert.deepStrictEqual(r.event.files, ['client.md']);
  assert.match(r.back, /fixed in the script/);
});

// ---- values written into a script (no model) ----
const CSV = 'Дата;Кампания;Расход;Клики;Заявки\n2026-12-01;Шкафы | Львов;878,83;98;67\n2026-12-02;Шкафы | Львов;943,36;105;71\n2026-12-03;Шкафы | Львов;910,70;101;75\n';
const SCRIPT = (body) => `import csv\nMIN_CLICKS = 30\nYEAR = 2026\n${body}\nrows = list(csv.reader(open('v.csv')))\nopen('client.md', 'w').write(TEXT)\n`;
const hard = (body, ownerText = '') => findHardcoded({ scripts: [{ path: 'r.py', text: SCRIPT(body) }], data: [{ path: 'v.csv', text: CSV }], ownerText });

test('numbers and names of the data written into a script are found with the line and the name', () => {
  const [h] = hard('TEXT = """Було 98-105 кліків і 67 заявок на день."""');
  assert.deepStrictEqual([h.file, h.line, h.name, h.data], ['r.py', 4, 'TEXT', ['v.csv']]);
  assert.deepStrictEqual(h.values, ['98', '105', '67']);
  assert.deepStrictEqual(hard("TEXT = 'x'\nif name == 'Шкафы | Львов': pass")[0].values, ['Шкафы | Львов']);
  assert.strictEqual(hard('TEXT = "x"\nspend = [878.83, 943.36, 910.70]').length, 1);
});

test('thresholds, years, days, percents, comments, docstrings and the owner\'s constants are not values of the data', () => {
  assert.deepStrictEqual(hard('TEXT = "Тижні 1-7 і 8-14 грудня 2026, поріг 30 кліків, 98% і 105 %"'), []);
  assert.deepStrictEqual(hard('# 98 105 67 75\nTEXT = "x"\ndef f():\n    """Example: 98 105 67 75"""'), []);
  assert.deepStrictEqual(hard('TEXT = "Ліміти: 98, 105 і 67"', 'Ліміти 98, 105 та 67 мої.'), []);
  assert.deepStrictEqual(findHardcoded({ scripts: [{ path: 'r.py', text: 'TEXT = "98 105 67"\nprint(TEXT)\n' }], data: [{ path: 'v.csv', text: CSV }], ownerText: '' }), []);
});

test('the script remark goes back once, even with no text to check, and stays in the report while it holds', async () => {
  const files = { 'v.csv': CSV, 'r.py': SCRIPT('TEXT = "98 105 67"') };
  let asked = 0;
  const c = claims.createClaimsCheck({ ownerText: '', read: (p) => files[p] || '', original: () => '', room: () => 20000, documents: () => ['v.csv'], ask: async () => { asked += 1; return answer(); } });
  const edits = [{ path: 'r.py' }];
  const r = await c.check({ edits, readFiles: new Set(), mayReturn: true });
  assert.match(r.back, /r\.py:4 \(TEXT\) - values written into the script, from v\.csv: 98, 105, 67/);
  assert.strictEqual((await c.check({ edits, readFiles: new Set(), mayReturn: true })).back, null);
  assert.strictEqual(asked, 0);
  assert.match(c.report(), /values written into the script, from v\.csv/);
  files['r.py'] = SCRIPT('TEXT = build(rows)');
  assert.strictEqual(c.report(), '');
});

test('the folder mark sees what was written and what changed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-mark-'));
  fs.writeFileSync(path.join(root, 'old.md'), 'a');
  fs.writeFileSync(path.join(root, 'same.md'), 'b');
  const mark = createFolderMark(root);
  fs.writeFileSync(path.join(root, 'old.md'), 'c');
  fs.writeFileSync(path.join(root, 'new.md'), 'd');
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'x.html'), 'e');
  assert.deepStrictEqual(mark.changed().sort((a, b) => a.path.localeCompare(b.path)), [{ path: 'new.md', before: '' }, { path: 'old.md', before: 'a' }]);
  assert.deepStrictEqual(mark.documents().sort(), ['old.md', 'same.md']);
});

// ---- the engine ----
async function runEngine({ replies, claimReply = answer(INVENTED), settings = {}, run = false }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claims-proj-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-data-'));
  fs.writeFileSync(path.join(root, 'answers.txt'), SOURCE);
  const cfg = {
    ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentFallbackModel: '', agentAcceptance: false, agentGate: false,
    agentSelfReview: false, agentStrictReview: false, agentSkillChecklists: false, llamaContextTokens: 32768,
    workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, agentClaimsCheck: true, ...settings,
  };
  const workspace = createWorkspace({ getSettings: () => cfg, checkpointDir: path.join(data, 'checkpoints'), deps: { confirmEdit: async () => true, ...(run ? { runCommand: async () => { require('child_process').execFileSync(process.execPath, ['gen.js'], { cwd: root }); return { ok: true, code: 0, output: '' }; } } : {}) } });
  if (run) workspace.setRunAll(true);
  const calls = { agent: [], claims: [] };
  const events = [];
  const eng = createEngine({
    workspace, getSettings: () => cfg, dataDir: data,
    chat: async (req) => {
      if (String(req.messages[0].content).startsWith(claims.CLAIMS_SYSTEM)) {
        calls.claims.push(req);
        if (claimReply instanceof Error) throw claimReply;
        return { content: claimReply };
      }
      calls.agent.push(req);
      const r = replies[Math.min(calls.agent.length - 1, replies.length - 1)];
      return { content: r.content || '', toolCalls: r.toolCalls || [] };
    },
  });
  const task = { title: 'Page', role: 'agent', goal: OWNER, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: OWNER, subtasks: [], analysis: false };
  await eng.run(task, (e) => events.push(e), undefined, {});
  return { calls, events, done: events.find((e) => e.type === 'done') };
}

const call = (name, args) => ({ function: { name, arguments: args } });
const WRITE = (p, content) => ({ toolCalls: [call('ws_write', { path: p, content })] });
const REPORT = { content: 'REPORT-TEXT' };

test('engine: the finding goes back to the agent, what stays is in the report', async () => {
  const { calls, events, done } = await runEngine({ replies: [WRITE('page.md', PAGE), REPORT] });
  assert.strictEqual(calls.claims.length, 1); // nothing changed after the message: no second call
  assert.strictEqual(events.filter((e) => e.type === 'nudge' && e.kind === 'claims').length, 1);
  assert.match(done.content, /REPORT-TEXT[\s\S]*Не підтверджено джерелами[\s\S]*каву/);
});

test('engine: a file written by a command is seen', async () => {
  const script = `require('fs').writeFileSync('client.md', ${JSON.stringify(PAGE)});\n`;
  const { calls, events } = await runEngine({ replies: [WRITE('gen.js', script), { toolCalls: [call('ws_run', { command: 'node gen.js' })] }, REPORT], claimReply: answer({ ...INVENTED, file: 'client.md' }), settings: { allowShell: true }, run: true });
  assert.ok(calls.claims.length >= 1);
  assert.ok(events.some((e) => e.type === 'claims' && e.files && e.files.includes('client.md')));
});

test('engine: a refusing server does not break the run', async () => {
  const { events, done } = await runEngine({ replies: [WRITE('page.md', PAGE), REPORT], claimReply: new Error('HTTP 500 refused') });
  assert.match(done.content, /REPORT-TEXT/);
  assert.ok(events.some((e) => e.type === 'claims' && /500/.test(e.error)));
});

test('engine: setting off or code only - no call', async () => {
  const off = await runEngine({ replies: [WRITE('page.md', PAGE), REPORT], settings: { agentClaimsCheck: false } });
  assert.strictEqual(off.calls.claims.length, 0);
  const code = await runEngine({ replies: [WRITE('a.js', 'module.exports = (x) => x + 1;\n'), REPORT] });
  assert.strictEqual(code.calls.claims.length, 0);
});

// ---- line numbers and quotes are checked by code; a count in the model's head is a recount request ----
const LOG = 'boot ok\nСервис мониторинга получил сигнал остановки: sensors[1]\nзапись сохранена на диск\nповтор через 30 секунд\n';
const LOGFILE = { path: 'sensors.log', text: LOG };
const DIFF = (claim_quote, note, source_quote = 'запись сохранена на диск', source_quote2 = '') => ({ file: 'page.md', claim_quote, status: 'differs', source_quote, source_quote2, note });
const checkOf = (items, sources = [LOGFILE]) => claims.verify(items, { texts: items.map((it) => ({ path: it.file, added: it.claim_quote, full: it.claim_quote })), ownerText: '', sources });

test('a note that is only about a right line number: dropped by code, counted in numbersOk', () => {
  const v = checkOf([DIFF('`запись сохранена на диск` (строка 3)', 'Номер строки 3 верно')]);
  assert.deepStrictEqual([v.findings.length, v.numbersOk, v.dropped], [0, 1, 0]);
  assert.deepStrictEqual(v.byCode.map((b) => b.reason), ['lines-ok: only quotes and line numbers']);
  const keep = checkOf([DIFF('`запись сохранена на диск` (строка 3)', 'Номер строки 3 верно'), DIFF('`повтор через 30 секунд` (строка 2)', 'Строка 9 неверно')]);
  assert.strictEqual(keep.numbersOk, 1);
  assert.strictEqual(keep.findings.length, 1);
});

test('a quote and its line number with no note: dropped', () => {
  const v = checkOf([DIFF('`запись сохранена на диск` (строка 3)', ''), DIFF('`запись сохранена на диск` (строка 2)', 'Строка 2 неверна')]);
  assert.strictEqual(v.numbersOk, 1);
  assert.strictEqual(v.findings.length, 1);
  assert.strictEqual(v.findings[0].status, 'differs');
});

test('a note about the meaning with a right line number stays: the note is kept, the other item is dropped', () => {
  const v = checkOf([DIFF('Запись сохранена на диск сразу: `запись сохранена на диск` (строка 3)', 'Запись на диск не значит, что данные в безопасности'), DIFF('`запись сохранена на диск` (строка 3)', 'Номер строки 3 верно')]);
  assert.strictEqual(v.numbersOk, 1);
  assert.strictEqual(v.findings.length, 1);
  assert.strictEqual(v.findings[0].note, 'Запись на диск не значит, что данные в безопасности');
});

test('a note that names a source number, a number in the source quote: the note stays', () => {
  const v = checkOf([DIFF('`запись сохранена на диск` (строка 3)', 'Номер строки 3 верно'), DIFF('Сервис (PID 40) получил сигнал: `Сервис мониторинга получил сигнал` (строка 2)', 'Источник говорит sensors[1], а не PID 40', 'Сервис мониторинга получил сигнал остановки: sensors[1]')]);
  assert.strictEqual(v.numbersOk, 1);
  assert.strictEqual(v.findings.length, 1);
  assert.strictEqual(v.findings[0].status, 'differs');
  assert.strictEqual(v.findings[0].note, 'Источник говорит sensors[1], а не PID 40');
});

test('a right line number in the note of a moved quote: the reason has the real line, the note does not', () => {
  const v = checkOf([DIFF('`повтор через 30 секунд` (строка 2)', 'Строка 9 неверно'), DIFF('`запись сохранена на диск` (строка 3)', 'Номер строки 3 верно')]);
  assert.strictEqual(v.numbersOk, 1);
  assert.strictEqual(v.findings.length, 1);
  assert.strictEqual(v.findings[0].note, 'line check by code: "повтор через 30 секунд" is on line 4 of sensors.log, not line 2');
  assert.deepStrictEqual(v.findings[0].sources, ['повтор через 30 секунд']);
});

test('a quote absent in the sources: the item is kept as it is', () => {
  const v = checkOf([DIFF('`квитанция за оплату` (строка 2)', 'Строка 2 неверна'), DIFF('`запись сохранена на диск` (строка 3)', 'Номер строки 3 верно')]);
  assert.strictEqual(v.numbersOk, 1);
  assert.strictEqual(v.findings.length, 1);
  assert.strictEqual(v.findings[0].note, 'Строка 2 неверна');
  assert.deepStrictEqual(v.findings[0].sources, ['запись сохранена на диск']);
});

test('two pairs in one claim and a range: both right, dropped; a short quote is plain text', () => {
  const twice = { path: 'twice.log', text: 'Сигнал остановки получен\nСигнал остановки получен, повторно\nконец\n' };
  const v = checkOf([DIFF('`Сервис мониторинга получил сигнал` (строка 2) и `запись сохранена на диск` (строка 3)', 'Строка 2 и строка 3 верно'),
    DIFF('`Сигнал остановки получен` (строки 1–2)', 'Строки 1–2 верно', 'Сигнал остановки получен', ''), DIFF('Сервис мониторинга получил сигнал: `Сервис мониторинга получил сигнал` (строка 2)', 'Строка 2 неверна: сигнал получен, но без имени сервиса')], [LOGFILE, twice]);
  assert.strictEqual(v.numbersOk, 2);
  assert.strictEqual(v.findings.length, 1);
  const shortQ = checkOf([DIFF('`запис` (строка 3): `запись сохранена на диск`', 'Номер строки 3 верно')]);
  assert.strictEqual(shortQ.numbersOk, 1); // `запис` is 5 letters: plain text, the claim is not only quotes but its note is about the line
});

test('a quote without a line number: dropped when the source has the quote', () => {
  const v = checkOf([DIFF('`Сервис мониторинга получил сигнал остановки`', 'Цитата верна', 'Сервис мониторинга получил сигнал остановки: sensors[1]'), DIFF('`запись сохранена на диск` (строка 3)', 'Номер строки 3 верно')]);
  assert.strictEqual(v.numbersOk, 2);
  assert.strictEqual(v.findings.length, 0);
});

test('a count in the head of the model: a recount request, not in the report, without the checker numbers', async () => {
  const v = checkOf([DIFF('Сервис мониторинга получил сигнал 3 раза: `Сервис мониторинга получил сигнал`', 'в журнале 95 ошибок', 'Сервис мониторинга получил сигнал остановки: sensors[1]')]);
  assert.deepStrictEqual(v.findings.map((f) => f.status), ['recount']);
  const groups = v.findings.map((f) => ({ status: f.status, sources: f.sources, note: f.note, places: [{ file: f.file, quote: f.quote }] }));
  const msg = claims.returnMessage(groups);
  assert.match(msg, /^The checker disputes a number \(or a line number\) in these places\./);
  assert.match(msg, /1\. page\.md: "Сервис мониторинга получил сигнал 3 раза: `Сервис мониторинга получил сигнал`" \(source: "Сервис мониторинга получил сигнал остановки: sensors\[1\]"\)/);
  assert.ok(!msg.includes('95'));
  const files = { 'answers.txt': SOURCE, 'page.md': PAGE };
  const c = claims.createClaimsCheck({ ownerText: OWNER, read: (p) => files[p] || '', original: () => '', room: () => 20000,
    ask: async () => answer({ ...item('Стрижка у нас коштує 300 грн для всіх', 'differs', 'Стрижка коштує 300 грн'), note: 'у джерелі 95 записів' }) });
  const r = await c.check({ edits: [{ path: 'page.md', id: 'x' }], readFiles: new Set(['answers.txt']), mayReturn: true });
  assert.match(r.back, /The checker disputes/);
  assert.ok(!r.back.includes('95'));
  assert.strictEqual(c.report(), '');
});

test('the same count again on the same place is not sent twice; a real finding on that place is a separate point', async () => {
  const count = { ...item('Стрижка у нас коштує 300 грн для всіх', 'differs', 'Стрижка коштує 300 грн'), note: 'у джерелі 95 записів' };
  const real = { ...item('Стрижка у нас коштує 300 грн для всіх', 'differs', 'Стрижка коштує 300 грн'), note: 'Ціна в джерелі інша' };
  const t = make({ replies: [answer(count, real), answer(count)] });
  const first = await t.run(1);
  assert.match(first.back, /The checker disputes/);
  assert.match(first.back, /not what the source says/);
  assert.match(t.c.report(), /^Не подтверждено|not what the source says: "Стрижка коштує 300 грн"/);
  assert.ok(!t.c.report().includes('95'));
  t.files['page.md'] += 'Приходьте до нас уже цієї суботи зранку.\n';
  assert.strictEqual((await t.run(2)).back, null);
});

test('a recount keeps what the note says and hides only the numbers of the checker', () => {
  const v = checkOf([DIFF('За місяць було 84 покупки з сайту', '84 це покупки з реклами, а з сайту 61; «з сайту» додано від себе')]);
  assert.deepStrictEqual(v.findings.map((f) => [f.status, f.note]), [['recount', '84 це покупки з реклами, а з сайту ?; «з сайту» додано від себе']]);
});

test('a number of the source quote in the note is a plain differs', () => {
  const src = [{ path: 'answers.txt', text: 'Стрижка коштує 250 грн, оплата готівкою.' }];
  const items = [DIFF('Стрижка у нас коштує 300 грн для всіх', 'У джерелі сказано 250 грн', 'Стрижка коштує 250 грн'), DIFF('`коштує 250 грн`', '', 'Стрижка коштує 250 грн')];
  const v = claims.verify(items, { texts: items.map((it) => ({ path: 'page.md', added: it.claim_quote, full: it.claim_quote })), ownerText: '', sources: src });
  assert.deepStrictEqual(v.findings.map((f) => [f.status, f.note]), [['differs', 'У джерелі сказано 250 грн']]);
  assert.strictEqual(v.numbersOk, 1);
});

test('the event counts the dropped by code: numbersOk; without it the event has no numbersOk', async () => {
  const r = await make({ replies: [answer(item('`коштує 300 грн`', 'differs', 'Стрижка коштує 300 грн'))] }).run(1);
  assert.strictEqual(r.back, null);
  assert.strictEqual(r.event.numbersOk, 1);
  const s = await make({ replies: [answer(INVENTED)] }).run(1);
  assert.strictEqual(s.event.numbersOk, undefined);
});

test('a note about an interval that names the wrong line: "интервал указан неверно" is a line note, dropped by code', () => {
  const LONG = { path: 'long.log', text: `${Array.from({ length: 237 }, (_, i) => `запись ${i}`).join('\n')}\nСигнал остановки получен\nСигнал остановки получен, повторно\n` };
  const v = checkOf([DIFF('`Сигнал остановки получен` (строка 239) сразу', 'Первое такое сообщение — строка 238, а не 239; интервал указан неверно.', 'Сигнал остановки получен')], [LONG]);
  assert.deepStrictEqual([v.findings.length, v.numbersOk], [0, 1]);
  assert.deepStrictEqual(v.byCode.map((b) => b.reason), ['lines-ok: the note is about line numbers only']);
});

test('"а не Y" with Y in the claim: the other numbers of the note are its own count, even if the claim has them too', () => {
  const v = checkOf([DIFF('По заявке 70 грн, а 55 имеют статус отказ', 'По таблице 70 строк с отказом, а не 55', 'запись сохранена на диск')]);
  assert.deepStrictEqual(v.findings.map((f) => f.status), ['recount']);
  assert.strictEqual(v.numbersOk, 0);
  const both = checkOf([DIFF('По заявке 70 грн, а 55 имеют статус отказ', 'По таблице 70 строк с отказом, а не 55 и 70', 'запись сохранена на диск')]);
  assert.deepStrictEqual(both.findings.map((f) => f.status), ['differs']);
});

test('"а не Y" with Y in the claim and X in the source: X is not the checker count, the item stays a plain differs', () => {
  const WAR = { path: 'warranty.txt', text: 'Гарантия 30 дней на все услуги\nвозврат в течение 5 дней\n' };
  const v = checkOf([DIFF('Гарантия 14 дней на 3 услуги', 'Гарантия 30 дней, а не 14, на все 3 услуги', 'гарантия 30 дней'), DIFF('`возврат в течение 5 дней` (строка 2)', 'Номер строки 2 верно', 'возврат в течение 5 дней')], [WAR]);
  assert.deepStrictEqual(v.findings.map((f) => f.status), ['differs']);
  assert.strictEqual(v.findings[0].note, 'Гарантия 30 дней, а не 14, на все 3 услуги');
  assert.strictEqual(v.numbersOk, 1);
});

test('a moved quote: the note goes to the judge whole; the reason keeps the real line and the end of a long note', () => {
  const tail = `${'слово '.repeat(40)}ХВОСТ-ОКОНЧАНИЕ.`;
  const v = checkOf([DIFF('`повтор через 30 секунд` (строка 2)', `Пояснение: ${tail}`)]);
  assert.deepStrictEqual(v.findings.map((f) => f.status), ['differs']);
  assert.ok(v.findings[0].note.length <= 400);
  assert.ok(v.findings[0].note.startsWith('line check by code: "повтор через 30 секунд" is on line 4 of sensors.log, not line 2'));
  assert.ok(v.findings[0].note.endsWith('ХВОСТ-ОКОНЧАНИЕ.'));
});
