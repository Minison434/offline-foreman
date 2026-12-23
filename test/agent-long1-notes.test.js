// ранние заметки и список изменённых файлов не пропадают при сжатии;
// что не влезло в запрос, названо в запросе и лежит в файле целиком.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { notesBlock } = require('../src/main/longrun');
const { defaults } = require('../src/main/settings');

const MODEL = 'llama:main';
const TASK = { title: 'T', role: 'agent', goal: 'Work on the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agnotes-'));
const noteCall = (text) => ({ content: '', toolCalls: [{ function: { name: 'ws_note', arguments: { text } } }] });
const writeCall = (path_, content) => ({ content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: path_, content } } }] });
const fill = (k, size) => `#${k} ${'x'.repeat(Math.max(0, size - String(k).length - 2))}`.slice(0, size);

/** Fake agent with a given window. turns(k) gives the reply of the k-th agent request; every agent request is kept in requests. */
function makeRun({ window, turns }) {
  const requests = [];
  const dataDir = tmp();
  let k = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async (name, args) => {
      if (name === 'ws_write') return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: `e${k}`, preview: '' } };
      return { ok: true, result: `ran ${name}` };
    },
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: MODEL, llamaContextTokens: window, agentAudit: false, agentGate: false }),
    dataDir,
    ensureServer: async () => {},
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) return { content: 'SUMMARY' };
      if (req.model !== MODEL) return { content: '' };
      requests.push(JSON.parse(JSON.stringify(req.messages)));
      const reply = turns(k);
      k += 1;
      return { ...reply, stats: { promptTokens: 100, evalTokens: 10 } };
    },
  });
  eng.resume('chat-1', []);
  return {
    async run() {
      const events = [];
      const done = await eng.run(TASK, (ev) => events.push(ev), new AbortController().signal);
      return { events, done };
    },
    requests, dataDir,
  };
}

/** The text of all messages of a request, one string. */
const allText = (msgs) => msgs.map((m) => String(m.content ?? '')).join('\n====\n');

/** Finds the first file with this name under dir (the saved big results are in nested folders). */
function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const r = findFile(p, name);
      if (r) return r;
    } else if (e.name === name) return p;
  }
  return null;
}

test('а) 20 notes of 400 characters in a window of 131072: all of them are in the request, nothing is hidden', async () => {
  const notes = Array.from({ length: 20 }, (_, i) => fill(i + 1, 400));
  // a write between two notes: notes in a row are limited
  const run = makeRun({ window: 131072, turns: (k) => (k < 40 ? (k % 2 ? writeCall(`f${k}.txt`, 'x') : noteCall(notes[k / 2])) : { content: 'Done.' }) });
  await run.run();
  const last = run.requests[run.requests.length - 1];
  const text = allText(last);
  for (let i = 0; i < 20; i += 1) assert.ok(text.includes(`${i + 1}. ${notes[i]}`), `note ${i + 1} is missing`);
  assert.ok(!text.includes('older notes are hidden'), 'nothing should be hidden');
});

test('б) 40 notes of 400 characters in a window of 16000: the old ones are named as hidden, the path is given, the file has the first note', async () => {
  const notes = Array.from({ length: 40 }, (_, i) => fill(i + 1, 400));
  // a note after each write: the agent is not stopped for notes without progress
  const run = makeRun({ window: 16000, turns: (k) => (k >= 80 ? { content: 'Done.' } : k % 2 === 0 ? noteCall(notes[k / 2]) : writeCall(`src/w${k}.txt`, 'x')) });
  await run.run();
  const last = run.requests[run.requests.length - 1];
  const text = allText(last);
  assert.ok(text.includes('older notes are hidden'), 'no hidden line in the request');
  const file = findFile(run.dataDir, 'notes.txt');
  assert.ok(file, 'notes.txt is not saved');
  assert.ok(text.includes(file), 'the path of notes.txt is not in the request');
  assert.ok(fs.readFileSync(file, 'utf8').includes(notes[0]), 'the first note is not in the file');
  assert.ok(text.includes(`${notes[notes.length - 1]}`), 'the newest note is not in the request');
});

test('в) after a condense the request has FILES CHANGED SO FAR with all paths, though the summary is one word', async () => {
  const paths = Array.from({ length: 12 }, (_, k) => `src/part${k}/file${k}.js`);
  const run = makeRun({ window: 16000, turns: (k) => (k < 12 ? writeCall(paths[k], fill(k, 6000)) : { content: 'Done.' }) });
  await run.run();
  const withBlock = run.requests.filter((r) => allText(r).includes('FILES CHANGED SO FAR'));
  assert.ok(withBlock.length > 0, 'no condense happened or no FILES block');
  const text = allText(withBlock[withBlock.length - 1]);
  const block = text.slice(text.lastIndexOf('FILES CHANGED SO FAR'));
  for (const p of paths) assert.ok(block.includes(p), `path ${p} is missing from the block`);
});

test('г) 300 long paths: the block names the last ones and says how many more, the full list is in files.txt', async () => {
  const paths = Array.from({ length: 300 }, (_, k) => `src/${'deep-folder-name-'.repeat(3)}${k}/module-${k}.ts`);
  const run = makeRun({ window: 16000, turns: (k) => (k < 300 ? writeCall(paths[k], fill(k, 20)) : { content: 'Done.' }) });
  await run.run();
  const withBlock = run.requests.filter((r) => allText(r).includes('and '));
  const whole = allText(withBlock[withBlock.length - 1]);
  const block = whole.slice(whole.lastIndexOf('FILES CHANGED SO FAR'));
  const m = block.match(/FILES CHANGED SO FAR \(exact, from the hub\): (.*) \(and (\d+) more: full list in ([^;]+);/s);
  assert.ok(m, 'no "and N more" in the last FILES block');
  const listFile = m[3].trim();
  const more = Number(m[2]);
  const shownList = m[1].split(', ');
  const total = shownList.length + more;
  assert.ok(total >= 100 && total <= 300, `paths in the block so far: ${total}`);
  assert.strictEqual(shownList[shownList.length - 1], paths[total - 1], 'the newest path is not the last shown');
  assert.ok(fs.existsSync(listFile), `files.txt is not at ${listFile}`);
  const all = fs.readFileSync(listFile, 'utf8').split('\n');
  assert.deepStrictEqual(all, paths.slice(0, total), 'files.txt is not the full list');
});

test('д) a short run: the notes block is byte for byte the old one', async () => {
  assert.strictEqual(notesBlock(['a', 'b']), '\n\nYOUR WORKING NOTES (you wrote them with ws_note; they stay here however long the work goes):\n1. a\n2. b');
  const run = makeRun({ window: 131072, turns: (k) => (k === 0 ? noteCall('first') : k === 1 ? noteCall('second') : { content: 'Done.' }) });
  await run.run();
  const text = allText(run.requests[run.requests.length - 1]);
  assert.ok(text.includes('YOUR WORKING NOTES (you wrote them with ws_note; they stay here however long the work goes):\n1. first\n2. second'));
});
