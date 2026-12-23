const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { previewOf, isScriptReply, followUp, dataText } = require('../src/main/analysis');
const { validateTask } = require('../src/main/manager');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { canRun } = require('../src/main/checks');

const skip = !canRun('python') && 'no Python';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'an-'));
const task = { title: 'Check table', role: 'general', goal: 'Count the rows with a missing email', inputs: [], constraints: [], acceptance: [], output_format: 'short text', language: 'none', tests: '', skill: '', reply_language: 'English', source: '', subtasks: [], analysis: true };
const rows = Array.from({ length: 500 }, (_, i) => `${i + 1},user${i + 1}@example.com`).join('\n');
const py = (body) => '```python\n' + body + '\n```';

test('helpers: preview, script-or-answer, follow-up wording, data source', () => {
  const p = previewOf(rows);
  assert.deepStrictEqual([p.lines, p.head.split('\n').length], [500, 25]);
  assert.ok(!p.head.includes('user400@'));
  assert.strictEqual(isScriptReply(py('print(1)')), true);
  assert.strictEqual(isScriptReply('Here is the script:\n' + py('print(1)')), true);
  assert.strictEqual(isScriptReply('There are 8 problems, e.g. row 4 has no email. ' + 'x'.repeat(200) + '\n' + py('print(1)')), false);
  assert.strictEqual(isScriptReply('Final answer without code'), false);
  assert.match(followUp('rows: 3', true, false, 'Russian'), /Otherwise write the final answer for the person in Russian/);
  assert.match(followUp('Traceback', false, false, ''), /Fix the script/);
  assert.match(followUp('x', true, true, ''), /last run/);
  assert.strictEqual(dataText({ source: 'S', inputs: ['a'] }), 'S');
  assert.strictEqual(dataText({ source: '', inputs: ['a', 'b'] }), 'a\nb');
  assert.strictEqual(validateTask({ ...task, analysis: true }).analysis, true);
  assert.strictEqual(validateTask({ ...task, analysis: 'yes' }).analysis, false);
});

function engine(replies, scriptResults, over = {}) {
  const calls = [];
  const runs = [];
  const events = [];
  let r = 0;
  let sres = 0;
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, reviewEnabled: false, allowTestRun: false, allowDataRun: true, maxFixAttempts: 3, ...over }),
    dataDir: tmp(),
    runScript: async (a) => { runs.push(a); return scriptResults[Math.min(sres++, scriptResults.length - 1)]; },
    chat: async (req, _s, opts) => {
      calls.push(req);
      const text = replies[Math.min(r++, replies.length - 1)];
      opts?.onToken?.({ content: text, thinking: '' });
      return { content: text };
    },
  });
  return { eng, calls, runs, events };
}

test('analysis: the worker sees only a preview, the script gets the whole data, the answer comes from the output', { skip }, async () => {
  const { eng, calls, runs, events } = engine([py("print('rows', 500)"), '500 rows, all have an email.'], [{ ok: true, output: 'rows 500' }]);
  await eng.run({ ...task, source: rows }, (e) => events.push(e));
  assert.match(calls[0].messages[1].content, /DATA PREVIEW \(data\.txt has 500 lines/);
  assert.ok(!calls[0].messages[1].content.includes('user400@'));
  assert.strictEqual(runs[0].files['data.txt'], rows);
  assert.match(calls[1].messages.at(-1).content, /SCRIPT OUTPUT:\nrows 500/);
  const done = events.at(-1);
  assert.deepStrictEqual([done.type, done.content, done.verified, done.attempts], ['done', '500 rows, all have an email.', true, 1]);
  assert.strictEqual(done.evidence.output, 'rows 500');
  assert.ok(events.some((e) => e.type === 'script') && events.some((e) => e.type === 'script-output' && e.ok));
});

test('analysis: a failed script is sent back and the corrected one runs', { skip }, async () => {
  const { eng, runs, events } = engine([py('print(1/0)'), py('print(0)'), 'Zero rows.'], [{ ok: false, output: 'ZeroDivisionError' }, { ok: true, output: '0' }]);
  await eng.run({ ...task, source: rows }, (e) => events.push(e));
  assert.strictEqual(runs.length, 2);
  const done = events.at(-1);
  assert.deepStrictEqual([done.content, done.verified, done.attempts], ['Zero rows.', true, 2]);
});

test('analysis: the run limit ends with what the worker wrote last, not an endless loop', { skip }, async () => {
  const { eng, runs, events } = engine([py('print(1/0)')], [{ ok: false, output: 'ZeroDivisionError' }], { maxFixAttempts: 2 });
  await eng.run({ ...task, source: rows }, (e) => events.push(e));
  assert.strictEqual(runs.length, 2);
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.strictEqual(done.verified, false);
});

test('analysis: switched off in the settings, the task runs the normal way and says why', async () => {
  const { eng, runs, events } = engine(['plain answer'], [{ ok: true, output: 'x' }], { allowDataRun: false });
  await eng.run({ ...task, source: 'a,b\n1,2' }, (e) => events.push(e));
  assert.strictEqual(runs.length, 0);
  assert.ok(events.some((e) => e.type === 'tool-skipped' && /off in the protection settings/.test(e.reason)));
  assert.strictEqual(events.at(-1).content, 'plain answer');
});

test('analysis: a short message with data is attached whole, so the script reads the original', async () => {
  const msg = 'Check this table: id,email\n1,a@x.com\n2,';
  const { eng } = engine([JSON.stringify({ reply: 'ok', ready: true, task: { ...task, source: '' } })], [{ ok: true, output: '' }]);
  const r = await eng.send(msg);
  assert.strictEqual(r.task.source, msg);
});

test('a short message without data is not analysis, even if the manager says so; real data still is', async () => {
  const mk = (reply) => engine([JSON.stringify({ reply: 'ok', ready: true, task: { ...task, source: '', analysis: true, ...reply } })], [{ ok: true, output: '' }]);
  const short = await mk({}).eng.send('Попроси проверить последнюю задачу.');
  assert.deepStrictEqual([short.task.analysis, short.task.source, short.attached], [false, '', undefined]);
  const rowsText = 'Check this table:\nid,email\n1,a@x.com\n2,b@x.com\n3,';
  const data = await mk({}).eng.send(rowsText);
  assert.deepStrictEqual([data.task.analysis, data.task.source], [true, rowsText]);
  assert.strictEqual(data.attached, undefined); // short data: no "long text attached" notice
  const big = 'row,value\n' + Array.from({ length: 80 }, (_, i) => i + ',' + (i * 3)).join('\n');
  assert.strictEqual((await mk({}).eng.send(big)).attached, big.length);
});
