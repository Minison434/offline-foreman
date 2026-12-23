// запись состояния прогона («[State of the run when it ended ...]») живёт до первого удачного отчёта.
// После отчёта её нет, ни заметок, ни файлов прошлых прогонов в следующих просьбах. Пока прогоны кончаются не отчётом, заметки копятся.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const MODEL = 'llama:main';
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const task = (goal) => ({ ...TASK, goal });
const STATE = '[State of the run when it ended';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agsess2-'));
const body = (k) => `${String(k).padStart(4, '0')} ${'abc def '.repeat(70)}`.slice(0, 600);
const writeOf = (name, k) => ({ function: { name: 'ws_write', arguments: { path: name, content: body(k) } } });
const noteOf = (text) => ({ function: { name: 'ws_note', arguments: { text } } });
const turn = (...toolCalls) => ({ content: '', toolCalls });
const say = (content) => ({ content, toolCalls: [] });
const dropFault = () => null;

/** Fake agent: turns(k) and fault(k) are read at each request of a run (k counts from 0 in each run); set(...) changes them for the next run. */
function rig({ retryDelays = [5, 5], settings = {} } = {}) {
  const seen = [];
  const events = [];
  const st = { k: 0, edits: 0 };
  const ctl = { turns: () => turn(), fault: dropFault, runs: [] };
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
    dataDir: tmp(),
    ensureServer: async () => {},
    retryDelays,
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) return { content: 'SUMMARY' };
      if (req.model !== MODEL) return { content: '' };
      seen.push({ run: ctl.runs.length, messages: JSON.parse(JSON.stringify(req.messages)) });
      const k = st.k;
      st.k += 1;
      const err = ctl.fault(k);
      if (err) throw err;
      return { ...ctl.turns(k), stats: { promptTokens: 100, evalTokens: 10 } };
    },
  });
  eng.resume('chat-1', []);
  return {
    seen, events,
    set(turns, fault = dropFault) { ctl.turns = turns; ctl.fault = fault; },
    async run(t) {
      st.k = 0;
      ctl.runs.push(t.goal);
      events.length = 0;
      await eng.run(task(t.goal), (ev) => events.push(ev));
      return events.filter((e) => e.type === 'done' || e.type === 'error').pop();
    },
    /** requests of the run with the given number (1-based) */
    reqsOf(n) { return seen.filter((r) => r.run === n).map((r) => r.messages); },
  };
}

const hasState = (msgs) => msgs.some((m) => typeof m.content === 'string' && m.content.startsWith(STATE));

const notesTail = (msgs) => msgs.filter((m) => typeof m.content === 'string' && m.content.includes('YOUR WORKING NOTES')).map((m) => m.content).join('\n');

test('s2: запись состояния есть в прогоне после обрыва и в прогоне «продолжай», после удачного отчёта её нет', async () => {
  const h = rig();
  // run 1: writes, leaves a note, then the server dies for good (no report)
  h.set((k) => (k === 0 ? turn(writeOf('src/list.js', 1), noteOf('note-from-run-1: list.js is half done')) : turn()), (k) => (k >= 1 ? new Error('fetch failed') : null));
  await h.run({ goal: 'change src/list.js' });
  // run 2: the follow-up works and reports
  h.set(() => say('REPORT-2: fixed, tests are green'));
  const d2 = await h.run({ goal: 'продолжай' });
  assert.ok(d2 && d2.type === 'done', `run 2 done: ${d2 && d2.type}`);
  assert.ok(hasState(h.reqsOf(2)[0]), 'run 2: the first request has the state message of run 1');
  // run 3: a new task
  h.set(() => say('REPORT-3'));
  await h.run({ goal: 'add a comment to src/other.js' });
  const first3 = h.reqsOf(3)[0];
  assert.ok(!hasState(first3), 'run 3: no state message in its requests');
  assert.ok(!first3.some((m) => typeof m.content === 'string' && m.content.includes('YOUR WORKING NOTES') && m.content.includes('note-from-run-1')), 'run 3: no note of run 1 in the notes block');
  assert.ok(!notesTail(h.reqsOf(3).at(-1)).includes('note-from-run-1'), 'run 3: the last request has no note of run 1');
  for (const msgs of h.reqsOf(3)) assert.ok(!hasState(msgs), 'run 3: no state message in any request');
});

test('s2: две остановки подряд сохраняют заметки первой, после отчёта всё уходит', async () => {
  const h = rig();
  h.set((k) => (k === 0 ? turn(writeOf('src/list.js', 1), noteOf('note-from-run-1: list.js is half done')) : turn()), (k) => (k >= 1 ? new Error('fetch failed') : null));
  await h.run({ goal: 'change src/list.js' });
  h.set((k) => (k === 0 ? turn(writeOf('src/list.js', 2), noteOf('note-from-run-2: list.js second half')) : turn()), (k) => (k >= 1 ? new Error('fetch failed') : null));
  await h.run({ goal: 'продолжай' });
  h.set(() => say('REPORT-3: all done'));
  await h.run({ goal: 'продолжай' });
  const first = h.reqsOf(3)[0];
  const state = first.filter((m) => typeof m.content === 'string' && m.content.startsWith(STATE)).map((m) => m.content).join('\n');
  assert.equal(first.filter((m) => typeof m.content === 'string' && m.content.startsWith(STATE)).length, 1, 'run 3: one state message');
  assert.ok(state.includes('note-from-run-1'), 'run 3: the state message keeps the note of run 1');
  assert.ok(state.includes('note-from-run-2'), 'run 3: the state message keeps the note of run 2');
  h.set(() => say('REPORT-4'));
  await h.run({ goal: 'one more' });
  assert.ok(!hasState(h.reqsOf(4)[0]), 'run 4: no state message after the report of run 3');
});

test('план прошлой задачи не остаётся в истории следующей (agentStableTail)', async () => {
  const h = rig({ settings: { agentStableTail: true } });
  const PLAN = { function: { name: 'ws_plan', arguments: { items: ['PLAN-ITEM-ALPHA read', 'PLAN-ITEM-BETA write', 'PLAN-ITEM-GAMMA test'], matrix: [{ input: 'null', expect: 'throws', status: 'todo' }] } } };
  h.set((k) => (k === 0 ? turn(PLAN) : k < 24 ? turn(writeOf(`src/f${k}.js`, k)) : say('REPORT-1')));
  await h.run({ goal: 'write many files' });
  const last1 = h.reqsOf(1).at(-1);
  assert.ok(last1.some((m) => typeof m.content === 'string' && m.content.startsWith('[Your plan and notes so far]')), 'run 1: the plan block is in the history (the test means something)');
  h.set(() => say('REPORT-2'));
  await h.run({ goal: 'add a comment to src/other.js' });
  const first2 = h.reqsOf(2)[0];
  assert.ok(!first2.some((m) => typeof m.content === 'string' && m.content.startsWith('[Your plan and notes so far]')), 'run 2: no old state block in the first request');
  assert.ok(!first2.some((m) => typeof m.content === 'string' && m.content.includes('PLAN-ITEM-BETA')), 'run 2: the plan of run 1 is not in its first request');
  const plans = first2.filter((m) => m.role === 'tool' && m.tool_name === 'ws_plan');
  assert.ok(plans.length >= 1, 'run 2: the ws_plan result of run 1 is kept as one line');
  for (const m of plans) assert.ok(!String(m.content).includes('\n'), 'run 2: the ws_plan result has no block after the first line');
});
