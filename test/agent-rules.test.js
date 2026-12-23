const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const task = (goal) => ({ title: 'T', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'arules-'));

function engineIn(root, script, seen, onStep = () => {}) {
  const ws = {
    enabled: () => true, root: () => root, canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async () => ({ ok: true, result: 'text' }),
  };
  let i = 0;
  return createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir: tmpRoot(),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      seen.push(req.messages);
      onStep(i);
      return script[Math.min(i++, script.length - 1)];
    },
  });
}

test('project rules from AGENTS.md reach the system prompt as one block at the end', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Always use tabs.');
  const seen = [];
  const eng = engineIn(root, [{ content: 'Done.' }], seen);
  await eng.run(task('Where is the tab width set?'), () => {});
  const sys = seen[0][0].content;
  assert.strictEqual(seen[0][0].role, 'system');
  assert.ok(sys.includes('Project rules'));
  assert.ok(sys.includes('Always use tabs.'));
  assert.ok(sys.endsWith('Always use tabs.'));
});

test('the system prompt is the same in every step of a run, and a rules change during the run does not reach it', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'First rule.');
  const seen = [];
  const eng = engineIn(root, [call('ws_read', { path: 'a.js' }), call('ws_read', { path: 'a.js' }), { content: 'Done.' }], seen, (step) => {
    if (step === 0) fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Second rule.');
  });
  await eng.run(task('Where is it?'), () => {});
  assert.ok(seen.length >= 3);
  const systems = seen.map((m) => m[0].content);
  assert.ok(systems.every((x) => x === systems[0]));
  assert.ok(systems[0].includes('First rule.'));
  assert.ok(!systems[0].includes('Second rule.'));
});

test('no rules file: the system prompt has no Project rules block', async () => {
  const seen = [];
  const eng = engineIn(tmpRoot(), [{ content: 'Done.' }], seen);
  await eng.run(task('Where is it?'), () => {});
  assert.ok(!seen[0][0].content.includes('Project rules'));
});

test('ws_remember with consent writes the fact to .localhub/rules.md under Learned', async () => {
  const root = tmpRoot();
  const asked = [];
  const ws = createWorkspace({
    getSettings: () => ({ workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true }),
    deps: { confirmEdit: async (title, detail) => { asked.push([title, detail]); return true; } },
    checkpointDir: tmpRoot(),
  });
  const r = await ws.execute('ws_remember', { text: 'Tests use node:test only.' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0][0], /rules\.md/);
  const file = fs.readFileSync(path.join(root, '.localhub', 'rules.md'), 'utf8');
  assert.match(file, /## Learned\n- Tests use node:test only\./);
});

test('ws_remember refused by the person writes nothing and says so', async () => {
  const root = tmpRoot();
  const ws = createWorkspace({
    getSettings: () => ({ workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true }),
    deps: { confirmEdit: async () => false },
    checkpointDir: tmpRoot(),
  });
  const r = await ws.execute('ws_remember', { text: 'Use tabs.' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, undefined, 'a refused fact is not a refused change');
  assert.strictEqual(r.result, 'the person refused; continue without saving');
  assert.strictEqual(fs.existsSync(path.join(root, '.localhub', 'rules.md')), false);
});

test('ws_remember is not offered when file changes are off', () => {
  const ws = createWorkspace({ getSettings: () => ({ workspaceFolder: tmpRoot(), allowFileRead: true, allowWorkspaceEdit: false }), deps: {}, checkpointDir: tmpRoot() });
  assert.ok(!ws.tools().some((t) => t.function.name === 'ws_remember'));
});

test('two refused ws_remember calls in a row do not stop the run', async () => {
  const root = tmpRoot();
  const ws = createWorkspace({
    getSettings: () => ({ workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true }),
    deps: { confirmEdit: async () => false },
    checkpointDir: tmpRoot(),
  });
  const workspace = {
    enabled: () => true, root: () => root, canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: (name, args) => ws.execute(name, args),
  };
  let i = 0;
  const script = [call('ws_remember', { text: 'Use tabs.' }), call('ws_remember', { text: 'Use spaces.' }), { content: 'Done.' }];
  const eng = createEngine({
    workspace,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir: tmpRoot(),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      return script[Math.min(i++, script.length - 1)];
    },
  });
  const events = [];
  await eng.run(task('Explain the module'), (e) => events.push(e));
  const done = events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.strictEqual(done.content, 'Done.');
  assert.strictEqual(i, 3, 'the run went on after the second refusal');
});
