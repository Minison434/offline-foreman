const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { splitText, estimateTokens } = require('../src/main/context');
const { validateTask, workerMessages } = require('../src/main/manager');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'long-'));
const task = { title: 't', role: 'general', goal: 'Summarise the text', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '' };
const paragraphs = (n) => Array.from({ length: n }, (_, i) => `Paragraph ${i} ` + 'word '.repeat(80)).join('\n\n');

test('splitText keeps every part within the budget and loses no words', () => {
  const text = paragraphs(40);
  const budget = 600;
  const parts = splitText(text, budget);
  assert.ok(parts.length > 3);
  for (const p of parts) assert.ok(estimateTokens([{ content: p }]) <= budget, 'part over budget');
  const have = new Set(parts.join(' ').split(/\s+/));
  for (const w of new Set(text.split(/\s+/))) assert.ok(have.has(w), `lost ${w}`);
  // one endless line is still cut into pieces that fit
  const blob = 'x'.repeat(30000);
  const pieces = splitText(blob, 500);
  assert.ok(pieces.every((p) => estimateTokens([{ content: p }]) <= 500));
  assert.strictEqual(pieces.join('').length, blob.length);
});

test('task limits are larger and the attached source is kept as it is', () => {
  const t = validateTask({ ...task, inputs: ['y'.repeat(15000)], source: 'S'.repeat(50000) });
  assert.strictEqual(t.inputs[0].length, 15000);
  assert.strictEqual(t.source.length, 50000);
  assert.match(workerMessages(t)[1].content, /SOURCE TEXT[\s\S]*S{100}/);
  assert.doesNotMatch(workerMessages(validateTask(task))[1].content, /SOURCE TEXT/);
});

function engine(replyFor, settings = {}) {
  const calls = [];
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, allowTestRun: false, generalModel: 'gemma4:12b', ...settings }),
    dataDir: tmp(),
    chat: async (req, _s, opts) => {
      calls.push(req);
      const text = replyFor(req, calls.length);
      opts?.onToken?.({ content: text, thinking: '' });
      return { content: text, thinking: '' };
    },
  });
  return { eng, calls, events };
}
const managerReply = (taskOver = {}) => JSON.stringify({ reply: 'ok', ready: true, task: { ...task, ...taskOver } });

test('a long message is attached unchanged; the manager sees only the beginning', async () => {
  const long = 'BEGIN ' + 'abc '.repeat(3000) + ' END';
  const { eng, calls } = engine((req) => (req.format ? managerReply({ inputs: ['(copied badly)'] }) : 'x'), { inlineInputChars: 1000 });
  const r = await eng.send(long);
  const seen = calls[0].messages.at(-1).content;
  assert.ok(seen.length < 1500 && seen.includes('BEGIN') && !seen.includes(' END'));
  assert.match(seen, /continues for \d+ more characters/);
  assert.strictEqual(r.task.source, long);
  assert.strictEqual(r.attached, long.length);
  const follow = await eng.send('thanks, go on'); // a short follow-up keeps the attached text
  assert.strictEqual(follow.task.source, long);
  eng.reset();
  const fresh = await eng.send('short request');
  assert.strictEqual(fresh.task.source, '');
});

test('worker: attached text that fits goes in whole', async () => {
  const { eng, calls, events } = engine(() => 'summary', { contextTokens: 32768 });
  await eng.run({ ...task, source: paragraphs(10) }, (e) => events.push(e));
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].messages[1].content, /Paragraph 9/);
  assert.strictEqual(events.at(-1).parts, undefined);
});

