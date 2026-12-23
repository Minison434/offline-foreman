// повторы при сбое сервера не идут против владельца.
// Сервер-подделка роняет запросы агента; остановленный владельцем сервер не поднимается, потолок 5 минут и 2 запуска,
// «Стоп» сразу, занятая видеокарта не повторяется.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const Steps = require('../src/renderer/steps');

const LIMIT = 32768;
const MODEL = 'llama:main';
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: 'Russian', source: '', subtasks: [], analysis: false };
const body = (k, size = 600) => `${String(k).padStart(4, '0')} ${'abc def '.repeat(Math.ceil(size / 8))}`.slice(0, size);
const writeCall = (k) => ({ content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: `src/f${k}.txt`, content: body(k) } } }] });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agserver2-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fake agent with a fake server. fault(writes) returns an Error for the agent request that comes after `writes` files, or null.
 * ensures collects ensureServer calls (ensureServer is slow when ensureMs is set, never ends when ensureHang is set).
 */
function rig({ fault = () => null, turns = (k) => writeCall(k), retryDelays = [1, 1, 1, 1, 1, 1], ensureMs = 0, ensureHang = false, ownerStopped, serverWaitMs, task = TASK } = {}) {
  const ensures = [];
  const events = [];
  const nodes = [];
  const failed = [];
  const requests = [];
  const dataDir = tmp();
  const st = { k: 0, wsWrites: 0 };
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async (name, args) => {
      if (name === 'ws_write') {
        st.wsWrites += 1;
        return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: `e${st.wsWrites}`, preview: '' } };
      }
      return { ok: true, result: `wrote ${args && args.path ? args.path : ''}` };
    },
  };
  const opts = {
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: MODEL, llamaContextTokens: LIMIT, agentAudit: false, agentGate: false }),
    dataDir,
    onNode: (x) => nodes.push(x),
    retryDelays,
    ensureServer: async (model) => {
      ensures.push(model);
      if (ensureHang) { if (typeof ensureHang === 'function') ensureHang(); return new Promise(() => {}); }
      if (ensureMs) await sleep(ensureMs);
    },
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) return { content: 'SUMMARY' };
      if (req.model !== MODEL) return { content: '' };
      const err = fault(st.wsWrites);
      if (err) {
        failed.push(JSON.parse(JSON.stringify(req.messages)));
        throw err;
      }
      requests.push(JSON.parse(JSON.stringify(req.messages)));
      const reply = turns(st.k);
      st.k += 1;
      return { ...reply, stats: { promptTokens: 100, evalTokens: 10 } };
    },
  };
  if (ownerStopped) opts.ownerStopped = ownerStopped;
  if (serverWaitMs !== undefined) opts.serverWaitMs = serverWaitMs;
  const eng = createEngine(opts);
  eng.resume('chat-1', []);
  return {
    async run(signal) {
      const t0 = Date.now();
      const done = await eng.run(task, (ev) => events.push(ev), signal);
      const ms = Date.now() - t0;
      return { ms, events, doneEv: events.filter((e) => e.type === 'done').pop() || done, errEv: events.filter((e) => e.type === 'error').pop() };
    },
    ensures, events, nodes, failed, requests, dataDir, wsWrites: () => st.wsWrites,
  };
}

test('а) the owner stopped the model during the run: no ensureServer, honest report in Russian, edits kept', async () => {
  let owner = false;
  const a = rig({
    fault: (writes) => {
      if (writes === 2 && !owner) { owner = true; return new Error('fetch failed'); }
      return null;
    },
    turns: (k) => (k < 5 ? writeCall(k) : { content: 'Done.' }),
    ownerStopped: () => owner,
  });
  const r = await a.run();
  assert.strictEqual(a.ensures.length, 0, `ensureServer calls: ${a.ensures.length}`);
  assert.strictEqual(r.errEv, undefined, `error event: ${r.errEv && r.errEv.message}`);
  assert.strictEqual(r.doneEv.type, 'done');
  const content = String(r.doneEv.content);
  assert.ok(content.includes('Остановлено: модель остановлена вами. Изменённые файлы: src/f0.txt, src/f1.txt; правки в проекте сохранены.'), content.slice(0, 400));
  assert.strictEqual(r.doneEv.verified, false);
  assert.strictEqual(a.events.filter((e) => e.type === 'server-retry').length, 0);
});

