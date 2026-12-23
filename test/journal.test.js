const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJournal } = require('../src/main/journal');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jr-'));

test('the journal keeps changes newest first and marks an undone one', () => {
  const j = createJournal(path.join(tmp(), 'journal.json'));
  j.add({ task: 'Fix', request: 'fix the bug', model: 'm', path: 'a.js', checkpoint: 'c1', preview: '- a\n+ b' });
  j.add({ task: 'Add', request: 'add a file', model: 'm', path: 'b.js', created: true, checkpoint: 'c2' });
  assert.deepStrictEqual(j.list().map((x) => x.path), ['b.js', 'a.js']);
  assert.strictEqual(j.markUndone('c1'), true);
  assert.strictEqual(j.markUndone('c1'), false);
  assert.strictEqual(j.list().find((x) => x.path === 'a.js').undone, true);
  assert.strictEqual(createJournal(path.join(tmp(), 'none.json')).list().length, 0);
});

test('every file the agent writes is journaled with its task and request', async () => {
  const j = createJournal(path.join(tmp(), 'journal.json'));
  const ws = { enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '', run: async () => ({ ok: true, result: 'changed a.js', edit: { id: 'cp1', path: 'a.js', created: false, preview: '- x\n+ y' } }) };
  let i = 0;
  const script = [{ content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'a.js', old_text: 'x', new_text: 'y' } } }] }, { content: 'done' }];
  const eng = createEngine({ journal: j, workspace: ws, getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'agent-model' }), dataDir: tmp(), chat: async () => script[Math.min(i++, 1)] });
  await eng.run({ title: 'Fix the bug', role: 'agent', goal: 'fix it', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false }, () => {});
  const e = j.list()[0];
  assert.deepStrictEqual([e.task, e.model, e.path, e.checkpoint], ['Fix the bug', 'agent-model', 'a.js', 'cp1']);
  assert.match(e.preview, /\+ y/);
});
