// запас продвижения от одних чтений и поисков конечен.
// Сервер-подделка отдаёт заранее заданный сценарий вызовов; workspace — фейковый, в памяти.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const LIMIT = 32768;
const MODEL = 'llama:main';
const N = 30; // RESEARCH_LIMIT в engine.js
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agfresh-'));
const call = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
/** The script: the k-th answer is calls[k]; after the script the model reports. */
const script = (calls) => (k) => (k < calls.length ? calls[k] : { content: 'Done.' });

/**
 * Fake run. run(name, args, state) gives the tool result; files is an in-memory project (path -> text).
 */
function harness({ calls, run, allowShell = false, files = new Map(), goal = 'Write the files.' }) {
  const dataDir = tmp();
  let k = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [],
    readText: (p) => files.get(p) || '',
    run: async (name, args) => run(name, args, files),
  };
  const opts = {
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: MODEL, llamaContextTokens: LIMIT, agentAudit: false, agentGate: false, agentStrictReview: false, agentSecondReview: false, allowShell }),
    dataDir,
    ensureServer: async () => {},
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) return { content: 'SUMMARY' };
      const reply = calls(k);
      k += 1;
      return { ...reply, stats: { promptTokens: 100, evalTokens: 10 } };
    },
  };
  const eng = createEngine(opts);
  eng.resume('chat-1', []);
  return {
    async run() {
      const events = [];
      const done = await eng.run({ ...TASK, goal }, (ev) => events.push(ev), undefined);
      return { events, doneEv: events.filter((e) => e.type === 'done').pop() || done, errEv: events.filter((e) => e.type === 'error').pop(), answers: () => k };
    },
  };
}

const ok = (result) => ({ ok: true, result });
const reflects = (evs) => evs.filter((e) => e.type === 'nudge' && e.kind === 'reflect').length;
const researchNudges = (evs) => evs.filter((e) => e.type === 'nudge' && e.kind === 'research').length;
const edit = (files, path0, text) => { files.set(path0, text); return { ok: true, result: `edited ${path0}`, edit: { path: path0, created: false, id: `e${Math.random()}`, preview: '' } }; };
const search = (i) => call('ws_search', { query: `term${i}` });
const searchRun = async (name, args) => ok(`found ${args.query} in src/a.txt`);
const editRun = (name, args, fs0) => (name === 'ws_edit' ? edit(fs0, args.path, String(fs0.get(args.path) || '').replace(args.old_text, args.new_text)) : ok(''));

test('а) новый поиск на каждом шаге без всего: напоминание, потом reflect, потом остановка no progress заметно раньше 150', async () => {
  const steps = Array.from({ length: 200 }, (_, i) => search(i));
  const h = harness({ goal: 'Find where the names are used.', calls: script(steps), run: searchRun });
  const r = await h.run();
  assert.strictEqual(r.errEv, undefined, `error: ${r.errEv && r.errEv.message}`);
  assert.ok(String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(researchNudges(r.events), 1, `research nudges: ${researchNudges(r.events)}`);
  assert.ok(reflects(r.events) >= 1, 'no reflection before the stop');
  assert.ok(r.answers() <= N + 31, `answers: ${r.answers()}`); // and one call for the report of the stop
});

test('б) разведка: после каждых N/2 поисков ws_note, 100 шагов — не останавливается', async () => {
  const steps = Array.from({ length: 100 }, (_, i) => (i % (N / 2 + 1) === N / 2 ? call('ws_note', { text: `found so far ${i}` }) : search(i)));
  const h = harness({ goal: 'Find where the names are used.', calls: script(steps), run: searchRun });
  const r = await h.run();
  assert.strictEqual(r.errEv, undefined, `error: ${r.errEv && r.errEv.message}`);
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(!String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(reflects(r.events), 0, 'the no-progress reflection came for a run with notes');
  assert.ok(r.answers() >= 101, `answers: ${r.answers()}`);
});

test('в) честная разведка на ceil(2N/3)-1 поисков и отчёт: без напоминания, запросы те же', async () => {
  const len = Math.ceil((N * 2) / 3) - 1;
  const steps = Array.from({ length: len }, (_, i) => search(i));
  const h = harness({ goal: 'Find where the names are used.', calls: script(steps), run: searchRun });
  const r = await h.run();
  assert.strictEqual(r.errEv, undefined, `error: ${r.errEv && r.errEv.message}`);
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(researchNudges(r.events), 0, 'a research nudge came for a short honest search');
  assert.strictEqual(reflects(r.events), 0, 'the no-progress reflection came for a short honest search');
  assert.strictEqual(r.answers(), len + 1, `answers: ${r.answers()}`);
});

test('г) чтения вперемешку с правками не режутся: 60 правок, перед каждой по два чтения', async () => {
  const files = new Map([['src/a.txt', 'v0 text']]);
  const steps = Array.from({ length: 20 }, (_, i) => [
    call('ws_read', { path: 'src/a.txt' }),
    call('ws_read', { path: `src/r${i}.txt` }),
    call('ws_edit', { path: 'src/a.txt', old_text: `v${i}`, new_text: `v${i + 1}` }),
  ]).flat();
  const h = harness({
    calls: script(steps),
    files,
    run: async (name, args, fs0) => (name === 'ws_read' ? ok(fs0.get(args.path) || `read ${args.path}`) : editRun(name, args, fs0)),
  });
  const r = await h.run();
  assert.strictEqual(r.errEv, undefined, `error: ${r.errEv && r.errEv.message}`);
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(!String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(researchNudges(r.events), 0, 'a research nudge came for reads between edits');
  assert.strictEqual(reflects(r.events), 0, 'the no-progress reflection came for reads between edits');
  assert.ok(r.answers() >= steps.length + 1, `answers: ${r.answers()}`);
});