test('worker: attached text that does not fit is processed in parts and merged', async () => {
  const source = paragraphs(60);
  const { eng, calls, events } = engine((req) => (/Combine the partial results/.test(req.messages[1].content) ? 'MERGED' : `part-result-${req.messages[1].content.match(/part (\d+) of/)?.[1]}`), { contextTokens: 4096, adaptiveContext: true, minContextTokens: 2048 });
  await eng.run({ ...task, source }, (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.ok(done.parts >= 3, `parts ${done.parts}`);
  assert.strictEqual(done.content, 'MERGED');
  assert.strictEqual(calls.length, done.parts + 1); // one call per part plus the merge
  const partCalls = calls.slice(0, done.parts);
  partCalls.forEach((c, i) => assert.match(c.messages[1].content, new RegExp(`part ${i + 1} of ${done.parts}`)));
  // every paragraph went to exactly one part
  for (let i = 0; i < 60; i += 1) assert.strictEqual(partCalls.filter((c) => c.messages[1].content.includes(`Paragraph ${i} `)).length, 1);
  assert.ok(events.some((e) => e.type === 'part' && e.i === 1));
});

test('worker: when the merge does not fit either, the partial results are handed over in order', async () => {
  const source = paragraphs(60);
  const { eng, events } = engine((req) => 'R'.repeat(3000), { contextTokens: 4096, minContextTokens: 2048 });
  await eng.run({ ...task, source }, (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.ok(done.content.length >= 3000 * done.parts);
});

test('subtasks: kept when there are two or more, capped at six, junk removed', () => {
  const sub = (n) => Array.from({ length: n }, (_, i) => ({ title: 'p' + i, goal: 'do ' + i }));
  assert.strictEqual(validateTask({ ...task, subtasks: sub(1) }).subtasks.length, 0);
  assert.strictEqual(validateTask({ ...task, subtasks: sub(3) }).subtasks.length, 3);
  assert.strictEqual(validateTask({ ...task, subtasks: sub(9) }).subtasks.length, 6);
  assert.strictEqual(validateTask({ ...task, subtasks: [{ title: 'a', goal: 'b' }, { title: '', goal: 'x' }, 7] }).subtasks.length, 0);
  assert.strictEqual(validateTask({ ...task, subtasks: 'no' }).subtasks.length, 0);
});

test('subtasks: with the setting on each part is written first, then assembled in the first attempt', async () => {
  const calls = [];
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, allowTestRun: false, splitCodeTasks: true }),
    dataDir: tmp(),
    chat: async (req) => {
      const user = req.messages[1].content;
      calls.push(user);
      if (/YOU WRITE ONLY THIS PART: (\w+)/.test(user)) return { content: '```javascript\n// code of ' + /YOU WRITE ONLY THIS PART: (\w+)/.exec(user)[1] + '\n```' };
      return { content: '```javascript\nmodule.exports = {};\n```' };
    },
  });
  const big = { ...task, role: 'coder', language: 'javascript', tests: '', subtasks: [{ title: 'lexer', goal: 'tokenize' }, { title: 'parser', goal: 'parse' }] };
  await eng.run(big, (e) => events.push(e));
  assert.strictEqual(calls.length, 3); // two parts and the assembling pass
  assert.match(calls[0], /YOU WRITE ONLY THIS PART: lexer/);
  assert.match(calls[1], /other parts \(lexer\)/);
  assert.match(calls[2], /PARTS ALREADY WRITTEN[\s\S]*code of lexer[\s\S]*code of parser/);
  assert.deepStrictEqual(events.filter((e) => e.type === 'subtask').map((e) => e.title), ['lexer', 'parser']);
  assert.strictEqual(events.at(-1).type, 'done');
});

test('subtasks: off by default, and a task without parts is written in one go', async () => {
  const calls = [];
  const mk = (settings) => createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, allowTestRun: false, generalModel: 'gemma4:12b', ...settings }),
    dataDir: tmp(),
    chat: async (req) => { calls.push(req); return { content: 'x' }; },
  });
  const big = { ...task, role: 'coder', language: 'javascript', subtasks: [{ title: 'a', goal: 'b' }, { title: 'c', goal: 'd' }] };
  await mk({}).run(big, () => {});
  assert.strictEqual(calls.length, 1);
  calls.length = 0;
  await mk({ splitCodeTasks: true }).run({ ...big, subtasks: [] }, () => {});
  assert.strictEqual(calls.length, 1);
});
