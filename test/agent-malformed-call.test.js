const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const TASK = { title: 'T', role: 'agent', goal: 'g', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const ws = { enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '', run: async () => ({ ok: true, result: 'ok' }) };

function engine(script) {
  let i = 0;
  return createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'mal-')),
    chat: async () => { const r = script[Math.min(i++, script.length - 1)]; if (r instanceof Error) throw r; return r; },
  });
}

test('a tool call the server could not parse is retried, and the work goes on', async () => {
  const eng = engine([
    new Error('HTTP 500: {"error":"incomplete GLM tool call: XML syntax error on line 17"}'),
    { content: 'Finished after the retry.' },
  ]);
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).content, 'Finished after the retry.');
});

test('other errors still end the task, and endless malformed calls stop after a few retries', async () => {
  const other = engine([new Error('HTTP 404: model not found')]);
  const e1 = [];
  await other.run(TASK, (e) => e1.push(e));
  assert.strictEqual(e1.at(-1).type, 'error');
  const bad = engine([new Error('incomplete tool call: XML syntax error')]);
  const e2 = [];
  await bad.run(TASK, (e) => e2.push(e));
  assert.strictEqual(e2.at(-1).type, 'error');
  assert.ok(e2.filter((e) => e.type === 'nudge').length === 6, 'six retries, then the error');
});
