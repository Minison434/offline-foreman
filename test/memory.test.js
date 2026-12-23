const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMemory, stems, similarity } = require('../src/main/memory');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mem-'));
function mem(over = {}) {
  const dir = tmp();
  const settings = { ...defaults(), ...over };
  return { m: createMemory({ dir, getSettings: () => settings }), dir, settings };
}

test('stems meet across word forms, similarity spots repeats', () => {
  assert.ok(stems('договору про оренду').includes(stems('договор')[0]));
  assert.ok(similarity('Use Riverpod for state', 'We use riverpod for the state') >= 0.8);
  assert.ok(similarity('Use Riverpod for state', 'Database is PostgreSQL') < 0.3);
});

test('notes: add, duplicate refused, edit, delete, secrets hidden', () => {
  const { m } = mem();
  const a = m.addNote({ kind: 'decision', text: 'State management is Riverpod, not Bloc.', tags: ['State', 'riverpod'] });
  assert.strictEqual(a.kind, 'decision');
  assert.deepStrictEqual(a.tags, ['state', 'riverpod']);
  assert.strictEqual(m.addNote({ text: 'state management is riverpod not bloc' }), null);
  assert.strictEqual(m.addNote({ text: '   ' }), null);
  const s = m.addNote({ kind: 'fact', text: 'API key is sk-abcdefghijklmnopqrstuvwxyz1234 for staging' });
  assert.ok(!s.text.includes('sk-abcdefghijklmnopqrstuvwxyz1234'));
  assert.strictEqual(m.updateNote(a.id, { text: 'State is Riverpod 3.', kind: 'fact' }).kind, 'fact');
  assert.strictEqual(m.removeNote(a.id), true);
  assert.strictEqual(m.loadNotes().length, 1);
  assert.strictEqual(m.removeNote('nope'), false);
});

test('search: matches by words and tags, newest wins ties, preferences always come along, budget respected', () => {
  const { m } = mem();
  m.addNote({ kind: 'decision', text: 'Payments are stored in the orders table.', tags: ['database'] });
  m.addNote({ kind: 'fact', text: 'Login screen uses go_router redirect.', tags: ['navigation'] });
  m.addNote({ kind: 'preference', text: 'Always answer in Ukrainian.', tags: [] });
  const hits = m.search('where are the payments stored in the database?');
  assert.strictEqual(hits[0].text.startsWith('Payments'), true);
  assert.ok(hits.some((n) => n.kind === 'preference')); // standing rule
  assert.ok(!hits.some((n) => n.text.startsWith('Login')));
  assert.deepStrictEqual(m.search('zzzz qqqq').map((n) => n.kind), ['preference']);
  const tiny = m.search('payments database', { budgetChars: 10 });
  assert.strictEqual(tiny.length, 0);
});

test('tasks: lifecycle and prompt text', () => {
  const { m } = mem();
  const t = m.addTask({ title: 'Parse dates', role: 'coder' });
  assert.strictEqual(t.status, 'active');
  const done = m.updateTask(t.id, { status: 'done', summary: 'verified, 2 attempts', verified: true });
  assert.deepStrictEqual([done.status, done.verified, Boolean(done.doneAt)], ['done', true, true]);
  m.addTask({ title: 'Write docs' });
  const ctx = m.contextFor('anything');
  assert.match(ctx.text, /- active: Write docs/);
  assert.match(ctx.text, /- done: Parse dates \(verified, 2 attempts\)/);
  assert.strictEqual(m.removeTask(t.id), true);
});

test('projects keep their memory apart', () => {
  const dir = tmp();
  const settings = { ...defaults(), currentProject: 'alpha' };
  const m = createMemory({ dir, getSettings: () => settings });
  m.addNote({ text: 'Alpha uses PostgreSQL.' });
  settings.currentProject = 'beta';
  assert.strictEqual(m.loadNotes().length, 0);
  settings.currentProject = 'Bad Name!';
  assert.strictEqual(m.project(), 'default'); // unsafe names fall back
  settings.currentProject = 'alpha';
  assert.strictEqual(m.loadNotes().length, 1);
  assert.deepStrictEqual(m.projects().includes('alpha'), true);
});

test('memory off gives an empty context and no chat log', () => {
  const { m, dir } = mem({ memoryEnabled: false });
  m.addNote({ text: 'Something worth keeping.' });
  assert.deepStrictEqual(m.contextFor('keeping'), { text: '', notes: [] });
  m.logEvent('c1', 'user', 'hi');
  assert.ok(!fs.existsSync(path.join(dir, 'default', 'chats')));
});

