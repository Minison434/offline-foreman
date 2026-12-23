const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseManagerReply, makeManagerSchema, MANAGER_SYSTEM } = require('../src/main/manager');
const { createEngine } = require('../src/main/engine');
const { createMemory } = require('../src/main/memory');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
const task = { title: 'Step 1', role: 'general', goal: 'Do step 1', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: 'none', reply_language: '', source: '', subtasks: [], analysis: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('manager answer carries more_steps; the schema asks for it; the prompt explains plans', () => {
  assert.strictEqual(parseManagerReply(JSON.stringify({ reply: 'ok', ready: true, more_steps: true, task })).more, true);
  assert.strictEqual(parseManagerReply(JSON.stringify({ reply: 'ok', ready: true, more_steps: false, task })).more, false);
  assert.strictEqual(parseManagerReply(JSON.stringify({ reply: 'q', ready: false, more_steps: true, task })).more, false); // no task, no steps
  assert.ok(makeManagerSchema([]).required.includes('more_steps'));
  assert.match(MANAGER_SYSTEM, /NEXT step of that plan/);
  assert.match(MANAGER_SYSTEM, /operator for opening programs/);
});

function engine(managerReplies, extra = {}) {
  const seen = [];
  let m = 0;
  const settings = { ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: false, ...extra };
  const memory = createMemory({ dir: tmp(), getSettings: () => settings });
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: tmp(),
    memory,
    chat: async (req) => {
      seen.push(req);
      if (req.format && req.format.properties && req.format.properties.reply) {
        const r = managerReplies[Math.min(m++, managerReplies.length - 1)];
        return { content: JSON.stringify({ reply: r.reply || 'ok', ready: r.ready !== false, more_steps: Boolean(r.more), task: { ...task, ...(r.task || {}) } }) };
      }
      return { content: 'PLAN: 1) set up the browser tool 2) build the search 3) read pages' };
    },
  });
  return { eng, seen };
}

test('the result of a finished task reaches the manager, so "carry out the plan" has a plan to carry out', async () => {
  const { eng, seen } = engine([{ reply: 'planning', task: { title: 'Write the plan' } }, { reply: 'step 1', more: true, task: { title: 'Set up the browser tool' } }]);
  await eng.send('Make a plan for a browser tool');
  await eng.run({ ...task, title: 'Write the plan' }, () => {});
  const r = await eng.send('Carry out the plan');
  const managerCall = seen.filter((x) => x.format && x.format.properties && x.format.properties.reply).at(-1);
  const texts = managerCall.messages.map((x) => x.content).join('\n');
  assert.match(texts, /\[Task "Write the plan" finished/);
  assert.match(texts, /PLAN: 1\) set up the browser tool/);
  assert.strictEqual(r.more, true);
});

test('a failed task is also told to the manager', async () => {
  const settings = { ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: false, maxFixAttempts: 1 };
  const seen = [];
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: tmp(),
    chat: async (req) => {
      seen.push(req);
      if (req.format && req.format.properties && req.format.properties.reply) return { content: JSON.stringify({ reply: 'ok', ready: true, more_steps: false, task }) };
      throw new Error('model is gone');
    },
  });
  await eng.send('do it');
  await eng.run(task, () => {});
  await eng.send('what happened?');
  const call = seen.filter((x) => x.format && x.format.properties && x.format.properties.reply).at(-1);
  assert.match(call.messages.map((x) => x.content).join('\n'), /\[Task "Step 1" failed: model is gone/);
});

test('an automatic step is not logged as the person\'s message and keeps their language', async () => {
  const { eng } = engine([{ reply: 'first', more: true }, { reply: 'second' }]);
  const memoryDir = tmp();
  const settings = { ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: false };
  const memory = createMemory({ dir: memoryDir, getSettings: () => settings });
  const e2 = createEngine({
    getSettings: () => settings,
    dataDir: tmp(),
    memory,
    chat: async (req) => (req.format && req.format.properties && req.format.properties.reply ? { content: JSON.stringify({ reply: 'ok', ready: true, more_steps: false, task: { ...task, reply_language: 'English' } }) } : { content: 'x' }),
  });
  void eng;
  const first = await e2.send('Сделай план и выполняй по порядку');
  assert.strictEqual(first.task.reply_language, 'Russian');
  const auto = await e2.send('Continue the plan: do the next step now.', { auto: true });
  assert.strictEqual(auto.task.reply_language, 'Russian'); // detected from the person's own message, not from the automatic text
  const users = memory.readChat(e2.chatId).filter((r) => r.role === 'user');
  assert.strictEqual(users.length, 1);
});

test('a saved chat can be taken up again: its log becomes the history', async () => {
  const { eng, seen } = engine([{ reply: 'ok' }]);
  const rows = [
    { role: 'user', text: 'Make a plan for X' },
    { role: 'manager', text: 'planning' },
    { role: 'task', text: 'goal', title: 'Plan' },
    { role: 'result', text: 'PLAN: A then B', task: 'Plan' },
  ];
  assert.deepStrictEqual(eng.resume('20260101000000-abc', rows), { ok: true, messages: 3 });
  assert.strictEqual(eng.chatId, '20260101000000-abc');
  await eng.send('Carry it out');
  const call = seen.filter((x) => x.format && x.format.properties && x.format.properties.reply).at(-1);
  const texts = call.messages.map((x) => x.content).join('\n');
  assert.match(texts, /Make a plan for X/);
  assert.match(texts, /PLAN: A then B/);
});

