const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const TASK = { title: 'T', role: 'agent', goal: 'g', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };

test('a refused change ends the agent run with a clear reason, not after dozens of idle steps', async () => {
  let asked = 0;
  let calls = 0;
  const ws = { enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '', run: async () => { asked += 1; return { ok: false, denied: true, result: 'the person did not allow this change' }; } };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'den-')),
    chat: async () => { calls += 1; return { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'a.js', old_text: 'a', new_text: `b${calls}` } } }] }; },
  });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.match(done.content, /not allowed/);
  assert.strictEqual(done.verified, false);
  assert.deepStrictEqual(done.problems, ['the change was not allowed']);
  assert.strictEqual(asked, 2, 'the person is asked twice, then the run stops');
});
