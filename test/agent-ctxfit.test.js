// the agent does not fail when the request outgrows the context window. The fake server counts the real
// tokens of each request (as the model does) and answers HTTP 400 "exceeds the available context size" when they do not fit.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { estimateTokens, isContextOverflow, overflowNumbers } = require('../src/main/context');
const { shrinkCallArgs, shrinkOld, compactWith, summaryInput, SHORTENED_RE } = require('../src/main/longrun');
const { runSubagent } = require('../src/main/subagent');
const { validateTask } = require('../src/main/manager');
const { toolDefinitions } = require('../src/main/workspace');

const LIMIT = 32768;
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const body = (k, size = 6000) => `${String(k).padStart(4, '0')} ${'abc def '.repeat(Math.ceil(size / 8))}`.slice(0, size);
const writeCall = (k, size) => ({ content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: `src/f${k}.txt`, content: body(k, size) } } }] });
const llamaError = (used, limit) => new Error(`llama HTTP 400: {"error":{"code":400,"message":"request (${used} tokens) exceeds the available context size (${limit} tokens), try increasing it","type":"exceed_context_size_error"}}`);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agctxfit-'));

/** The tokens the server would count: characters of the messages, their tool calls and the tools, a third each. */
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
 * The fake agent: an engine on the fake server and the fake workspace, in one chat, so a second run continues the first.
 * run(task, turns) answers the k-th agent request of that run with turns(k); [limit] is the server's window;
 * [overflow](writes) forces HTTP 400 on the next agent request when true; writes() is the count of ws_write so far.
 * The condense calls are answered with a short summary.
 */
function makeAgent({ limit = LIMIT, overflow = () => false, settings = {}, model = 'llama:main', tools = () => [] } = {}) {
  const requests = [];
  const condensed = [];
  const events = [];
  const dataDir = tmp();
  const st = { turns: () => ({ content: 'Done.' }), k: 0, wsWrites: 0 };
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools, lint: () => [],
    readText: () => '',
    run: async (name, args) => {
      if (name === 'ws_write') {
        st.wsWrites += 1;
        return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: `e${st.wsWrites}`, preview: '' } }; // an edit is progress for the agent
      }
      return { ok: true, result: `wrote ${args && args.path ? args.path : ''}` };
    },
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: model, llamaContextTokens: LIMIT, agentAudit: false, agentGate: false, ...settings }),
    dataDir,
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) {
        condensed.push(JSON.parse(JSON.stringify(req.messages)));
        // the fake summary keeps the labels of the summaries it was given, as a model keeps their facts
        const labels = String(req.messages[1].content).match(/SUMMARY#\d+/g) || [];
        return { content: [`SUMMARY#${condensed.length}`, ...labels].join(' ') };
      }
      if (req.model !== model) return { content: '' };
      const n = realTokens(req);
      if (n > limit || overflow(() => st.wsWrites)) throw llamaError(n, limit);
      requests.push({ messages: JSON.parse(JSON.stringify(req.messages)), n, ctx: req.options && req.options.num_ctx });
      const reply = st.turns(st.k);
      st.k += 1;
      return { ...reply, stats: { promptTokens: n, evalTokens: 10 } };
    },
  });
  eng.resume('chat-1', []); // the session is written to <dataDir>/sessions/chat-1.jsonl
  async function run(task, turns) {
    st.turns = turns;
    st.k = 0;
    const from = events.length;
    const done = await eng.run(task, (ev) => events.push(ev));
    const own = events.slice(from);
    return { events: own, doneEv: own.find((e) => e.type === 'done') || done };
  }
  return { run, requests, condensed, events, dataDir, wsWrites: () => st.wsWrites };
}

/** One run of a fresh agent; the result has the requests, condensations, events, the done event, the writes count and dataDir. */
async function runAgentTask({ limit = LIMIT, turns, overflow = () => false, settings = {}, task = TASK }) {
  const agent = makeAgent({ limit, overflow, settings });
  const { doneEv } = await agent.run(task, turns);
  return { requests: agent.requests, condensed: agent.condensed, events: agent.events, doneEv, wsWrites: agent.wsWrites, dataDir: agent.dataDir };
}

