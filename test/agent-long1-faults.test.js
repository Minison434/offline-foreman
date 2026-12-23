// один сбой связи или 5xx не обрывает прогон голой ошибкой.
// Сервер-подделка роняет отдельные запросы агента (fetch failed, HTTP 503/500, нечитаемый вызов, таймаут, 401).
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
const body = (k, size = 600) => `${String(k).padStart(4, '0')} ${'abc def '.repeat(Math.ceil(size / 8))}`.slice(0, size);
const writeCall = (k) => ({ content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: `src/f${k}.txt`, content: body(k) } } }] });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agfaults-'));

/**
 * Fake agent. fault(writes) returns an Error to throw on the agent request that comes when `writes` files are written, or null.
 * failed collects the requests the server refused (as messages), requests the answered ones; ensures counts ensureServer calls.
 */
function makeFaulty({ fault = () => null, turns = (k) => ({ content: 'Done.' }), retryDelays, ensureServer, signal } = {}) {
  const requests = [];
  const failed = [];
  const ensures = [];
  const events = [];
  const dataDir = tmp();
  const st = { k: 0, wsWrites: 0, turns };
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
      const reply = st.turns(st.k);
      st.k += 1;
      return { ...reply, stats: { promptTokens: 100, evalTokens: 10 } };
    },
  };
  if (retryDelays) opts.retryDelays = retryDelays;
  if (ensureServer) opts.ensureServer = ensureServer;
  else opts.ensureServer = async (model) => { ensures.push(model); };
  const eng = createEngine(opts);
  eng.resume('chat-1', []);
  return {
    async run() {
      st.k = 0;
      const done = await eng.run(TASK, (ev) => events.push(ev), signal);
      return { events, doneEv: events.filter((e) => e.type === 'done').pop() || done, errEv: events.filter((e) => e.type === 'error').pop() };
    },
    requests, failed, ensures, events, dataDir, wsWrites: () => st.wsWrites,
  };
}

test('а) one fetch failed in the middle of 5 writes: the work reaches the end, one server-retry, the retry equals the refused request', async () => {
  let once = false;
  const a = makeFaulty({
    retryDelays: [1, 1, 1],
    fault: (writes) => {
      if (writes === 3 && !once) { once = true; return new Error('fetch failed'); }
      return null;
    },
    turns: (k) => (k < 5 ? writeCall(k) : { content: 'Done.' }),
  });
  const r = await a.run();
  assert.strictEqual(a.wsWrites(), 5);
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(a.failed.length, 1);
  const base = makeFaulty({ retryDelays: [1, 1, 1], turns: (k) => (k < 5 ? writeCall(k) : { content: 'Done.' }) });
  await base.run();
  assert.strictEqual(a.requests.length, base.requests.length, `answered requests: ${a.requests.length}, without faults: ${base.requests.length}`);
  const retries = a.events.filter((e) => e.type === 'server-retry');
  assert.strictEqual(retries.length, 1);
  assert.ok(String(retries[0].error).includes('fetch failed'), String(retries[0].error));
  assert.strictEqual(JSON.stringify(a.failed[0]), JSON.stringify(a.requests[3]), 'the retry is not the refused request');
});

test('б) HTTP 503 "loading model" twice: the work survives, ensureServer is called for the agent model', async () => {
  let left = 2;
  const a = makeFaulty({
    retryDelays: [1, 1, 1],
    fault: (writes) => {
      if (writes === 2 && left > 0) { left -= 1; return new Error('llama HTTP 503: loading model'); }
      return null;
    },
    turns: (k) => (k < 4 ? writeCall(k) : { content: 'Done.' }),
  });
  const r = await a.run();
  assert.strictEqual(a.wsWrites(), 4);
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(a.events.filter((e) => e.type === 'server-retry').length, 2);
  assert.strictEqual(a.ensures.length, 2, `ensureServer calls: ${a.ensures.length}`);
  assert.ok(a.ensures.every((m) => m === MODEL), a.ensures.join(', '));
});

