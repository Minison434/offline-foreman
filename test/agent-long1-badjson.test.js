// аргументы вызова, которые не читаются как JSON, не запускают инструмент.
// Модель получает понятный отказ «аргументы не JSON, повтори вызов», а не EISDIR от чтения по битому пути.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { runSubagent } = require('../src/main/subagent');

const LIMIT = 32768;
const MODEL = 'llama:main';
const TASK = { title: 'T', role: 'agent', goal: 'Read the file.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agbadjson-'));

// the first answer carries a broken call (args as given), the second one is a report
function makeEngine(badArgs) {
  const requests = [];
  const ran = [];
  let k = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async (name, args) => { ran.push({ name, args }); return { ok: true, result: `ran ${name}` }; },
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
      const reply = k === 0
        ? { content: '', toolCalls: [{ function: { name: 'ws_read', arguments: badArgs } }] }
        : { content: 'Report: done.' };
      k += 1;
      return { ...reply, stats: { promptTokens: 100, evalTokens: 10 } };
    },
  });
  eng.resume('chat-1', []);
  return { eng, requests, ran };
}

test('ws_read with a broken JSON object is not run; the next request has the not valid JSON result', async () => {
  const { eng, requests, ran } = makeEngine({ _raw: '{"path":' });
  await eng.run(TASK, () => {});
  assert.equal(ran.filter((c) => c.name === 'ws_read').length, 0, 'workspace.run is not called for ws_read');
  assert.ok(requests.length >= 2, 'the agent asks the model again');
  const toolMsgs = requests[1].filter((m) => m.role === 'tool');
  assert.ok(toolMsgs.some((m) => /not valid JSON/.test(String(m.content))), 'the tool result says the arguments are not valid JSON');
});

test('ws_read with args as a string that does not parse is not run either', async () => {
  const { eng, requests, ran } = makeEngine('{"path":');
  await eng.run(TASK, () => {});
  assert.equal(ran.filter((c) => c.name === 'ws_read').length, 0, 'workspace.run is not called for ws_read');
  const toolMsgs = requests[1].filter((m) => m.role === 'tool');
  assert.ok(toolMsgs.some((m) => /not valid JSON/.test(String(m.content))));
});

test('sub-agent: a call with broken JSON args is not run, the answer says not valid JSON', async () => {
  const ran = [];
  const seen = [];
  let k = 0;
  const workspace = { run: async (name, args) => { ran.push(name); return { ok: true, result: 'x' }; } };
  const chat = async (req) => {
    seen.push(JSON.parse(JSON.stringify(req.messages)));
    k += 1;
    if (k === 1) return { content: '', toolCalls: [{ function: { name: 'ws_read', arguments: { _raw: '{"path":' } } }] };
    return { content: 'Summary: nothing.' };
  };
  const res = await runSubagent({ goal: 'g', chat, model: MODEL, settings: defaults(), workspace, emit: () => {}, maxSteps: 5 });
  assert.equal(ran.length, 0, 'workspace.run is not called');
  assert.ok(seen[1].some((m) => m.role === 'tool' && /not valid JSON/.test(String(m.content))));
  assert.match(res.summary, /Summary: nothing\./);
});