/** Every assistant message with tool calls is followed by its tool results, and the arguments are objects or valid JSON. */
function pairsIntact(messages) {
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (let j = 1; j <= m.tool_calls.length; j += 1) if (!messages[i + j] || messages[i + j].role !== 'tool') return false;
    for (const c of m.tool_calls) {
      const a = c.function.arguments;
      if (typeof a === 'string') JSON.parse(a);
      else if (!a || typeof a !== 'object') return false;
    }
  }
  return true;
}

test('1) 120 writes of 6000 characters reach the end: no error, every request fits or the overflow is survived', async () => {
  const r = await runAgentTask({ turns: (i) => (i < 120 ? writeCall(i) : { content: 'Done.' }) });
  assert.strictEqual(r.wsWrites(), 120);
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(r.requests.length > 0);
  assert.ok(r.requests.every((q) => q.n <= LIMIT), 'a request above the server limit went through');
  for (const q of r.requests) assert.ok(pairsIntact(q.messages), 'tool call pair broken');
});

test('2) the server window is smaller than the configured one (131072 set, 24000 on the server): reaches the end, context-overflow event', async () => {
  const r = await runAgentTask({ limit: 24000, settings: { llamaContextTokens: 131072 }, turns: (i) => (i < 40 ? writeCall(i) : { content: 'Done.' }) });
  assert.strictEqual(r.wsWrites(), 40);
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(r.events.some((e) => e.type === 'context-overflow' && !e.giveUp), 'no context-overflow event');
});

