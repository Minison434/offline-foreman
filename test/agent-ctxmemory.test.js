// after the history is condensed the agent keeps the files it works on. In a live run (window 24576) it
// condensed 14 times and read the same file again after each summary until it stopped with "no progress".
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { estimateTokens } = require('../src/main/context');
const { createFilePack, FILES_HEAD, IN_BLOCK, OUTDATED } = require('../src/main/filepack');

const WINDOW = 24576;
const ANSWER = 6000;
const TASK = { title: 'T', role: 'agent', goal: 'Rewrite a.js shorter.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const call = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const mark = (tag, i) => `${tag}${String(i).padStart(4, '0')};`;
const source = (tag, n) => Array.from({ length: n }, (_, i) => (i % 40 === 0 ? `function f${i + 1}() { // ${mark(tag, i + 1)}` : `  step(value, ${mark(tag, i + 1)} 'abcdefghij');`)).join('\n');

/** An engine with a real workspace; model(seen, messages) answers each agent step, seen = the text of the whole request. */
async function run({ files, model, window = WINDOW, maxSteps = 60 }) {
  const root = tmp('mem-p-');
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  const getSettings = () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', agentFallbackModel: 'llama:main', llamaContextTokens: window, agentMaxSteps: maxSteps, agentAudit: false, agentGate: false, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false });
  const workspace = createWorkspace({ getSettings, checkpointDir: tmp('mem-c-') });
  workspace.setRootOverride(root);
  const requests = [];
  const events = [];
  let condensed = 0;
  const eng = createEngine({
    workspace, getSettings, dataDir: tmp('mem-d-'),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (/You condense the work log/.test(String(req.messages[0].content))) { condensed += 1; return { content: 'The work goes on.' }; }
      requests.push({ messages: JSON.parse(JSON.stringify(req.messages)), tokens: estimateTokens(req.messages, req.tools) });
      return model(req.messages.map((m) => String(m.content)).join('\n'), req.messages, requests.length);
    },
  });
  await eng.run(TASK, (e) => events.push(e));
  return { requests, events, condensed, root, done: events.find((e) => e.type === 'done') };
}

const blockOf = (messages) => messages.find((m) => m.role === 'user' && String(m.content).startsWith(FILES_HEAD));

// working notes of a real size (in the live run the notes and the plan took a good part of the window)
const NOTE = 'Заметка об исходном файле. '.repeat(150);

/**
 * A model that writes only when it sees every line of a.js, test.js, ref.js and doc.js at once; else it reads the first part it misses.
 * The first time it sees them all it writes down a note, as the model of the live run did.
 */
function needsAll(state) {
  const parts = [['a.js', 'A', 1, 120], ['a.js', 'A', 121, 240], ['a.js', 'A', 241, 360], ['test.js', 'T', 1, 130], ['ref.js', 'R', 1, 130], ['doc.js', 'D', 1, 130]];
  return (seen) => {
    if (state.written) return { content: 'Done.' };
    for (const [file, tag, from, to] of parts) {
      for (let i = from; i <= to; i += 1) {
        if (!seen.includes(mark(tag, i))) { state.reads += 1; return call('ws_read', { path: file, start: String(from), end: String(to) }); }
      }
    }
    if (!state.noted) { state.noted = true; return call('ws_note', { text: NOTE }); }
    state.written = true;
    return call('ws_write', { path: 'a.js', content: 'module.exports = 1;\n', overwrite: true });
  };
}

test('the loop: after a summary the agent still has the files and finishes; no request outgrows the window', async () => {
  const state = { reads: 0, written: false };
  const r = await run({ files: { 'a.js': source('A', 360), 'test.js': source('T', 130), 'ref.js': source('R', 130), 'doc.js': source('D', 130) }, model: needsAll(state) });
  assert.ok(r.condensed >= 1, 'the scenario must condense');
  assert.ok(state.written, `never got to the write: ${state.reads} reads, ${r.condensed} summaries, ${String(r.done && r.done.content).slice(0, 80)}`);
  assert.ok(state.reads <= 15, `read again and again: ${state.reads} reads`);
  assert.ok(r.requests.every((q) => q.tokens <= WINDOW - ANSWER), `max ${Math.max(...r.requests.map((q) => q.tokens))}`);
});