test('suggestions from the manager: at most three, plain, with a label and a message', () => {
  const sug = [{ label: 'Run the plan', message: 'Carry out the plan' }, { label: '', message: 'x' }, { label: 'No message', message: '' }, { label: 'A'.repeat(80), message: 'B'.repeat(900) }, { label: 'Third', message: 'three' }, { label: 'Fourth', message: 'four' }];
  const r = parseManagerReply(JSON.stringify({ reply: 'ok', ready: false, more_steps: false, suggestions: sug, task }));
  assert.strictEqual(r.suggestions.length, 3);
  assert.strictEqual(r.suggestions[0].label, 'Run the plan');
  assert.ok(r.suggestions.every((x) => x.label.length <= 30 && x.message.length <= 400));
  assert.deepStrictEqual(parseManagerReply(JSON.stringify({ reply: 'ok', ready: false, suggestions: 'nope', task })).suggestions, []);
  assert.ok(makeManagerSchema([]).required.includes('suggestions'));
  assert.match(MANAGER_SYSTEM, /"suggestions": 0 to 3 replies/);
});

test('a placeholder task ("none") is no task: the manager only wanted to answer', () => {
  for (const bad of [{ title: 'none', goal: 'Answer the question' }, { title: 'Answer', goal: 'N/A' }, { title: 'Нет', goal: 'Ответить на вопрос' }, { title: 'x', goal: 'null.' }]) {
    const r = parseManagerReply(JSON.stringify({ reply: 'The answer is 42', ready: true, more_steps: false, suggestions: [], task: { ...task, ...bad } }));
    assert.deepStrictEqual([r.ready, r.task], [false, null], JSON.stringify(bad));
    assert.strictEqual(r.reply, 'The answer is 42');
  }
  assert.strictEqual(parseManagerReply(JSON.stringify({ reply: 'ok', ready: true, task: { ...task, title: 'Nothing works yet', goal: 'Find out why nothing works' } })).ready, true);
  assert.match(MANAGER_SYSTEM, /Never fill the task fields with placeholders/);
});

test('an automatic plan step is worded in the person\'s language', async () => {
  const seen = [];
  const settings = { ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: false };
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: tmp(),
    chat: async (req) => { seen.push(req); return { content: JSON.stringify({ reply: 'ok', ready: false, more_steps: false, suggestions: [], task }) }; },
  });
  await eng.send('Составь план и выполняй его по порядку');
  await eng.send('anything', { auto: true });
  const call = seen.at(-1);
  assert.strictEqual(call.messages.at(-1).content, 'Продолжай план: сделай следующий шаг сейчас.');
  const uk = createEngine({ getSettings: () => settings, dataDir: tmp(), chat: async (req) => { seen.push(req); return { content: JSON.stringify({ reply: 'ok', ready: false, more_steps: false, suggestions: [], task }) }; } });
  await uk.send('Склади план, будь ласка, і виконуй за порядком');
  await uk.send('anything', { auto: true });
  assert.strictEqual(seen.at(-1).messages.at(-1).content, 'Продовжуй план: зроби наступний крок зараз.');
});

test('the manager is told in which language to write its reply, suggestions and task title', async () => {
  const seen = [];
  const settings = { ...defaults(), gpuLock: false, reviewEnabled: false, criticEnabled: false };
  const eng = createEngine({ getSettings: () => settings, dataDir: tmp(), chat: async (req) => { seen.push(req); return { content: JSON.stringify({ reply: 'ok', ready: false, more_steps: false, suggestions: [], task }) }; } });
  await eng.send('Объясни, как работает хеш-таблица');
  assert.match(seen.at(-1).messages[0].content, /The person writes in Russian\. Write "reply"/);
  await eng.send('Explain how a hash table works');
  assert.match(seen.at(-1).messages[0].content, /The person writes in English\./);
  await eng.send('1234 5678');
  assert.doesNotMatch(seen.at(-1).messages[0].content, /The person writes in/);
});

test('the critic is told to write its verdict in the language of the person', () => {
  const { criticMessages } = require('../src/main/critic');
  const m = criticMessages({ request: 'Сделай план', task: { title: 't', goal: 'g' }, result: 'r', facts: '', language: 'Russian' });
  assert.match(m[0].content, /The person writes in Russian/);
});

test('the manager plan steps are cleaned: a checklist needs two or more short steps', () => {
  const { parseManagerReply } = require('../src/main/manager');
  const r = (steps) => parseManagerReply(JSON.stringify({ reply: 'ok', ready: false, more_steps: false, plan_steps: steps, suggestions: [], task: {} })).steps;
  assert.deepStrictEqual(r(['a', ' b ', '', 3]), ['a', 'b']);
  assert.deepStrictEqual(r(['only one']), []);
  assert.deepStrictEqual(r(undefined), []);
  assert.strictEqual(r(Array.from({ length: 12 }, (_, i) => 'step ' + i)).length, 8);
});

test('the run reports what it is doing: queue, writing, reviewing', async () => {
  const phases = [];
  const settings = { ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: false, reviewEnabled: true };
  const eng = createEngine({ getSettings: () => settings, dataDir: tmp(), chat: async (req) => (req.format && req.format.properties && req.format.properties.verdict ? { content: '{"verdict":"ok","issues":[]}' } : { content: 'text' }) });
  await eng.run({ ...task, language: 'none', tests: '' }, (e) => { if (e.type === 'phase') phases.push(e.key); });
  assert.deepStrictEqual(phases, ['queue', 'write', 'review']);
});
