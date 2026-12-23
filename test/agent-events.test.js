const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const TASK = { title: 'T', role: 'agent', goal: 'Read the project files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });

// one agent run: the first answer is a read, the second is the final report; [stats] is what the fake server reports
function runWith({ stats, resultText = 'ok' }) {
  const events = [];
  let i = 0;
  const withStats = (x) => (stats ? { ...x, stats } : x);
  const script = [withStats(call('ws_read', { path: 'a.js' })), withStats({ content: 'Done.' })];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '',
    run: async () => ({ ok: true, result: resultText }),
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'qwen3:8b' }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agev-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      return script[Math.min(i++, script.length - 1)];
    },
  });
  return { eng, events };
}

test('usage: the prompt size the server reports goes out as exact context use', async () => {
  // the limit comes from the model's server (ctxlimit.js); with no answer there is no limit, not a constant
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('fetch failed'); };
  const { eng, events } = runWith({ stats: { promptTokens: 1234 } });
  try { await eng.run(TASK, (ev) => events.push(ev)); } finally { globalThis.fetch = realFetch; }
  const usage = events.filter((e) => e.type === 'usage');
  assert.ok(usage.length >= 1);
  assert.strictEqual(usage[0].ctxUsed, 1234);
  assert.strictEqual(usage[0].exact, true);
  assert.strictEqual(usage[0].ctxMax, undefined);
});

test('usage: without a count from the server the context is an estimate, exact false', async () => {
  const { eng, events } = runWith({});
  await eng.run(TASK, (ev) => events.push(ev));
  const usage = events.filter((e) => e.type === 'usage');
  assert.ok(usage.length >= 1);
  assert.strictEqual(usage[0].exact, false);
  assert.ok(usage[0].ctxUsed > 0);
});

test('action-result: the result goes out up to 4000 characters, the done card keeps 300', async () => {
  const long = 'x'.repeat(5000);
  const { eng, events } = runWith({ stats: { promptTokens: 10 }, resultText: long });
  const done = await eng.run(TASK, (ev) => events.push(ev));
  const res = events.find((e) => e.type === 'action-result');
  assert.ok(res);
  assert.strictEqual(res.result.length, 4000);
  const doneEv = events.find((e) => e.type === 'done') || done;
  if (doneEv && Array.isArray(doneEv.actions) && doneEv.actions.length) assert.strictEqual(doneEv.actions[0].result.length, 300);
});
