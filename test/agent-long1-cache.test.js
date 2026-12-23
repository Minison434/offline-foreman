// с настройкой agentStableTail запрос агента только дописывается.
// Заметки и план не лежат хвостом каждого запроса: их текст в результатах ws_note/ws_plan, полный блок — отдельным
// сообщением после сводки и раз в 20 ходов. shrinkOld — только под давлением (больше половины окна).
// Сервер-подделка считает настоящие токены запроса и отдаёт пересказ по запросу сжатия.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const SMALL = 32768;
const BIG = 131072;
const STATE_PREFIX = '[Your plan and notes so far]';
const PROGRESS_START = '[Progress so far';
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const TOOLS = ['ws_read', 'ws_write'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }));
const body = (k, size) => `${String(k).padStart(4, '0')} ${'abc def '.repeat(Math.ceil(size / 8))}`.slice(0, size);
const call = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const RESULT_CHARS = { ws_read: 4000, ws_write: 30, ws_note: 90, ws_plan: 200 }; // the results the engine adds after a reply
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agstable-'));

/** Tokens as the server counts them: characters of the messages, their tool calls and the tools, a third each. */
function realTokens(req) {
  let n = 0;
  for (const m of req.messages) {
    n += String(m.content ?? '').length;
    if (m.tool_calls) n += JSON.stringify(m.tool_calls).length;
  }
  if (req.tools && req.tools.length) n += JSON.stringify(req.tools).length;
  return Math.ceil(n / 3);
}

/**
 * Plan at step 0, then per three steps: a note, a read of 4000 characters, a write of 3000 characters; 60 steps, then the answer.
 */
function script(k) {
  if (k === 0) return call('ws_plan', { items: ['item-A', 'item-B', 'item-C'] });
  if (k >= 60) return { content: 'Done.' };
  const m = k % 3;
  if (m === 1) return call('ws_note', { text: `note-${k} ${'n'.repeat(60)}` });
  if (m === 2) return call('ws_read', { path: `src/r${k}.txt` });
  return call('ws_write', { path: `src/w${k}.txt`, content: body(k, 3000) });
}

function makeAgent({ limit, stable }) {
  const requests = [];
  const condensed = [];
  const events = [];
  const dataDir = tmp();
  const st = { turns: script, k: 0 };
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => TOOLS, lint: () => [],
    readText: () => '',
    run: async (name, args) => {
      if (name === 'ws_read') return { ok: true, result: body(Number(String(args.path).replace(/\D/g, '')), 4000) };
      if (name === 'ws_write') return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: `e${args.path}`, preview: '' } };
      return { ok: true, result: `ran ${name}` };
    },
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({
      ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', llamaContextTokens: limit,
      agentAudit: false, agentGate: false, planRequireMatrix: false, agentStopTests: false, agentStableTail: stable,
    }),
    dataDir,
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) {
        condensed.push(true);
        return { content: `SUMMARY#${condensed.length}` };
      }
      if (req.model !== 'llama:main') return { content: '' };
      const n = realTokens(req);
      if (n > limit) throw new Error(`llama HTTP 400: request (${n} tokens) exceeds the available context size (${limit} tokens)`);
      requests.push({ messages: JSON.parse(JSON.stringify(req.messages)), n, condensedSoFar: condensed.length, growth: 0 });
      const reply = st.turns(st.k);
      st.k += 1;
      // what the next step adds before its check: the reply and the results of its calls (tokens, a third each)
      const names = (reply.toolCalls || []).map((c) => c.function.name);
      requests[requests.length - 1].growth = Math.ceil((JSON.stringify(reply.toolCalls || []).length + names.reduce((x, nm) => x + (RESULT_CHARS[nm] || 0), 0)) / 3);
      return { ...reply, stats: { promptTokens: n, evalTokens: 10 } };
    },
  });
  eng.resume('chat-1', []);
  return { eng, requests, condensed, events, run: async () => { const d = await eng.run(TASK, (ev) => events.push(ev)); return events.find((e) => e.type === 'done') || d; } };
}

/** The earlier request is a prefix of the later one, message by message, byte for byte. */
function isPrefix(prev, cur) {
  if (cur.length < prev.length) return false;
  return prev.every((m, j) => JSON.stringify(m) === JSON.stringify(cur[j]));
}

