const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runSubagent, SUMMARY_MAX } = require('../src/main/subagent');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const Steps = require('../src/renderer/steps');

const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const text = (content) => ({ content, toolCalls: [] });
const SUB_NAMES = ['ws_tree', 'ws_search', 'ws_find', 'ws_read', 'ws_read_result'];

/** Fake chat: answers in order from [script] (a function gets the request); records a snapshot of every request. */
function fakeChat(script) {
  const requests = [];
  let i = 0;
  const chat = async (req) => {
    requests.push({ ...req, messages: JSON.parse(JSON.stringify(req.messages)), toolNames: (req.tools || []).map((t) => t.function.name) });
    const next = script[Math.min(i, script.length - 1)];
    i += 1;
    return typeof next === 'function' ? next(req) : next;
  };
  return { chat, requests };
}

/** Fake workspace: run() records the calls and answers ok with a fixed text. */
function fakeWorkspace(result = 'src/a.js:3: found') {
  const runs = [];
  return { runs, run: async (name, args) => { runs.push({ name, args }); return { ok: true, result }; } };
}

const baseArgs = (over = {}) => ({ goal: 'Where is the login check?', scope: 'src', model: 'qwen3:8b', settings: defaults(), signal: new AbortController().signal, emit: () => {}, maxSteps: 5, ...over });

test('(a) the sub-agent starts with a fresh context: exactly system and user, no history', async () => {
  const f = fakeChat([text('Found in src/a.js:3.')]);
  const r = await runSubagent(baseArgs({ chat: f.chat, workspace: fakeWorkspace() }));
  const first = f.requests[0].messages;
  assert.strictEqual(first.length, 2);
  assert.strictEqual(first[0].role, 'system');
  assert.strictEqual(first[1].role, 'user');
  assert.match(first[1].content, /Where is the login check\?/);
  assert.match(first[1].content, /src/);
  assert.match(first[0].content, /read-only research sub-agent/);
  assert.strictEqual(r.summary, 'Found in src/a.js:3.');
});

test('(a2) the sub-agent gets only the read tools, never ws_task', async () => {
  const f = fakeChat([text('ok')]);
  await runSubagent(baseArgs({ chat: f.chat, workspace: fakeWorkspace() }));
  assert.deepStrictEqual([...f.requests[0].toolNames].sort(), [...SUB_NAMES].sort());
});

test('(b) changing tools are refused and workspace.run is not called for them', async () => {
  const ws = fakeWorkspace();
  const f = fakeChat([
    { content: '', toolCalls: [
      { function: { name: 'ws_edit', arguments: { path: 'a.js', old_text: 'x', new_text: 'y' } } },
      { function: { name: 'ws_write', arguments: { path: 'b.js', content: 'z' } } },
      { function: { name: 'ws_run', arguments: { command: 'npm test' } } },
      { function: { name: 'ws_task', arguments: { goal: 'nested' } } },
    ] },
    text('done'),
  ]);
  const events = [];
  await runSubagent(baseArgs({ chat: f.chat, workspace: ws, emit: (e) => events.push(e) }));
  assert.deepStrictEqual(ws.runs, []);
  const results = f.requests[1].messages.filter((m) => m.role === 'tool');
  assert.strictEqual(results.length, 4);
  for (const m of results) assert.strictEqual(m.content, 'read-only sub-agent: tool not available');
  assert.ok(events.some((e) => e.type === 'action-result' && e.ok === false));
});

test('(b2) a read tool is run through workspace.run', async () => {
  const ws = fakeWorkspace();
  const f = fakeChat([call('ws_search', { query: 'login' }), text('done')]);
  await runSubagent(baseArgs({ chat: f.chat, workspace: ws }));
  assert.deepStrictEqual(ws.runs, [{ name: 'ws_search', args: { query: 'login' } }]);
});

test('(c) at the step limit a last request without tools asks for the summary, marked (step limit)', async () => {
  const ws = fakeWorkspace();
  const f = fakeChat([
    call('ws_read', { path: 'a.js' }),
    (req) => (req.tools ? call('ws_read', { path: 'a.js' }) : text('So far: src/a.js:3.')),
  ]);
  const r = await runSubagent(baseArgs({ chat: f.chat, workspace: ws, maxSteps: 3 }));
  assert.strictEqual(ws.runs.length, 3);
  assert.strictEqual(f.requests.length, 4);
  const last = f.requests[3];
  assert.deepStrictEqual(last.toolNames, []);
  assert.match(last.messages[last.messages.length - 1].content, /Summarize what you found so far/);
  assert.ok(r.summary.endsWith('(step limit)'), r.summary);
  assert.match(r.summary, /So far: src\/a\.js:3\./);
  assert.strictEqual(r.steps, 3);
});

