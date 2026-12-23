const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const task = (goal) => ({ title: 'T', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });
const isAgentCall = (m) => String(m[0].content).startsWith('You are a project agent');

/** An engine whose chat answers from the script; every chat call's messages go to seen. */
function engine({ script, seen = [], dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ags-')), settings = {} }) {
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async () => ({ ok: true, result: 'ok' }),
  };
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, ...settings }),
    dataDir,
    chat: async ({ messages }) => { seen.push(messages); const r = script[Math.min(i++, script.length - 1)]; return r; },
  });
  return { eng, dataDir };
}

const agentCalls = (seen) => seen.filter(isAgentCall);

test('a follow-up in the same chat continues the agent session; newTask starts fresh', async () => {
  const seen = [];
  const { eng } = engine({ seen, script: [{ content: 'first answer' }, { content: 'second answer' }, { content: 'third answer' }] });
  eng.resume('chat-1', []);
  await eng.run(task('Explain the module'), () => {});
  await eng.run(task('And the tests?'), () => {});
  const second = agentCalls(seen)[1];
  assert.strictEqual(second[0].role, 'system');
  assert.ok(second.some((m) => m.role === 'assistant' && m.content === 'first answer'), JSON.stringify(second));
  assert.match(second.at(-1).content, /^FOLLOW-UP from the person: /);
  assert.match(second.at(-1).content, /And the tests\?/);
  eng.newTask();
  await eng.run(task('A new job'), () => {});
  const third = agentCalls(seen)[2];
  assert.strictEqual(third.length, 2);
  assert.strictEqual(third[1].role, 'user');
  assert.doesNotMatch(third[1].content, /FOLLOW-UP/);
});

test('the session is written to sessions/<chat>.jsonl and a new engine on the same folder continues it', async () => {
  const seen1 = [];
  const { eng, dataDir } = engine({ seen: seen1, script: [{ content: 'first answer' }] });
  eng.resume('chat-1', []);
  await eng.run(task('Explain the module'), () => {});
  const file = path.join(dataDir, 'sessions', 'chat-1.jsonl');
  assert.ok(fs.existsSync(file));
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows[0].role, 'system');
  assert.strictEqual(rows.at(-1).content, 'first answer');
  const seen2 = [];
  const eng2 = createEngine({
    workspace: { enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '', run: async () => ({ ok: true, result: 'ok' }) },
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir,
    chat: async ({ messages }) => { seen2.push(messages); return { content: 'again' }; },
  });
  eng2.resume('chat-1', []);
  await eng2.run(task('Carry on'), () => {});
  const call = agentCalls(seen2)[0];
  assert.ok(call.some((m) => m.role === 'assistant' && m.content === 'first answer'), JSON.stringify(call));
  assert.match(call.at(-1).content, /^FOLLOW-UP from the person: /);
});

test('with saveChatHistory off the session stays in memory and no file is written', async () => {
  const seen = [];
  const { eng, dataDir } = engine({ seen, settings: { saveChatHistory: false }, script: [{ content: 'first answer' }, { content: 'second answer' }] });
  eng.resume('chat-2', []);
  await eng.run(task('Explain the module'), () => {});
  await eng.run(task('More'), () => {});
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'sessions')), false);
  assert.ok(agentCalls(seen)[1].some((m) => m.content === 'first answer'));
});

test('strataSessionSave: the chat is saved when another chat takes the slot; restore only when the chat does not own the slot yet, all under <chat>-agent.bin', async () => {
  const realFetch = globalThis.fetch;
  const requests = [];
  const slotCall = (url) => /\/slots\/0\?action=/.test(String(url));
  globalThis.fetch = async (url, opts) => {
    if (slotCall(url)) requests.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  try {
    const { eng } = engine({
      settings: { strataSessionSave: true, llamaServerUrl: 'http://127.0.0.1:8080/v1', agentModel: 'llama:test-model', strataSessionMinTokens: 0, strataSessionMinGrowTokens: 0 },
      script: [{ content: 'first answer' }, { content: 'second answer' }, { content: 'third answer' }],
    });
    eng.resume('chat-3', []);
    await eng.run(task('Explain the module'), () => {});
    await eng.run(task('More'), () => {});
    await new Promise((r) => setTimeout(r, 20));
    // the lazy save: the chat's state is written when another chat takes the slot, before its restore
    eng.resume('chat-5', []);
    await eng.run(task('Other chat'), () => {});
    await new Promise((r) => setTimeout(r, 20));
    const actions = requests.map((r) => r.url);
    assert.ok(actions.includes('http://127.0.0.1:8080/slots/0?action=save'), JSON.stringify(actions));
    // the first request of the chat restores (the slot is not its yet); the follow-up in the same chat does not
    assert.strictEqual(actions.filter((a) => a.endsWith('action=restore')).length, 2, JSON.stringify(actions));
    assert.strictEqual(requests[0].body.filename, 'chat-3-agent.bin', JSON.stringify(requests));
    assert.deepStrictEqual(requests.map((r) => r.body.filename), ['chat-3-agent.bin', 'chat-3-agent.bin', 'chat-5-agent.bin'], JSON.stringify(requests));
  } finally { globalThis.fetch = realFetch; }
});

test('strataSessionSave: a failing or refusing server does not stop the work', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('connection refused'); };
  try {
    const { eng } = engine({
      settings: { strataSessionSave: true, llamaServerUrl: 'http://127.0.0.1:8080', agentModel: 'llama:test-model' },
      script: [{ content: 'first answer' }, { content: 'second answer' }],
    });
    eng.resume('chat-4', []);
    const events = [];
    await eng.run(task('Explain the module'), (e) => events.push(e));
    await eng.run(task('More'), (e) => events.push(e));
    assert.strictEqual(events.filter((e) => e.type === 'done').length, 2);
  } finally { globalThis.fetch = realFetch; }
});

test('strataSessionSave off, or a model that is not llama:, makes no request', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  // the context limit asks the server for its model info (ctxlimit.js: /v1/models, Ollama /api/show); that is not a session request
  globalThis.fetch = async (url) => { if (!/\/models$|\/api\/show$/.test(String(url))) calls += 1; return { ok: true, status: 200, json: async () => ({}) }; };
  try {
    const off = engine({ settings: { strataSessionSave: false, llamaServerUrl: 'http://127.0.0.1:8080', agentModel: 'llama:test-model' }, script: [{ content: 'a' }] });
    off.eng.resume('chat-5', []);
    await off.eng.run(task('Explain the module'), () => {});
    const notLlama = engine({ settings: { strataSessionSave: true, llamaServerUrl: 'http://127.0.0.1:8080', agentModel: 'qwen-plain' }, script: [{ content: 'a' }] });
    notLlama.eng.resume('chat-6', []);
    await notLlama.eng.run(task('Explain the module'), () => {});
    assert.strictEqual(calls, 0);
  } finally { globalThis.fetch = realFetch; }
});