test('stable: при включённой настройке каждый запрос продолжает предыдущий побайтно, кроме сжатия и давления выше половины окна', async () => {
  const a = makeAgent({ limit: SMALL, stable: true });
  const done = await a.run();
  assert.strictEqual(done.type, 'done', JSON.stringify(done).slice(0, 300));
  const reqs = a.requests;
  assert.ok(reqs.length >= 60, `requests: ${reqs.length}`);
  assert.ok(a.condensed.length > 0, 'the small window must condense at least once');
  for (let i = 1; i < reqs.length; i += 1) {
    const prev = reqs[i - 1];
    const cur = reqs[i];
    if (isPrefix(prev.messages, cur.messages)) continue;
    const condensedNow = cur.condensedSoFar !== prev.condensedSoFar;
    const atCheck = prev.n + prev.growth; // the size the step checks against the half of the window
    assert.ok(condensedNow || atCheck > (SMALL - 6000) / 2, `request ${i}: the old part changed with no condense and under half of the window (${atCheck} tokens)`);
  }
});

test('stable: на большом окне 131072 ни одного исключения, пересказчик не вызывается', async () => {
  const a = makeAgent({ limit: BIG, stable: true });
  const done = await a.run();
  assert.strictEqual(done.type, 'done', JSON.stringify(done).slice(0, 300));
  assert.strictEqual(a.condensed.length, 0, 'no condense on the big window');
  const reqs = a.requests;
  for (let i = 1; i < reqs.length; i += 1) {
    assert.ok(reqs[i - 1].n + reqs[i - 1].growth <= (BIG - 6000) / 2, `request ${i - 1} is above half of the window (${reqs[i - 1].n + reqs[i - 1].growth})`);
    assert.ok(isPrefix(reqs[i - 1].messages, reqs[i].messages), `request ${i} does not extend request ${i - 1}`);
  }
});

test('stable: план и заметки есть в результатах ws_plan и ws_note', async () => {
  const a = makeAgent({ limit: BIG, stable: true });
  await a.run();
  const later = a.requests[2].messages; // after the plan call (step 1) and the first note (step 2)
  const toolTexts = later.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.ok(toolTexts.some((t) => t.includes('item-A') && t.includes('item-C')), 'ws_plan result has no plan block');
  assert.ok(toolTexts.some((t) => t.includes('note-1 ')), 'ws_note result has no note text');
});

test('stable: на ~20-м ходу в запросе есть напоминание с планом и заметками', async () => {
  const a = makeAgent({ limit: BIG, stable: true });
  await a.run();
  const at = [19, 20].map((i) => a.requests[i] && a.requests[i].messages.some((m) => m.role === 'user' && String(m.content).startsWith(STATE_PREFIX)));
  assert.ok(at.some(Boolean), 'no reminder in requests 20 and 21');
});

test('stable: после сжатия блок плана и заметок стоит сразу за сводкой', async () => {
  const a = makeAgent({ limit: SMALL, stable: true });
  await a.run();
  const reqs = a.requests;
  let checked = 0;
  for (let i = 1; i < reqs.length; i += 1) {
    if (reqs[i].condensedSoFar === reqs[i - 1].condensedSoFar) continue;
    const ms = reqs[i].messages;
    const p = ms.findIndex((m) => m.role === 'user' && String(m.content).startsWith(PROGRESS_START));
    assert.ok(p >= 0, `request ${i}: no summary after a condense`);
    assert.ok(String(ms[p + 1].content).startsWith(STATE_PREFIX), `request ${i}: the state block is not right after the summary`);
    checked += 1;
  }
  assert.ok(checked > 0, 'no condense was seen');
});

test('выключено: хвост запроса — план и заметки отдельными сообщениями, как раньше', async () => {
  const a = makeAgent({ limit: BIG, stable: false });
  await a.run();
  const reqs = a.requests;
  for (let i = 3; i < reqs.length; i += 1) {
    const last = reqs[i].messages[reqs[i].messages.length - 1];
    assert.strictEqual(last.role, 'user', `request ${i}: the last message is not the user tail`);
    assert.ok(String(last.content).includes('item-A'), `request ${i}: the plan is not the tail`);
  }
  assert.ok(reqs[reqs.length - 1].messages.some((m) => m.role === 'user' && String(m.content).startsWith('YOUR WORKING NOTES')), 'no notes block in the tail');
  assert.ok(!reqs.some((r) => r.messages.some((m) => String(m.content).startsWith(STATE_PREFIX))), 'the state block appears with the setting off');
});