test('в) HTTP 500 "CUDA error" always after 3 writes: honest done with the files and the notes, not an error', async () => {
  const a = makeFaulty({
    retryDelays: [1, 1, 1],
    fault: (writes) => (writes >= 3 ? new Error('llama HTTP 500: CUDA error') : null),
    turns: (k) => writeCall(k),
  });
  const r = await a.run();
  assert.strictEqual(r.errEv, undefined, `error event: ${r.errEv && r.errEv.message}`);
  assert.strictEqual(r.doneEv.type, 'done');
  const content = String(r.doneEv.content);
  assert.ok(content.includes('does not answer'), content.slice(0, 400));
  assert.ok(content.includes('src/f0.txt') && content.includes('src/f2.txt'), content.slice(0, 400));
  assert.ok(content.includes('(none)') || content.includes('Notes:'), content.slice(0, 400));
  assert.strictEqual(r.doneEv.verified, false);
  assert.strictEqual(r.doneEv.attempts, 3, `attempts: ${r.doneEv.attempts}`);
  assert.strictEqual(a.events.filter((e) => e.type === 'server-retry').length, 3);
  const dir = path.join(a.dataDir, 'sessions');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
  assert.ok(files.length > 0, 'session file not written');
});

test('г) 7 unreadable tool calls, each after a good step: the work reaches the end (the counter resets on a good answer)', async () => {
  const bad = new Set();
  const a = makeFaulty({
    retryDelays: [1, 1, 1],
    fault: (writes) => {
      if (writes >= 1 && writes <= 7 && !bad.has(writes)) { bad.add(writes); return new Error('llama HTTP 500: incomplete tool call'); }
      return null;
    },
    turns: (k) => (k < 10 ? writeCall(k) : { content: 'Done.' }),
  });
  const r = await a.run();
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(a.wsWrites(), 10);
  assert.strictEqual(a.events.filter((e) => e.type === 'server-retry').length, 0);
});

test('д) request timeout (TimeoutError): no retries, honest done', async () => {
  let fired = false;
  const a = makeFaulty({
    retryDelays: [1, 1, 1],
    fault: (writes) => {
      if (writes === 2 && !fired) {
        fired = true;
        const e = new Error('The operation was aborted due to timeout');
        e.name = 'TimeoutError';
        return e;
      }
      return null;
    },
    turns: (k) => writeCall(k),
  });
  const r = await a.run();
  assert.strictEqual(r.errEv, undefined, `error event: ${r.errEv && r.errEv.message}`);
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('does not answer'), String(r.doneEv.content).slice(0, 400));
  assert.strictEqual(a.failed.length, 1, `refused requests: ${a.failed.length}`);
  assert.strictEqual(a.events.filter((e) => e.type === 'server-retry').length, 0);
});

test('е) HTTP 401 "bad key": not retried, as before: an error event', async () => {
  const a = makeFaulty({
    retryDelays: [1, 1, 1],
    fault: (writes) => (writes === 1 ? new Error('llama HTTP 401: bad key') : null),
    turns: (k) => writeCall(k),
  });
  const r = await a.run();
  assert.strictEqual(a.events.filter((e) => e.type === 'server-retry').length, 0);
  assert.ok(r.errEv, 'no error event');
  assert.ok(String(r.errEv.message).includes('bad key'), String(r.errEv.message));
});

test('ж) the owner stops during the pause (retryDelays [60000]): the run ends at once', async () => {
  const ctl = new AbortController();
  const a = makeFaulty({
    retryDelays: [60000],
    signal: ctl.signal,
    fault: (writes) => (writes >= 1 ? new Error('fetch failed') : null),
    turns: (k) => writeCall(k),
  });
  const started = Date.now();
  setTimeout(() => ctl.abort(), 300);
  await a.run();
  const took = Date.now() - started;
  assert.ok(a.events.some((e) => e.type === 'server-retry'), 'no server-retry event: the pause did not start');
  assert.ok(took < 10000, `the stop waited ${took} ms`);
});
