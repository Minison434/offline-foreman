// «продолжай» после обрыва начинает с полной картины прогона.
// Задача, дописки владельца, заметки и изменённые файлы переживают конец работы (обрезка, остановка, отмена).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const MODEL = 'llama:main';
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const FOLLOW = { ...TASK, goal: 'продолжай' };
const OWNER = '[Пользователь дописал во время работы]: line-OWNER';
const STATE = '[State of the run when it ended';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agsess-'));
const body = (k) => `${String(k).padStart(4, '0')} ${'abc def '.repeat(70)}`.slice(0, 600);
const writeOf = (name, k) => ({ function: { name: 'ws_write', arguments: { path: name, content: body(k) } } });
const noteOf = (text) => ({ function: { name: 'ws_note', arguments: { text } } });
const turn = (...toolCalls) => ({ content: '', toolCalls });

/** Fake agent: turns(k) gives the answer of the k-th request of a run (k counts from 0 in each run); fault(k) an error or null. */
function rig({ turns = () => turn(), fault = () => null, settings = {}, onRequest = () => {}, dataDir = tmp() } = {}) {
  const seen = [];
  const events = [];
  const st = { k: 0, fails: 0, edits: 0 };
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async (name, args) => {
      if (name === 'ws_write') {
        st.edits += 1;
        return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: `e${st.edits}`, preview: '' } };
      }
      return { ok: true, result: 'ok' };
    },
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: MODEL, llamaContextTokens: 32768, agentAudit: false, agentGate: false, ...settings }),
    dataDir,
    ensureServer: async () => {},
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) return { content: 'SUMMARY' };
      if (req.model !== MODEL) return { content: '' };
      seen.push(JSON.parse(JSON.stringify(req.messages)));
      const k = st.k;
      st.k += 1;
      onRequest(k, eng, seen.length);
      const err = fault(k);
      if (err) { st.fails += 1; throw err; }
      return { ...turns(k), stats: { promptTokens: 100, evalTokens: 10 } };
    },
  });
  eng.resume('chat-1', []);
  return {
    eng, seen, events, dataDir, st,
    async run(task, signal) {
      st.k = 0;
      await eng.run(task, (ev) => events.push(ev), signal);
      return events.filter((e) => e.type === 'done' || e.type === 'error').pop();
    },
  };
}

/** True when every assistant with tool calls is followed by exactly its results, and no result stands alone. */
function pairsOk(msgs) {
  let i = 0;
  while (i < msgs.length) {
    const m = msgs[i];
    if (m.role === 'tool') return false;
    if (m.role === 'assistant' && m.tool_calls) {
      for (let k = 1; k <= m.tool_calls.length; k += 1) if (!msgs[i + k] || msgs[i + k].role !== 'tool') return false;
      i += m.tool_calls.length + 1;
    } else i += 1;
  }
  return true;
}

const stateOf = (msgs) => msgs.filter((m) => typeof m.content === 'string' && m.content.startsWith(STATE));

test('а) a short successful run and its follow-up: no state message, the follow-up request is as before', async () => {
  const r = rig({ turns: (k) => (k === 0 ? { content: 'first answer' } : { content: 'second answer' }) });
  const ask = { ...TASK, goal: 'Explain the module' };
  await r.run(ask);
  const sessionRows = fs.readFileSync(path.join(r.dataDir, 'sessions', 'chat-1.jsonl'), 'utf8');
  assert.ok(!sessionRows.includes(STATE), sessionRows);
  assert.ok(!sessionRows.includes('hubState'));
  await r.run({ ...FOLLOW, goal: 'And the tests?' });
  const follow = r.seen[1];
  assert.deepStrictEqual(follow.map((m) => [m.role, m.content]), [
    ['system', follow[0].content],
    ['user', `TASK: T\n\nGOAL: ${ask.goal}`],
    ['assistant', 'first answer'],
    ['user', 'FOLLOW-UP from the person: TASK: T\n\nGOAL: And the tests?'],
  ]);
  assert.ok(!JSON.stringify(follow).includes(STATE));
});

