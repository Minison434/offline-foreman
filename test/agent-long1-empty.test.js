// пустой ответ модели — не отчёт. Просим ответ снова (до 3 подряд), потом честная остановка.
// Сервер-подделка отдаёт по сценарию: пустой ответ, вызов записи или отчёт.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const LIMIT = 32768;
const MODEL = 'llama:main';
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const body = (k) => `${String(k).padStart(4, '0')} ${'abc def '.repeat(40)}`;
const EMPTY = { content: '' };
const writeCall = (k) => ({ content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: `src/f${k}.txt`, content: body(k) } } }] });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agempty-'));

// turns(k) gives the answer of the k-th agent request (k starts at 0)
function makeServer(turns) {
  const requests = [];
  const events = [];
  let k = 0;
  let wsWrites = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async (name, args) => {
      if (name === 'ws_write') {
        wsWrites += 1;
        return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: `e${wsWrites}`, preview: '' } };
      }
      return { ok: true, result: `ran ${name}` };
    },
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: MODEL, llamaContextTokens: LIMIT, agentAudit: false, agentGate: false }),
    dataDir: tmp(),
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
      const done = await eng.run(TASK, (ev) => events.push(ev));
      return { done, doneEv: events.filter((e) => e.type === 'done').pop() || done, events, requests };
    },
  };
}

const nudges = (events, kind) => events.filter((e) => e.type === 'nudge' && e.kind === kind).length;
const emptyAssistants = (requests) => requests.some((msgs) => msgs.some((m) => m.role === 'assistant' && !m.tool_calls && String(m.content || '').trim() === ''));

test('а) three empty answers in a row in the middle of the work: the work reaches the end with a report', async () => {
  const srv = makeServer((k) => {
    if (k === 0) return writeCall(0);
    if (k >= 1 && k <= 3) return EMPTY;
    if (k === 4) return writeCall(1);
    return { content: 'Report: both files written.' };
  });
  const r = await srv.run();
  assert.ok(r.doneEv, 'done event');
  assert.match(String(r.doneEv.content), /Report: both files written\./);
  assert.doesNotMatch(String(r.doneEv.content), /empty answers/);
  assert.equal(nudges(r.events, 'empty'), 3);
  assert.equal(emptyAssistants(r.requests), false, 'an empty assistant answer is not put in the history');
});

test('б) empty after two ws_write: done with the text empty answers, verified false, not no report', async () => {
  const srv = makeServer((k) => (k < 2 ? writeCall(k) : EMPTY));
  const r = await srv.run();
  assert.ok(r.doneEv, 'done event');
  assert.match(String(r.doneEv.content), /empty answers/);
  assert.doesNotMatch(String(r.doneEv.content), /\(no report\)/);
  assert.equal(r.doneEv.verified, false);
  assert.equal(nudges(r.events, 'empty'), 3);
});

test('в) empty from the first answer on, no edits: verified is not true', async () => {
  const srv = makeServer(() => EMPTY);
  const r = await srv.run();
  assert.ok(r.doneEv, 'done event');
  assert.match(String(r.doneEv.content), /empty answers/);
  assert.notEqual(r.doneEv.verified, true);
  assert.equal(r.doneEv.verified, false);
});

test('г) seven empty answers, each one followed by a call: they do not stop the run', async () => {
  const srv = makeServer((k) => {
    if (k >= 14) return { content: 'Report: all written.' };
    return k % 2 === 0 ? EMPTY : writeCall(k);
  });
  const r = await srv.run();
  assert.ok(r.doneEv, 'done event');
  assert.match(String(r.doneEv.content), /Report: all written\./);
  assert.doesNotMatch(String(r.doneEv.content), /empty answers/);
  assert.equal(nudges(r.events, 'empty'), 7);
});