test('3) the server always overflows after 3 writes: no raw error, the report says so, 3 retries then giveUp, session saved', async () => {
  const r = await runAgentTask({ overflow: (writes) => writes() >= 3, turns: (i) => writeCall(i) });
  const retries = r.events.filter((e) => e.type === 'context-overflow' && !e.giveUp);
  const giveUp = r.events.filter((e) => e.type === 'context-overflow' && e.giveUp);
  assert.strictEqual(retries.length, 3);
  assert.strictEqual(giveUp.length, 1);
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('no longer fits'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(r.doneEv.attempts, 3, `attempts: ${r.doneEv.attempts}; done fields: ${Object.keys(r.doneEv).join(', ')}`);
  const dir = path.join(r.dataDir, 'sessions');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
  assert.strictEqual(files.length, 1, `session files in ${dir}: ${files.length}`);
  const lines = fs.readFileSync(path.join(dir, files[0]), 'utf8').split('\n').filter((l) => l.trim());
  const rows = lines.map((l, i) => {
    try { return JSON.parse(l); } catch (e) { throw new Error(`session line ${i + 1} is not JSON: ${l.slice(0, 80)}`); }
  });
  const desc = rows.map((m) => m.role + (m.tool_calls ? '(calls)' : '') + ':' + String(m.content).slice(0, 40).replace(/\n/g, ' ')).join(' | ');
  assert.strictEqual(rows[0].role, 'system', `first row role: ${rows[0].role}; rows: ${desc}`);
  assert.ok(rows.some((m) => m.role === 'user' && String(m.content).includes('[Progress so far')), `no user message with "[Progress so far"; rows: ${desc}`);
  const writes = rows.flatMap((m) => (m.tool_calls || []).filter((c) => c.function.name === 'ws_write'));
  assert.ok(writes.length >= 1 && writes.length <= 3, `ws_write calls in the session file: ${writes.length}; rows: ${desc}`);
  const argsOf = (c) => (typeof c.function.arguments === 'string' ? JSON.parse(c.function.arguments) : c.function.arguments);
  assert.ok(writes.some((c) => argsOf(c).path === 'src/f2.txt'), `no ws_write with path src/f2.txt; paths: ${writes.map((c) => argsOf(c).path).join(', ')}`);
  // a stop that is not a report adds the state of the run after the report
  const last = rows[rows.length - 1];
  assert.ok(last.role === 'user' && String(last.content).startsWith('[State of the run when it ended: context]'), `last row: ${last.role}: ${String(last.content).slice(0, 120)}`);
  const before = rows[rows.length - 2];
  assert.ok(before.role === 'assistant' && String(before.content).includes('no longer fits'), `row before the state: ${before.role}: ${String(before.content).slice(0, 120)}`);
});

test('4) a short task (3 writes of 6000 characters): arguments intact, no mark, each request starts with the previous one', async () => {
  const r = await runAgentTask({ turns: (i) => (i < 3 ? writeCall(i) : { content: 'Done.' }) });
  assert.strictEqual(r.wsWrites(), 3);
  for (const q of r.requests) assert.ok(!JSON.stringify(q.messages).includes('hub shortened'), 'mark found in a request');
  const last = r.requests[r.requests.length - 1].messages;
  for (let i = 0; i < 3; i += 1) {
    const found = last.find((m) => m.role === 'assistant' && m.tool_calls && m.tool_calls[0].function.arguments.path === `src/f${i}.txt`);
    assert.ok(found, `write ${i} missing`);
    assert.strictEqual(found.tool_calls[0].function.arguments.content, body(i));
  }
  for (let q = 1; q < r.requests.length; q += 1) {
    const prev = r.requests[q - 1].messages;
    assert.deepStrictEqual(r.requests[q].messages.slice(0, prev.length), prev);
  }
});

test('5) three condensations in a row on a small window: the last request has the goal, the summary and the notes', async () => {
  const LOW = 16000;
  const r = await runAgentTask({
    limit: LOW,
    settings: { llamaContextTokens: LOW },
    turns: (i) => {
      if (i === 0) return { content: '', toolCalls: [{ function: { name: 'ws_note', arguments: { text: 'NOTE-ALPHA keep this' } } }] };
      return i <= 60 ? writeCall(i) : { content: 'Done.' };
    },
  });
  assert.ok(r.condensed.length >= 3, `condensations: ${r.condensed.length}`);
  const third = r.condensed[2][r.condensed[2].length - 1].content;
  assert.ok(third.includes('EARLIER SUMMARY'), 'third condensation input has no EARLIER SUMMARY');
  assert.ok(third.includes('SUMMARY#1'), 'the label of the first summary is not in the third condensation input');
  const last = JSON.stringify(r.requests[r.requests.length - 1].messages);
  assert.ok(last.includes('GOAL: Write the files.'), 'goal missing in the last request');
  assert.ok(last.includes('SUMMARY#'), 'summary missing in the last request');
  assert.ok(last.includes('NOTE-ALPHA keep this'), 'notes missing in the last request');
});

test('5b) a continued session: a second run in the same chat with 60 writes on a small window keeps its goal whole in the last request', async () => {
  const LOW = 16000;
  const agent = makeAgent({ limit: LOW, settings: { llamaContextTokens: LOW } });
  const first = await agent.run({ ...TASK, goal: 'first job' }, () => ({ content: 'First done.' }));
  assert.strictEqual(first.doneEv.type, 'done');
  const before = agent.condensed.length;
  const second = await agent.run({ ...TASK, goal: 'SECOND-GOAL-MARK' }, (i) => (i < 60 ? writeCall(i) : { content: 'Done.' }));
  assert.strictEqual(second.doneEv.type, 'done', String(second.doneEv.content).slice(0, 300));
  assert.ok(agent.condensed.length - before >= 2, `condensations in the second run: ${agent.condensed.length - before}`);
  const last = agent.requests[agent.requests.length - 1].messages;
  // the fake summary never repeats the goal, so the goal must be in a user message of its own
  const inUser = last.filter((m) => m.role === 'user' && String(m.content).includes('SECOND-GOAL-MARK') && !String(m.content).startsWith('[Progress so far'));
  assert.ok(inUser.length >= 1, `goal not in a user message of the last request; user texts: ${last.filter((m) => m.role === 'user').map((m) => String(m.content).slice(0, 80)).join(' | ')}`);
});

test('5c) a write with the hub mark is refused: no workspace write, the next request has "Refused:", then the report', async () => {
  const marked = { content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: 'src/marked.txt', content: 'kept line\n…[hub shortened 100 chars of this old argument; this is NOT the file content]…\nend' } } }] };
  const agent = makeAgent();
  const r = await agent.run(TASK, (i) => (i === 0 ? marked : { content: 'Done.' }));
  assert.strictEqual(agent.wsWrites(), 0, 'workspace.run was called for the marked write');
  assert.strictEqual(r.doneEv.type, 'done');
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(agent.requests.length >= 2, `requests: ${agent.requests.length}`);
  const next = agent.requests[1].messages;
  const refusal = next.find((m) => m.role === 'tool' && String(m.content).includes('Refused:'));
  assert.ok(refusal, `no tool result with "Refused:" in the next request: ${next.filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 60)).join(' | ')}`);
});