test('(d) the summary is cut to 2000 characters, also with the step-limit note', async () => {
  const f = fakeChat([text('x'.repeat(5000))]);
  const r = await runSubagent(baseArgs({ chat: f.chat, workspace: fakeWorkspace() }));
  assert.ok(r.summary.length <= SUMMARY_MAX, String(r.summary.length));
  assert.strictEqual(SUMMARY_MAX, 2000);

  const g = fakeChat([call('ws_read', { path: 'a.js' }), (req) => (req.tools ? call('ws_read', { path: 'a.js' }) : text('y'.repeat(5000)))]);
  const r2 = await runSubagent(baseArgs({ chat: g.chat, workspace: fakeWorkspace(), maxSteps: 1 }));
  assert.ok(r2.summary.length <= SUMMARY_MAX, String(r2.summary.length));
  assert.ok(r2.summary.endsWith('(step limit)'));
});

test('(e) action and subagent events carry parent: task', async () => {
  const events = [];
  const f = fakeChat([call('ws_find', { pattern: 'login' }), text('found')]);
  await runSubagent(baseArgs({ chat: f.chat, workspace: fakeWorkspace(), emit: (e) => events.push(e) }));
  const acts = events.filter((e) => e.type === 'action');
  assert.strictEqual(acts.length, 1);
  assert.strictEqual(acts[0].name, 'ws_find');
  assert.strictEqual(acts[0].parent, 'task');
  const sub = events.filter((e) => e.type === 'subagent');
  assert.deepStrictEqual(sub.map((e) => e.phase), ['start', 'done']);
  for (const e of sub) assert.strictEqual(e.parent, 'task');
  assert.strictEqual(sub[1].summary, 'found');
});

test('(g) a stop signal stops the sub-agent before its next request', async () => {
  const ac = new AbortController();
  ac.abort();
  const f = fakeChat([text('never')]);
  await assert.rejects(runSubagent(baseArgs({ chat: f.chat, workspace: fakeWorkspace(), signal: ac.signal })), /stopped/);
  assert.strictEqual(f.requests.length, 0);
});

test('(f) the main agent gets the summary of ws_task as the result; the sub-agent sees no main history', async () => {
  const MARK = 'MAIN-HISTORY-MARK-7731';
  const events = [];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async (name) => (name === 'ws_read' ? { ok: true, result: 'line 1' } : { ok: true, result: 'src/a.js:3: login' }),
  };
  const mainCalls = [];
  const subSeen = [];
  const chat = async (req) => {
    if (req.format) return { content: JSON.stringify({ unmet: [] }) };
    const sys = String(req.messages[0].content);
    if (/read-only research sub-agent/.test(sys)) {
      subSeen.push(JSON.stringify(req.messages));
      if (req.tools && !req.messages.some((m) => m.role === 'tool')) return call('ws_read', { path: 'src/a.js', start: 1, end: 5 });
      return text('Login check: src/a.js:3.');
    }
    mainCalls.push(JSON.parse(JSON.stringify(req.messages)));
    return mainCalls.length === 1 ? call('ws_task', { goal: 'find login check', scope: 'src' }) : text('Final report.');
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'qwen3:8b' }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'subag-')),
    chat,
  });
  const task = { title: 'T', role: 'agent', goal: `Look around the project. ${MARK}`, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  await eng.run(task, (ev) => events.push(ev));
  const second = mainCalls[1];
  const tool = second.find((m) => m.role === 'tool' && m.tool_name === 'ws_task');
  assert.ok(tool, 'main agent gets the ws_task result');
  assert.strictEqual(tool.content, 'Login check: src/a.js:3.');
  const sub = events.filter((e) => e.parent === 'task');
  assert.ok(sub.some((e) => e.type === 'action' && e.name === 'ws_read'));
  assert.ok(sub.some((e) => e.type === 'subagent' && e.phase === 'done'));
  // the sub-agent's own requests never contain the main agent's history
  assert.ok(subSeen.length >= 2);
  for (const m of subSeen) assert.ok(!m.includes(MARK), 'sub-agent request has the main history');
  assert.strictEqual(events.filter((e) => e.type === 'subagent').length, 2);
});

test('steps: a ws_task line and the nested check', () => {
  assert.strictEqual(Steps.stepLine('ws_task', { goal: 'find login' }, 'en'), 'Sub-agent searches: find login');
  assert.strictEqual(Steps.isNested({ type: 'action', parent: 'task' }), true);
  assert.strictEqual(Steps.isNested({ type: 'action' }), false);
  assert.strictEqual(Steps.isNested(null), false);
});
