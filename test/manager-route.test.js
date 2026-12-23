'use strict';
// with the project agent on, work on files goes to the agent, whatever text-only worker the manager chose.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileWorkOf, asAgentTask } = require('../src/main/fileroute');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { validateTask, MANAGER_SYSTEM } = require('../src/main/manager');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-'));
const put = (rel) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), 'x\n'); };
for (const f of ['vygruzka.csv', 'app.js', 'src/list.js', 'src/utils.py', 'README.md', 'docs/plan.md', 'notes.txt', 'config.json', 'Makefile', '.env', 'package.json']) put(f);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const AGENT = [
  // Russian
  'Файл лежит рядом: `vygruzka.csv`. Нужен скрипт `otchet.py`, он создаёт `otchet.md` и `otchet.json`.',
  'Посчитай суммы по vygruzka.csv',
  'Исправь ошибку в app.js',
  'Добавь функцию сортировки в list.js',
  'Перепиши README.md проще',
  'Создай файл hello.py с приветствием',
  'Напиши письмо клиенту и сохрани в файл letter.md',
  'Сделай отчёт report.html по продажам',
  'Запиши список покупок в buy.txt',
  'Можешь создать todo.md со списком дел?',
  'Почини тесты в папке src',
  'Что не так в app.js, исправь',
  'Напиши функцию суммы в новый файл sum.js',
  'Переведи notes.txt на английский',
  // Ukrainian
  'Файл лежить поруч: vygruzka.csv. Потрібен скрипт zvit.py.',
  'Виправ помилку в app.js',
  'Створи файл vitannya.txt з привітанням',
  'Напиши текст для клієнта і збережи у client.md',
  'Онови README.md',
  'Зроби звіт zvit.md',
  'Додай у src/ новий модуль',
  'Переклади docs/plan.md англійською',
  // English
  'data is in vygruzka.csv, make me a script that prints totals',
  'Fix the bug in app.js',
  'Add a sort function to src/list.js',
  'Create a file hello.py that prints hello',
  'Write the summary to summary.md',
  'Save the result as out.json',
  'Can you create CHANGELOG.md for the project?',
  'Refactor the src folder',
  'Summarize README.md',
  'Update the Makefile with a test target',
  'Write a script named backup.sh that copies logs',
  'I need report.md with the findings',
];
const AS_CHOSEN = [
  // Russian
  'Напиши функцию, которая переворачивает строку',
  'Напиши регулярку для проверки email',
  'Что такое package.json?',
  'Как прочитать config.json в python?',
  'Чем app.js отличается от app.ts?',
  'Напиши функцию, которая читает settings.yaml',
  'Расскажи, как работает node.js',
  'Напиши пост про Next.js и Vue.js',
  'Придумай текст письма на example.com',
  'Покажи в чате код для app.js, файлы не меняй',
  'Напиши скрипт прямо в чат, ничего не меняй в проекте: run.py',
  'Переведи фразу: добрый вечер',
  // Ukrainian
  'Напиши функцію, яка рахує голосні',
  'Що таке README.md?',
  'Покажи у чаті приклад, файли не чіпай: demo.py',
  'Напиши вірш про осінь',
  // English
  'Write a function that reverses a string',
  'Give me a regex for phone numbers',
  'How do I create a file main.py?',
  'What does app.js usually mean in node projects?',
  "Show the fixed app.js in the chat, don't change any files",
  'Explain Node.js streams to me',
  'Write a tweet about example.com',
  'Is *.log a good pattern for gitignore?',
  'Write a function that saves data to out.csv',
];

test('the table is large enough', () => assert.ok(AGENT.length + AS_CHOSEN.length >= 40));
for (const words of AGENT) test(`agent: ${words}`, () => assert.ok(fileWorkOf({ words, root }), words));
for (const words of AS_CHOSEN) test(`as chosen: ${words}`, () => assert.equal(fileWorkOf({ words, root }), null, words));

test('changing files switched off: an existing file is still the agent\'s to read, a new file is not', () => {
  assert.ok(fileWorkOf({ words: 'Summarize README.md', root, canEdit: false }));
  assert.equal(fileWorkOf({ words: 'Create a file hello.py', root, canEdit: false }), null);
});