test('6) unit: estimateTokens counts tool calls, thinking and tools; the old count stays the same without them', () => {
  assert.strictEqual(estimateTokens([{ content: 'abc' }]), Math.ceil((3 + 8) / 3.2));
  const big = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_write', arguments: { path: 'a', content: 'x'.repeat(3000) } } }] };
  assert.ok(estimateTokens([big]) > estimateTokens([{ role: 'assistant', content: '' }]) + 800);
  const str = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_write', arguments: JSON.stringify({ content: 'x'.repeat(3000) }) } }] };
  assert.ok(Math.abs(estimateTokens([str]) - estimateTokens([big])) < 50);
  assert.ok(estimateTokens([{ role: 'assistant', content: '', thinking: 'y'.repeat(3000) }]) > 900);
  const tools = [{ type: 'function', function: { name: 'ws_write', description: 'z'.repeat(3000) } }];
  assert.ok(estimateTokens([], tools) > 900);
  assert.strictEqual(estimateTokens([{ content: 'abc' }], []), estimateTokens([{ content: 'abc' }]));
});

test('6) unit: shrinkCallArgs shortens long string values, keeps keys and paths, wraps a broken long string, is idempotent, does not mutate', () => {
  const long = 'q'.repeat(3000);
  const msgs = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'ws_write', arguments: { path: 'src/a.js', content: long } } }] },
    { role: 'tool', tool_name: 'ws_write', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_edit', arguments: JSON.stringify({ path: 'b.js', text: long }) } }] },
    { role: 'tool', tool_name: 'ws_edit', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_edit', arguments: '{broken ' + long } }] },
    { role: 'tool', tool_name: 'ws_edit', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_read', arguments: { path: 'short.js' } } }] },
    { role: 'tool', tool_name: 'ws_read', content: 'ok' },
  ];
  const before = JSON.stringify(msgs);
  const out = shrinkCallArgs(msgs, 0, 1500, 1);
  assert.strictEqual(JSON.stringify(msgs), before, 'input mutated');
  const a = out[2].tool_calls[0].function.arguments;
  assert.strictEqual(a.path, 'src/a.js');
  assert.ok(a.content.length < 1700 && SHORTENED_RE.test(a.content), 'object value not shortened');
  const b = JSON.parse(out[4].tool_calls[0].function.arguments);
  assert.strictEqual(b.path, 'b.js');
  assert.ok(SHORTENED_RE.test(b.text) && b.text.length < 1700);
  assert.strictEqual(typeof out[6].tool_calls[0].function.arguments, 'string');
  assert.ok(JSON.parse(out[6].tool_calls[0].function.arguments)._shortened.length < 1700);
  assert.strictEqual(out[8], msgs[8], 'short call must be the same object');
  assert.strictEqual(out[0], msgs[0]);
  assert.strictEqual(out[3], msgs[3]);
  assert.strictEqual(out[2].tool_calls[0].function.name, 'ws_write');
  const twice = shrinkCallArgs(out, 0, 1500, 1);
  assert.strictEqual(JSON.stringify(twice), JSON.stringify(out), 'not idempotent');
  // the window edge: the newest messages stay whole
  const kept = shrinkCallArgs(msgs, 8, 1500, 6);
  assert.strictEqual(kept[2], msgs[2]);
});

test('6) unit: shrinkOld keeps working for tool results as before', () => {
  const m = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'tool', content: 'x'.repeat(2000) }];
  assert.ok(shrinkOld(m, 0, 800, 1)[2].content.includes('…обрезано'));
});

