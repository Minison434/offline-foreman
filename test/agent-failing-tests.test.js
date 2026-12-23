const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

test('an agent whose last test run failed is sent back instead of reporting', async () => {
  const calls = [];
  let testRuns = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => true, tools: () => [], lint: () => [], readText: () => '',
    run: async (name) => {
      calls.push(name);
      if (name === 'ws_test') {
        testRuns += 1;
        return testRuns === 1 ? { ok: false, result: 'FAILED\nAssertionError: 1 !== 2' } : { ok: true, result: 'passed' };
      }
      return { ok: true, result: 'ok', edit: { id: 'e' + calls.length, path: 'a.js', created: false, preview: '' } };
    },
  };
  const script = [
    { content: '', toolCalls: [{ function: { name: 'ws_test', arguments: {} } }] }, // fails
    { content: 'Done, the work is finished.' }, // wants to report: sent back
    { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'a.js', old_text: 'a', new_text: 'b' } } }] },
    { content: '', toolCalls: [{ function: { name: 'ws_test', arguments: {} } }] }, // passes
    { content: 'Fixed, tests pass.' },
  ];
  let i = 0;
  const eng = createEngine({ workspace: ws, getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aft-')), chat: async () => script[Math.min(i++, script.length - 1)] });
  const events = [];
  await eng.run({ title: 'T', role: 'agent', goal: 'g', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false }, (e) => events.push(e));
  assert.deepStrictEqual(calls, ['ws_test', 'ws_edit', 'ws_test']);
  const done = events.at(-1);
  assert.deepStrictEqual([done.type, done.verified, done.content], ['done', true, 'Fixed, tests pass.']);
});
