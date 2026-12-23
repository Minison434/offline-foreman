'use strict';
// the manager gives no task, or retells it badly: the agent still gets the person's own words.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { detectLanguage, answerLanguageAsked, parseManagerReply, validateTask } = require('../src/main/manager');
const { statementOf, ownerMessage, cleanRetelling, capWords } = require('../src/main/taskwords');
const { strictReviewMessages, agentReviewMessages } = require('../src/main/agentreview');
const { holdsBack, contentQuestion, realQuestion, fileWorkOf } = require('../src/main/fileroute');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'words-'));
fs.writeFileSync(path.join(root, 'sales.csv'), 'month,total\n1,2\n');
fs.writeFileSync(path.join(root, 'app.js'), 'module.exports = 1;\n');
fs.writeFileSync(path.join(root, 'zametki.md'), '');

const RU = { reply: 'ok', ready: false, more_steps: false, plan_steps: [], suggestions: [] };
const spec = (over = {}) => ({ title: 'Report', role: 'agent', goal: 'Make it', inputs: [], constraints: [], acceptance: [], output_format: 'code', language: 'none', tests: '', skill: '', ...over });
const answer = (task, over = {}) => ({ ...RU, ready: Boolean(task), task: task || spec({ title: 'none', goal: 'none' }), ...over });

/** An engine whose model gives [answers] in turn (a string goes as it is, an Error is thrown); the requests are kept. */
function engineOf(answers, over = {}) {
  const settings = { ...defaults(), workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, ...over };
  const requests = [];
  const events = [];
  let i = 0;
  const workspace = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(os.tmpdir(), `words-cp-${process.pid}`) });
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'words-data-')),
    workspace,
    chat: async (req) => {
      requests.push(req);
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return { content: typeof a === 'string' ? a : JSON.stringify(a) };
    },
  });
  return { eng, requests, events, send: (text, o = {}) => eng.send(text, { emit: (e) => events.push(e), ...o }) };
}

test('no task from the manager: file work goes to the agent with the words as they are', async () => {
  const env = engineOf([answer(null, { reply: 'Пришлите содержимое файла sales.csv.' })]);
  const text = 'Посчитай по sales.csv выручку по месяцам';
  const r = await env.send(text);
  assert.deepEqual([r.ready, r.task.role, r.task.goal, r.task.owner_words, r.task.reply_language], [true, 'agent', text, text, 'Russian']);
  assert.equal(r.routed.from, 'no-task');
  assert.ok(env.events.some((e) => e.type === 'route' && e.from === 'no-task'));
  assert.ok(!/Пришлите/.test(r.reply));
});

test('no task: a real question, "not yet", talk and a plain question stay as they are', async () => {
  for (const [words, reply] of [
    ['Напиши объявление о наборе и сохрани его в файл', 'Какой кружок и для какого возраста?'],
    ['Пока не делай. Потом нужно будет исправить app.js', 'Хорошо.'],
    ['Давай обсудим, как переписать app.js', 'Давайте.'],
    ['Спасибо, app.js меня устраивает', 'Пожалуйста.'],
    ['Что такое package.json?', 'Это описание пакета.'],
    ['Придумай пять названий кофейни', 'Вот они.'],
  ]) {
    const r = await engineOf([answer(null, { reply })]).send(words);
    assert.equal(r.task, null, words);
    assert.equal(r.reply, reply);
  }
  assert.equal((await engineOf([answer(null)], { planOnly: true }).send('Исправь app.js')).task, null);
});

test('no task: a question about the content of a project file is read only work of the agent', async () => {
  const r = await engineOf([answer(null, { reply: 'Не вижу файл.' })]).send('что в файле sales.csv?');
  assert.deepEqual([r.task.role, r.task.read_only], ['agent', true]);
});

test('a bad answer is asked for once more, without the schema check of the server', async () => {
  const env = engineOf([new Error('llama HTTP 502: structured_output_failed: model did not return valid JSON'), '```json\n' + JSON.stringify(answer(spec({ goal: 'Fix app.js' }))) + '\n```']);
  const r = await env.send('Исправь app.js');
  assert.equal(r.task.role, 'agent');
  assert.equal(env.requests.length, 2);
  assert.equal(env.requests[1].checker, true);
});

test('two bad answers: file work still goes to the agent, other work gets a clear answer and no error', async () => {
  const bad = new Error('llama HTTP 502: model did not return valid JSON: Unterminated string');
  assert.equal((await engineOf([bad]).send('Исправь app.js')).task.role, 'agent');
  const r = await engineOf(['```json\n{"reply": "вот код ```']).send('Придумай название');
  assert.equal(r.error, undefined);
  assert.equal(r.task, null);
  assert.match(r.reply, /не читается/);
  assert.equal(parseManagerReply('Here it is:\n```json\n{"reply":"a","ready":false}\n```').reply, 'a');
});