test('6) unit: isContextOverflow recognises the server texts and the own code, not other errors', () => {
  assert.strictEqual(isContextOverflow(llamaError(40000, 32768)), true);
  assert.strictEqual(isContextOverflow(new Error('the input length exceeds the context length')), true);
  assert.strictEqual(isContextOverflow(Object.assign(new Error('too big'), { code: 'CONTEXT_TOO_LARGE' })), true);
  assert.strictEqual(isContextOverflow(new Error('prompt is too long: 40000 tokens')), true);
  assert.strictEqual(isContextOverflow(new Error('connection refused')), false);
  assert.strictEqual(isContextOverflow(new Error('llama HTTP 500: incomplete tool call')), false);
});

test('6) unit: overflowNumbers reads the used and the server limit', () => {
  assert.deepStrictEqual(overflowNumbers(llamaError(33000, 32768)), { used: 33000, limit: 32768 });
  assert.deepStrictEqual(overflowNumbers(new Error('{"n_prompt_tokens": 9000, "n_ctx": 8192}')), { used: 9000, limit: 8192 });
  assert.deepStrictEqual(overflowNumbers(new Error('the context window of 4096')), { used: null, limit: 4096 });
});

test('6) unit: summaryInput gives the last earlier summary in full, then the rest; without a summary the old transcript', () => {
  const summary = { role: 'user', content: `[Progress so far, summarised by you. Continue from here; do not redo what is done.]\nOLD-FACTS` };
  const dropped = [{ role: 'user', content: 'x' }, summary, { role: 'assistant', content: 'after-one', tool_calls: [{ function: { name: 'ws_read', arguments: { path: 'p' } } }] }];
  const text = summaryInput(dropped);
  assert.ok(text.startsWith('EARLIER SUMMARY (keep its facts):\n[Progress so far'));
  assert.ok(text.includes('OLD-FACTS'));
  assert.ok(text.includes('\n\nAFTER IT:\n') && text.includes('after-one'));
  assert.ok(!text.includes('\nx\n'), 'the part before the summary must not be sent');
  const plain = summaryInput([{ role: 'assistant', content: 'hello' }]);
  assert.ok(plain.includes('hello') && !plain.includes('EARLIER SUMMARY'));
});

test('6) unit: compactWith keeps pinned messages of the dropped part before the summary', () => {
  const msgs = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'task' },
    { role: 'user', content: '[Пользователь дописал во время работы]: keep me' },
    { role: 'assistant', content: 'a1' }, { role: 'tool', content: 'r1' },
    { role: 'assistant', content: 'a2' }, { role: 'tool', content: 'r2' },
    { role: 'assistant', content: 'a3' }, { role: 'tool', content: 'r3' },
  ];
  const pinned = (m) => m.content.startsWith('[Пользователь дописал');
  const kept = compactWith(msgs, 'SUM', 4, pinned);
  assert.strictEqual(kept[2].content, msgs[2].content);
  assert.ok(kept[3].content.includes('SUM'));
  assert.ok(!compactWith(msgs, 'SUM', 4).some((m) => m.content === msgs[2].content));
});