test('chat log: written with secrets hidden, listed, read back, honours the setting, pruned by age', () => {
  const { m, dir, settings } = mem();
  const id = m.newChatId();
  m.logEvent(id, 'user', 'my token is sk-abcdefghijklmnopqrstuvwxyz1234 please remember');
  m.logEvent(id, 'manager', 'ok', { ready: false });
  const rows = m.readChat(id);
  assert.strictEqual(rows.length, 2);
  assert.ok(!rows[0].text.includes('sk-abcdefghijklmnopqrstuvwxyz1234'));
  assert.deepStrictEqual(m.listChats().map((c) => [c.id, c.messages]), [[id, 2]]);
  assert.strictEqual(m.readChat('../../x').length, 0);
  settings.saveChatHistory = false;
  m.logEvent(id, 'user', 'not saved');
  assert.strictEqual(m.readChat(id).length, 2);
  // pruning: make the file old
  const file = path.join(dir, 'default', 'chats', `${id}.jsonl`);
  const old = new Date(Date.now() - 100 * 86400000);
  fs.utimesSync(file, old, old);
  assert.strictEqual(m.prune(0), 0);
  assert.strictEqual(m.prune(90), 1);
  assert.strictEqual(m.listChats().length, 0);
});

const { createEngine } = require('../src/main/engine');
const { parseScribe, scribeMessages, summaryMessages } = require('../src/main/scribe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const taskObj = { title: 'Parse dates', role: 'coder', goal: 'Parse dd.mm.yyyy', inputs: [], constraints: ['Dart'], acceptance: ['returns DateTime'], output_format: 'code', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [] };

function engineWithMemory(over = {}, replies = {}) {
  const dir = tmp();
  const settings = { ...defaults(), gpuLock: false, reviewEnabled: false, allowTestRun: false, ...over };
  const memory = createMemory({ dir, getSettings: () => settings });
  const seen = [];
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: tmp(),
    memory,
    chat: async (req) => {
      seen.push(req);
      const f = req.format;
      if (f && f.required && f.required.includes('notes')) return { content: replies.scribe || JSON.stringify({ notes: [{ kind: 'decision', text: 'Dates are parsed with a custom function, not intl.', tags: ['dates', 'parsing'] }] }) };
      if (f && f.properties && f.properties.reply) return { content: JSON.stringify({ reply: 'ok', ready: true, task: taskObj }) };
      if (req.messages[0].content.startsWith('You compress')) return { content: 'SUMMARY-TEXT about dates' };
      return { content: 'result text' };
    },
  });
  return { eng, memory, seen, settings };
}

test('scribe helpers: only valid notes, at most three; messages carry the work', () => {
  const four = JSON.stringify({ notes: [1, 2, 3, 4].map((i) => ({ kind: 'fact', text: 'n' + i, tags: ['a'] })).concat([{ kind: 'fact', text: ' ', tags: [] }]) });
  assert.strictEqual(parseScribe(four).length, 3);
  assert.deepStrictEqual(parseScribe('nope'), []);
  assert.match(scribeMessages({ request: 'REQ', task: taskObj, content: 'RESULT', verified: true, problems: [] })[1].content, /REQ[\s\S]*Parse dates[\s\S]*RESULT/);
  assert.match(summaryMessages('OLD', [{ role: 'user', content: 'hello' }])[1].content, /PREVIOUS SUMMARY:\nOLD[\s\S]*PERSON: hello/);
});

test('engine: matching notes and tasks reach the manager prompt and are reported back', async () => {
  const { eng, memory, seen } = engineWithMemory();
  memory.addNote({ kind: 'decision', text: 'Payments are stored in the orders table.', tags: ['database'] });
  memory.addTask({ title: 'Earlier task' });
  const r = await eng.send('Where are the payments stored?');
  assert.match(seen[0].messages[0].content, /Notes from earlier work[\s\S]*Payments are stored in the orders table/);
  assert.match(seen[0].messages[0].content, /- active: Earlier task/);
  assert.strictEqual(r.notesUsed[0].text.startsWith('Payments'), true);
  // the limit is the server's (null when no server answers), never a constant
  assert.ok(r.context.used > 0 && (r.context.max === null || r.context.max > 0));
});

test('engine: memory off adds nothing to the prompt and keeps no log', async () => {
  const { eng, memory, seen } = engineWithMemory({ memoryEnabled: false });
  memory.addNote({ text: 'Payments are stored in the orders table.' });
  await eng.send('Where are the payments stored?');
  assert.doesNotMatch(seen[0].messages[0].content, /Notes from earlier work/);
  assert.strictEqual(memory.listChats().length, 0);
});