test('a file larger than the budget is listed: lines read, definitions with line numbers; requests still fit', async () => {
  let k = 0;
  const r = await run({
    window: 18000,
    files: { 'a.js': source('A', 1500) },
    model: () => { const i = k; k += 1; return i < 10 ? call('ws_read', { path: 'a.js', start: String(i * 120 + 1), end: String(i * 120 + 120) }) : { content: 'Done.' }; },
  });
  assert.ok(r.condensed >= 1);
  const block = blockOf(r.requests[r.requests.length - 1].messages);
  assert.ok(block, 'no files block');
  assert.match(block.content, /a\.js \(1500 lines, too big to show here\)/);
  assert.match(block.content, /You have read lines: 1-\d+/);
  assert.match(block.content, /\n41: function f41\(\)/);
  assert.ok(!block.content.includes(mark('A', 2)), 'the body of a big file is not in the block');
  assert.ok(r.requests.every((q) => q.tokens <= WINDOW - ANSWER), `max ${Math.max(...r.requests.map((q) => q.tokens))}`);
});

test('a file changed after it was read: the request holds the new text only', async () => {
  let k = 0;
  const script = [
    ...['test.js', 'ref.js', 'doc.js'].map((p) => call('ws_read', { path: p })),
    call('ws_note', { text: NOTE + NOTE }),
    call('ws_read', { path: 'a.js', start: '1', end: '120' }),
    call('ws_read', { path: 'a.js', start: '121', end: '240' }),
    call('ws_read', { path: 'a.js', start: '241', end: '360' }),
    call('ws_edit', { path: 'a.js', old_text: mark('A', 250), new_text: 'NEWTEXT;' }),
  ];
  const r = await run({ files: { 'a.js': source('A', 360), 'test.js': source('T', 130), 'ref.js': source('R', 130), 'doc.js': source('D', 130) }, model: () => script[k++] || { content: 'Done.' } });
  assert.ok(r.condensed >= 1);
  const after = r.requests[script.length].messages;
  assert.ok(blockOf(after).content.includes('NEWTEXT;'));
  assert.ok(blockOf(after).content.includes('changed by you'));
  const history = after.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.ok(history.every((c) => !c.includes(mark('A', 250))), 'the old text is still in the history');
  assert.ok(history.includes(OUTDATED));
});

test('a window of 131072: nothing is condensed, no block, the history is sent as it is', async () => {
  const state = { reads: 0, written: false };
  const r = await run({ window: 131072, files: { 'a.js': source('A', 360), 'test.js': source('T', 130), 'ref.js': source('R', 130), 'doc.js': source('D', 130) }, model: needsAll(state) });
  assert.strictEqual(r.condensed, 0);
  assert.ok(state.written);
  for (const q of r.requests) {
    assert.ok(!blockOf(q.messages));
    assert.ok(q.messages.every((m) => m.content !== IN_BLOCK && m.content !== OUTDATED));
  }
});

test('filepack: the latest read stays, older reads of a whole file point to the block; a deleted file is left out', () => {
  const texts = { 'a.js': 'one\ntwo' };
  const pack = createFilePack((p) => texts[p] || '');
  pack.noteRead({ path: './a.js' }, true, '    1  one\n    2  two\n(lines 1-2 of 2; end of file)');
  pack.noteRead({ reads: [{ path: 'gone.js' }] }, true, '=== gone.js ===\n    1  x\n(lines 1-1 of 1; end of file)');
  const { text, whole } = pack.block(1000);
  assert.deepStrictEqual([...whole], ['a.js']);
  assert.ok(!text.includes('gone.js'));
  const read = (content) => [{ role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_read', arguments: { path: 'a.js' } } }] }, { role: 'tool', content }];
  const messages = [...read('first'), ...read('second')];
  assert.deepStrictEqual(pack.trim(messages, whole).map((m) => m.content), ['', IN_BLOCK, '', 'second']);
  assert.strictEqual(messages[1].content, 'first', 'the history itself is not changed');
  assert.strictEqual(pack.block(0).text, '');
});