test('7) sub-agent: a context overflow once does not end it; it answers', async () => {
  const events = [];
  let n = 0;
  const chat = async () => {
    n += 1;
    if (n === 1) throw llamaError(40000, 32768);
    return { content: 'Found it at a.js:1', toolCalls: [] };
  };
  const ws = { run: async () => ({ ok: true, result: '' }) };
  const out = await runSubagent({ goal: 'Find x', scope: '', chat, model: 'qwen3:8b', settings: defaults(), workspace: ws, signal: undefined, emit: (e) => events.push(e), maxSteps: 5 });
  assert.strictEqual(out.summary, 'Found it at a.js:1');
  assert.ok(events.some((e) => e.type === 'subagent' && e.phase === 'context-overflow'));
});

test('7) sub-agent: overflow that never goes away ends with the stop text', async () => {
  const chat = async () => { throw llamaError(40000, 32768); };
  const ws = { run: async () => ({ ok: true, result: '' }) };
  const out = await runSubagent({ goal: 'Find x', scope: '', chat, model: 'qwen3:8b', settings: defaults(), workspace: ws, signal: undefined, emit: () => {}, maxSteps: 5 });
  assert.ok(out.summary.includes('no longer fits the context window'));
});

test('8) operator: one overflow does not end the run', async () => {
  const operatorTask = validateTask({ title: 'Look', role: 'operator', goal: 'Check the page', inputs: [], constraints: [], acceptance: [], output_format: 'short report' });
  const operator = {
    tools: () => [{ type: 'function', function: { name: 'search_internet', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } }],
    allowedFolders: () => [], begin() {}, bindTaint() {},
    run: async () => ({ ok: true, result: 'results' }),
  };
  let n = 0;
  const chat = async (req) => {
    if (!req.tools) return { content: 'final' };
    n += 1;
    if (n === 1) throw llamaError(40000, 32768);
    return { content: 'Operator report', toolCalls: [] };
  };
  const eng = createEngine({ getSettings: () => ({ ...defaults(), gpuLock: false, allowComputerActions: true }), dataDir: tmp(), operator, chat });
  const events = [];
  const done = await eng.run(operatorTask, (ev) => events.push(ev));
  const doneEv = events.find((e) => e.type === 'done') || done;
  assert.ok(String(doneEv.content).includes('Operator report'), String(doneEv.content).slice(0, 300));
  assert.ok(!events.some((e) => e.type === 'error' && /exceeds/.test(String(e.message || ''))));
});

// a short task keeps the window of main (8192) while the whole request fits in it, the calls and the tools included.
const OLLAMA = 'qwen3:8b';
const ollamaSettings = { contextTokens: 32768 };

test('9) short task on Ollama with the workspace tools: every request has num_ctx 8192, as on main', async () => {
  const agent = makeAgent({ model: OLLAMA, settings: ollamaSettings, tools: () => toolDefinitions(true, false, false) });
  const { doneEv } = await agent.run(TASK, (k) => (k < 2 ? writeCall(k, 2500) : { content: 'Done.' }));
  assert.strictEqual(doneEv.type, 'done');
  assert.ok(agent.requests.length >= 3, `requests: ${agent.requests.length}`);
  for (const q of agent.requests) assert.strictEqual(q.ctx, 8192, `num_ctx of a request: ${q.ctx}`);
});

test('10) after a write of 40000 characters the next request has num_ctx above 8192', async () => {
  const agent = makeAgent({ model: OLLAMA, settings: ollamaSettings, tools: () => toolDefinitions(true, false, false) });
  const { doneEv } = await agent.run(TASK, (k) => (k === 0 ? writeCall(0, 40000) : { content: 'Done.' }));
  assert.strictEqual(doneEv.type, 'done');
  assert.ok(agent.requests.length >= 2, `requests: ${agent.requests.length}`);
  assert.strictEqual(agent.requests[0].ctx, 8192);
  assert.ok(agent.requests[1].ctx > 8192, `num_ctx of the next request: ${agent.requests[1].ctx}`);
});