test('б) an error on the 80th request: «продолжай» sees the task, the owner line, the note and the changed files', async () => {
  let phase = 1;
  const r = rig({
    turns: (k) => {
      if (phase === 2) return { content: 'Done.' };
      return k === 0 ? turn(writeOf('src/f0.txt', 0), noteOf('NOTE-A')) : turn(writeOf(`src/f${k}.txt`, k));
    },
    fault: (k) => (phase === 1 && k === 79 ? new Error('llama HTTP 401: bad key') : null),
    onRequest: (k, eng) => { if (phase === 1 && k === 1) eng.inject('line-OWNER'); },
  });
  const failed = await r.run(TASK);
  assert.strictEqual(failed.type, 'error');
  assert.strictEqual(r.st.fails, 1, 'a 401 is not retried');
  const before = r.seen.length;
  phase = 2;
  await r.run(FOLLOW);
  const follow = r.seen[before];
  const text = JSON.stringify(follow);
  assert.ok(text.includes('GOAL: Write the files.'), 'the goal of the task');
  assert.ok(follow.some((m) => m.content === OWNER), 'the owner line');
  const state = stateOf(follow);
  assert.strictEqual(state.length, 1, 'one state message');
  assert.match(state[0].content, /Changed files: .*src\/f0\.txt.*src\/f78\.txt/s);
  assert.match(state[0].content, /Notes:\n1\. NOTE-A/);
  assert.ok(pairsOk(follow), 'every call keeps its results');
  assert.ok(!text.includes('hubState'), 'no hubState in the request');
  assert.ok(text.includes('FOLLOW-UP from the person: TASK: T'));
});

test('в) two stops by the step budget, then a third run: the notes of the first run and the files of both runs are on', async () => {
  let n = 0;
  let phase = 1;
  const r = rig({
    settings: { agentMaxSteps: 5 },
    turns: (k) => {
      if (phase === 3) return { content: 'Done.' };
      n += 1;
      return k === 0 && n === 1 ? turn(writeOf(`c${n}.txt`, n), noteOf('NOTE-1')) : turn(writeOf(`c${n}.txt`, n));
    },
  });
  const first = await r.run(TASK);
  assert.strictEqual(first.type, 'done');
  assert.match(first.content, /step budget/);
  phase = 2;
  const second = await r.run(FOLLOW);
  assert.strictEqual(second.type, 'done');
  assert.match(second.content, /step budget/);
  phase = 3;
  const before = r.seen.length;
  const third = await r.run(FOLLOW);
  assert.strictEqual(third.type, 'done');
  const req = r.seen[before];
  const state = stateOf(req);
  assert.strictEqual(state.length, 1, 'only the last state message is kept');
  assert.match(state[0].content, /Notes:\n1\. NOTE-1/);
  assert.match(state[0].content, /c1\.txt/);
  assert.match(state[0].content, /c10\.txt/);
  assert.ok(!JSON.stringify(req).includes('hubState'));
  assert.ok(pairsOk(req));
});

test('г) the owner stops the run (abort): the state is kept for the next «продолжай»', async () => {
  const ctl = new AbortController();
  let n = 0;
  let phase = 1;
  const r = rig({
    turns: () => { n += 1; return turn(writeOf(`d${n}.txt`, n), ...(n === 1 ? [noteOf('NOTE-ABORT')] : [])); },
    fault: () => (ctl.signal.aborted ? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }) : null),
    onRequest: (k) => { if (phase === 1 && k === 3) ctl.abort(); },
  });
  await r.run(TASK, ctl.signal);
  phase = 2;
  const before = r.seen.length;
  await r.run(FOLLOW);
  const follow = r.seen[before];
  const state = stateOf(follow);
  assert.strictEqual(state.length, 1, JSON.stringify(follow.map((m) => m.role)));
  assert.match(state[0].content, /Notes:\n1\. NOTE-ABORT/);
  assert.match(state[0].content, /d1\.txt/);
  assert.ok(pairsOk(follow));
});

test('д) a new engine on the same folder (the session read from its file): the state of the stop is there for «продолжай»', async () => {
  const first = rig({
    settings: { agentMaxSteps: 5 },
    turns: (k) => (k === 0 ? turn(writeOf('e0.txt', 0), noteOf('NOTE-FILE')) : turn(writeOf(`e${k}.txt`, k))),
  });
  await first.run(TASK);
  const again = rig({ dataDir: first.dataDir, turns: () => ({ content: 'Done.' }) });
  await again.run(FOLLOW);
  const state = stateOf(again.seen[0]);
  assert.strictEqual(state.length, 1, JSON.stringify(again.seen[0].map((m) => m.role)));
  assert.match(state[0].content, /Notes:\n1\. NOTE-FILE/);
  assert.match(state[0].content, /e0\.txt/);
  assert.ok(!JSON.stringify(again.seen[0]).includes('hubState'));
});