test('pasted blocks and attached files are data, not the request', () => {
  assert.equal(fileWorkOf({ words: 'Объясни этот лог:\n```\nerror in app.js\n```', root }), null);
  assert.equal(fileWorkOf({ words: 'Посчитай строки в data.csv', root, attached: ['data.csv'] }), null);
});

const task = (over = {}) => ({ title: 'Report', role: 'coder', goal: 'Make the script', inputs: [], constraints: [], acceptance: [], output_format: 'code', language: 'python', tests: 'import solution', skill: '', reply_language: 'Russian', analysis: false, ...over });

test('the task of the agent has no coder tests', () => {
  const t = validateTask(asAgentTask(validateTask(task())));
  assert.deepEqual([t.role, t.language, t.tests], ['agent', 'none', '']);
});

test('the manager prompt says that coder and general do not read or write files', () => {
  assert.equal(MANAGER_SYSTEM.match(/It only answers in the chat: it cannot open, read, create or change any file/g).length, 2);
});

// ---- the engine: send() applies the check to the manager's answer ----
function engineOf(answers, over = {}) {
  const settings = { ...defaults(), workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, ...over };
  const events = [];
  let i = 0;
  const workspace = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(os.tmpdir(), `route-cp-${process.pid}`) });
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'route-data-')),
    workspace,
    chat: async () => ({ content: JSON.stringify(answers[Math.min(i++, answers.length - 1)]) }),
  });
  return { send: (text, o = {}) => eng.send(text, { emit: (e) => events.push(e), ...o }), events };
}
const reply = (t, over = {}) => ({ reply: 'ok', ready: Boolean(t), more_steps: false, plan_steps: [], suggestions: [], task: t || task({ title: 'none', goal: 'none' }), ...over });

test('send(): coder chosen for work on a project file becomes agent, with an event', async () => {
  const env = engineOf([reply(task())]);
  const r = await env.send('Файл лежит рядом: vygruzka.csv. Нужен скрипт otchet.py.');
  assert.equal(r.task.role, 'agent');
  assert.equal(r.routed.from, 'coder');
  assert.equal(r.task.owner_words, 'Файл лежит рядом: vygruzka.csv. Нужен скрипт otchet.py.');
  assert.ok(env.events.some((e) => e.type === 'route' && e.to === 'agent'));
});

test('send(): agent off, plan-only, operator and analysis stay as the manager said', async () => {
  const text = 'Исправь ошибку в app.js';
  assert.equal((await engineOf([reply(task())], { allowFileRead: false }).send(text)).task.role, 'coder');
  assert.equal((await engineOf([reply(task())], { planOnly: true }).send(text)).task, null);
  assert.equal((await engineOf([reply(task({ role: 'operator' }))]).send(text)).task.role, 'operator');
  assert.equal((await engineOf([reply(task({ role: 'general', analysis: true }))]).send('Посчитай сумму: 1; 2; 3\n4; 5\n6 из notes.txt')).task.role, 'general');
});

test('send(): the answer to a question of the manager and a go-ahead keep the file of the request', async () => {
  const env = engineOf([reply(null, { reply: 'По каким неделям?' }), reply(task())]);
  await env.send('Нужен отчёт по vygruzka.csv');
  assert.equal((await env.send('по двум неделям декабря')).task.role, 'agent');
  const other = engineOf([reply(null, { reply: 'Это формат таблиц.' }), reply(task())]);
  await other.send('Открой-ка vygruzka.csv и расскажи, что это');
  assert.equal((await other.send('Напиши функцию сложения')).task.role, 'coder');
});

test('send(): an automatic step of a plan is judged by the step itself', async () => {
  const env = engineOf([reply(task({ goal: 'Read vygruzka.csv and add up the spend' })), reply(task({ role: 'general', title: 'Names', goal: 'Suggest three names', language: 'none', tests: '' }))]);
  assert.equal((await env.send('Составь план и выполни по vygruzka.csv')).task.role, 'agent');
  assert.equal((await env.send('x', { auto: true })).task.role, 'general');
});