test('the language of the answer follows the bulk of the words, not one word and not the quotes', () => {
  assert.equal(detectLanguage('Сделай страницу и напиши, что не сошлось. Кнопка «Записатися» и слово vidpovidi, її не меняй.'), 'Russian');
  assert.equal(detectLanguage('Зроби сторінку для автосервісу, тексти живою мовою'), 'Ukrainian');
  assert.equal(detectLanguage('порахуй суму в таблиці'), 'Ukrainian');
  assert.equal(answerLanguageAsked('Тексты для людей на украинском. В конце напиши мне по-русски, что не так.'), 'Russian');
  assert.equal(answerLanguageAsked('Тексты для людей на украинском.'), '');
});

const LONG = `Сделай страницу автосервиса.\n${'- обычное требование номер такое-то, тексты для людей на украинском\n'.repeat(90)}В конце напиши мне по-русски и положи заметки в clients/avto/zametki.md, автоответы на ДВА слова.`;

test('a long task of 6 KB reaches the agent and the checks with its last line', async () => {
  assert.ok(LONG.length > 6000);
  const env = engineOf([answer(spec({ title: 'Сторінка', goal: 'Зробити сторінку, нотатки в ametki.md', reply_language: 'Ukrainian' }))]);
  const r = await env.send(LONG);
  assert.equal(r.task.owner_words, LONG);
  assert.equal(r.task.reply_language, 'Russian');
  assert.ok(!r.task.goal.includes(' ametki.md') && r.task.goal.includes('zametki.md'), r.task.goal);
  const task = validateTask(r.task);
  assert.equal(task.owner_words, LONG);
  const tail = 'автоответы на ДВА слова';
  for (const text of [ownerMessage(task, 32768), statementOf(task, 32768),
    strictReviewMessages({ task, diff: 'x'.repeat(40000), window: 32768 })[1].content,
    agentReviewMessages({ task, files: [], window: 32768 })[1].content]) assert.ok(text.includes(tail));
  env.requests.length = 0;
  await env.eng.run(r.task, () => {}, new AbortController().signal);
  const agentAsk = env.requests.find((q) => q.messages.some((m) => m.role === 'user' && m.content.includes('THE PERSON\'S OWN WORDS')));
  assert.ok(agentAsk.messages.some((m) => m.content.includes(tail) && m.content.includes('believe these words')));
});

test('words larger than the window keep their start and their end', () => {
  const cut = capWords(`начало ${'слово '.repeat(30000)} конец`, 8192);
  assert.ok(cut.startsWith('начало') && cut.endsWith('конец') && cut.length < 20000);
});

test('follow-ups and answers reach the agent word for word, an earlier task does not', async () => {
  const env = engineOf([answer(null, { reply: 'Какой заголовок?' }), answer(spec()), answer(spec()), answer(spec())]);
  await env.send('Исправь app.js');
  const second = (await env.send('Заголовок «Ціни»')).task.owner_words;
  assert.ok(second.includes('Исправь app.js') && second.includes('Заголовок «Ціни»'));
  const third = (await env.send('и ещё добавь тест')).task.owner_words;
  assert.ok(third.includes('Исправь app.js') && third.includes('и ещё добавь тест'));
  const next = (await env.send('Напиши otchet.py по sales.csv')).task.owner_words;
  assert.equal(next, 'Напиши otchet.py по sales.csv');
});

test('the retelling gets the named file back and loses an invented one', () => {
  const t = cleanRetelling({ title: 'a', goal: 'write ametki.md and plan.docx, read sales.csv', inputs: [], constraints: [], acceptance: [] }, 'положи в zametki.md', root);
  assert.equal(t.goal, 'write zametki.md and a new file, read sales.csv');
});

test('the words of the classifiers', () => {
  assert.ok(holdsBack('пока ничего не делай') && holdsBack('what do you think about app.js') && !holdsBack('исправь app.js'));
  assert.ok(contentQuestion('сколько строк в app.js?') && !contentQuestion('как создать файл main.py?'));
  assert.ok(realQuestion('Какой у вас телефон?') && !realQuestion('Что в файле sales.csv? Пришлите содержимое.'));
  assert.ok(fileWorkOf({ words: 'Напиши объявление и сохрани его в файл', root }));
  assert.ok(fileWorkOf({ words: 'Напиши игру и положи в проект', root }));
});