test('б) the server never answers: ensureServer runs exactly twice, the budget of serverWaitMs is kept, honest report', async () => {
  const a = rig({
    fault: () => new Error('fetch failed'),
    retryDelays: [1, 1, 1, 1, 1, 1],
    ensureMs: 100,
    serverWaitMs: 300,
  });
  const r = await a.run();
  assert.strictEqual(a.ensures.length, 2, `ensureServer calls: ${a.ensures.length}`);
  assert.ok(r.ms < 2000, `the run took ${r.ms} ms`);
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('does not answer'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(r.doneEv.verified, false);
});

test('в) abort during a hung ensureServer: the run returns at once, the promise of ensureServer does not break the process', async () => {
  let enter;
  const entered = new Promise((resolve) => { enter = resolve; });
  const a = rig({
    fault: () => new Error('fetch failed'),
    retryDelays: [1, 1, 1],
    ensureHang: () => enter(),
  });
  const ac = new AbortController();
  entered.then(() => setTimeout(() => { stoppedAt = Date.now(); ac.abort(); }, 50));
  let stoppedAt = 0;
  await a.run(ac.signal);
  const after = Date.now() - stoppedAt;
  assert.ok(stoppedAt > 0, 'the stop was not sent');
  assert.ok(after < 500, `the run came back ${after} ms after the stop`);
  assert.strictEqual(a.ensures.length, 1);
});

test('г) "graphics card is full" (HTTP 500 inside): no retries, no ensureServer, an error event as before', async () => {
  const a = rig({
    fault: () => new Error('The model server stopped, most likely because the graphics card is full. HTTP 500: x'),
  });
  const r = await a.run();
  assert.strictEqual(a.ensures.length, 0, `ensureServer calls: ${a.ensures.length}`);
  assert.strictEqual(a.events.filter((e) => e.type === 'server-retry').length, 0);
  assert.ok(r.errEv, 'no error event');
  assert.ok(String(r.errEv.message || r.errEv.content || '').includes('graphics card is full'), JSON.stringify(r.errEv).slice(0, 300));
});

test('д) a server that fell over (owner did not stop it): ensureServer starts it, the work goes on, the note is on the card', async () => {
  let once = false;
  const a = rig({
    fault: (writes) => {
      if (writes === 2 && !once) { once = true; return new Error('fetch failed'); }
      return null;
    },
    turns: (k) => (k < 4 ? writeCall(k) : { content: 'Done.' }),
    ownerStopped: () => false,
    retryDelays: [1, 1, 1],
  });
  const r = await a.run();
  assert.strictEqual(a.ensures.length, 1, `ensureServer calls: ${a.ensures.length}`);
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  const retry = a.events.find((e) => e.type === 'server-retry');
  assert.ok(retry, 'no server-retry event');
  assert.strictEqual(retry.of, 3);
  assert.strictEqual(retry.attempt, 1);
  const note = a.nodes.find((x) => x.note && String(x.note).includes('Сервер модели не отвечает'));
  assert.ok(note, `no note on the card: ${JSON.stringify(a.nodes).slice(0, 300)}`);
  assert.ok(/попытка 1, жду \d+ с/.test(note.note), note.note);
});

test('е) the line of the window for server-retry: Russian and English', () => {
  const ru = Steps.eventLine({ type: 'server-retry', step: 4, attempt: 2, waitMs: 5000, of: 6 }, 'ru');
  assert.deepStrictEqual(ru, { text: 'Сервер модели не отвечает: попытка 2, жду 5 с', kind: 'warn' });
  const en = Steps.eventLine({ type: 'server-retry', step: 4, attempt: 2, waitMs: 5000, of: 6 }, 'en');
  assert.deepStrictEqual(en, { text: 'The model server is not answering: attempt 2, waiting 5 s', kind: 'warn' });
});