test('engine: a run records the task, logs the chat and the scribe adds a note', async () => {
  const { eng, memory } = engineWithMemory();
  await eng.send('Please parse dates like 24.10.2026');
  const events = [];
  await eng.run(taskObj, (e) => events.push(e));
  await sleep(50); // the scribe runs after the result is delivered
  const tasks = memory.loadTasks();
  assert.deepStrictEqual([tasks.length, tasks[0].status, tasks[0].title], [1, 'done', 'Parse dates']);
  assert.match(tasks[0].summary, /attempt/);
  assert.ok(memory.loadNotes().some((n) => n.text.startsWith('Dates are parsed') && n.source === eng.chatId));
  const log = memory.readChat(eng.chatId).map((r) => r.role);
  assert.deepStrictEqual(log, ['user', 'manager', 'task', 'result']);
});

test('engine: a failed run is recorded as failed', async () => {
  const dir = tmp();
  const settings = { ...defaults(), gpuLock: false, reviewEnabled: false, maxFixAttempts: 1 };
  const memory = createMemory({ dir, getSettings: () => settings });
  const eng = createEngine({ getSettings: () => settings, dataDir: tmp(), memory, chat: async () => { throw new Error('model is gone'); } });
  await eng.run(taskObj, () => {});
  assert.deepStrictEqual(memory.loadTasks().map((t) => [t.status, t.summary]), [['failed', 'model is gone']]);
});

test('engine: a long chat is folded into a summary, the history stays short, a new chat starts fresh', async () => {
  const { eng, seen } = engineWithMemory();
  for (let i = 0; i < 9; i += 1) await eng.send('message number ' + i + ' about dates');
  await sleep(100);
  const managerCalls = seen.filter((r) => r.format && r.format.properties && r.format.properties.reply);
  const last = managerCalls.at(-1);
  assert.ok(last.messages.length <= 12, 'history is bounded: ' + last.messages.length);
  await eng.send('one more');
  assert.match(seen.filter((r) => r.format && r.format.properties && r.format.properties.reply).at(-1).messages[0].content, /Earlier in this chat \(summary\):\nSUMMARY-TEXT about dates/);
  const before = eng.chatId;
  eng.reset();
  assert.notStrictEqual(eng.chatId, before);
  await eng.send('fresh start');
  assert.doesNotMatch(seen.filter((r) => r.format && r.format.properties && r.format.properties.reply).at(-1).messages[0].content, /Earlier in this chat/);
});

test('engine: "remember this" in plain conversation reaches the notes without a task', async () => {
  const { eng, memory } = engineWithMemory({}, { scribe: JSON.stringify({ notes: [{ kind: 'preference', text: 'The person wants Riverpod for state.', tags: ['state'] }] }) });
  await eng.send('Remember: we use Riverpod for state management');
  await sleep(60);
  assert.ok(memory.loadNotes().some((n) => n.text.includes('Riverpod')));
  const before = memory.loadNotes().length;
  await eng.send('Just a normal question without that word');
  await sleep(60);
  assert.strictEqual(memory.loadNotes().length, before);
});

const mem0 = mem;
test('a damaged line does not hide a chat, and a chat can be deleted', () => {
  const { m: mem, dir } = mem0();
  mem.logEvent('c1', 'user', 'hello');
  fs.appendFileSync(path.join(dir, 'default', 'chats', 'c1.jsonl'), '{broken\n');
  mem.logEvent('c1', 'manager', 'hi');
  assert.strictEqual(mem.readChat('c1').length, 2);
  assert.strictEqual(mem.listChats()[0].first, 'hello');
  assert.strictEqual(mem.removeChat('c1'), true);
  assert.strictEqual(mem.listChats().length, 0);
  assert.strictEqual(mem.removeChat('../x'), false);
});

test('a mission chat (no user line) is named after its goal from the result meta task', () => {
  const { m } = mem();
  m.logEvent('mis1', 'result', 'Report of the mission', { task: 'mission: Исправь ошибку' });
  m.logEvent('usr1', 'user', 'Привет');
  const byId = Object.fromEntries(m.listChats().map((c) => [c.id, c]));
  assert.strictEqual(byId.mis1.title, 'Исправь ошибку');
  assert.strictEqual(byId.mis1.first, 'Исправь ошибку');
  assert.strictEqual(byId.usr1.first, 'Привет');
});
