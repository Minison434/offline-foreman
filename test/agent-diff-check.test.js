const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

const TASK = { title: 'T', role: 'agent', goal: 'Change chunk to be faster.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const OLD = "function chunk(arr, size = 2) { const out = []; for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size)); return out; }\nfunction untouched(x) { return x; }\nmodule.exports = { chunk, untouched };\n";
const TEST = "const { chunk } = require('../src/u');\ntest('chunk', () => { assert.deepStrictEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]); });\n";

function setup(settings) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'adc-')));
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'test'));
  fs.writeFileSync(path.join(root, 'src', 'u.js'), OLD);
  fs.writeFileSync(path.join(root, 'test', 'u.test.js'), TEST);
  const st = () => ({ ...defaults(), gpuLock: false, criticEnabled: false, workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowWorkspaceCommand: false, ...settings });
  const workspace = createWorkspace({ getSettings: st, checkpointDir: path.join(root, '.cp') });
  const seen = [];
  const script = [
    // the agent "optimises" chunk and loses the default of size
    { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'src/u.js', old_text: 'size = 2', new_text: 'size' } } }] },
    { content: 'Done.' }, // the review nudge comes first
    { content: 'Reviewed, fine.' }, // then the behaviour check
    { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'src/u.js', old_text: '(arr, size)', new_text: '(arr, size = 2)' } } }] },
    { content: 'Restored.' },
    { content: 'Final.' },
  ];
  let i = 0;
  const eng = createEngine({ workspace, getSettings: st, dataDir: path.join(root, '.data'), chat: async (req) => { seen.push(req.messages); return script[Math.min(i++, script.length - 1)]; } });
  return { eng, seen, root };
}

test('with the check on, the agent is shown the input where the new chunk differs from the old one, once', async () => {
  const { eng, seen, root } = setup({ agentDiffCheck: true });
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  const prompts = seen.flat().filter((m) => m.role === 'user' && /Behaviour check by OfflineForeman/.test(String(m.content)));
  assert.ok(prompts.length >= 1, 'the agent got the differences');
  assert.match(prompts[0].content, /src\/u\.js: chunk\(\[1, 2, 3\]\)/);
  assert.match(prompts[0].content, /before your change: \[ \[ 1, 2 \], \[ 3 \] \]/);
  assert.doesNotMatch(prompts[0].content, /untouched/);
  const checks = events.filter((e) => e.type === 'diff-check');
  assert.ok(checks.length >= 1 && checks[0].count > 0);
  assert.strictEqual(checks.at(-1).count, 0, 'after the fix nothing differs');
  assert.strictEqual(events.at(-1).type, 'done');
  fs.rmSync(root, { recursive: true, force: true });
});

test('with the check off (the default) nothing is run and nothing is said', async () => {
  const { eng, seen, root } = setup({});
  const events = [];
  await eng.run(TASK, (e) => events.push(e));
  assert.strictEqual(defaults().agentDiffCheck, false);
  assert.ok(!seen.flat().some((m) => /Behaviour check by OfflineForeman/.test(String(m.content))));
  assert.strictEqual(events.filter((e) => e.type === 'diff-check').length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});
