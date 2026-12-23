'use strict';
// after a successful «откати» the agent session of this chat knows that the files are back.
// The line goes to the end of the last user message; the state message stops listing the rolled back files and keeps the line.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { createJournal } = require('../src/main/journal');
const { defaults } = require('../src/main/settings');

const ROLL = '[The owner rolled back the changes of an earlier request. These files are as they were before it: ';
const STATE = '[State of the run when it ended';
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const call = (name, args = {}) => ({ function: { name, arguments: args } });
const C = (...toolCalls) => ({ content: '', toolCalls });
const W = (p, content) => call('ws_write', { path: p, content, overwrite: true });
const N = (text) => call('ws_note', { text });
const TEST = call('ws_test');
const say = (content) => ({ content, toolCalls: [] });
const taskOf = (title, goal) => ({ title, role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });

function setup({ settings = {} } = {}) {
  const root = tmp('lu2-root-');
  const data = tmp('lu2-data-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/list.js'), 'module.exports = {};\n');
  const cfg = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, swarmEnabled: true, agentModel: 'llama:main-model', agentFallbackModel: '',
    agentAcceptance: false, agentGate: false, agentSelfReview: false, agentStrictReview: false, agentSkillChecklists: false, llamaContextTokens: 32768,
    workspaceFolder: root, allowedFolders: [root], allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false,
    allowWorkspaceCommand: true, workspaceTestCommand: 'node --test', saveChatHistory: true, ...settings,
  };
  const env = { root, data, reqs: [], plan: () => say('report'), fault: () => null, n: 0, cfg };
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys.startsWith(AGENT_SYSTEM)) {
      env.n += 1;
      const err = env.fault(env.n);
      env.reqs.push({ messages: JSON.parse(JSON.stringify(req.messages)) });
      if (err) throw err;
      const r = await env.plan(env.n);
      return { content: r.content || '', toolCalls: r.toolCalls || [], stats: { promptTokens: 100, evalTokens: 10 } };
    }
    if (/You condense the work log/.test(sys)) return { content: 'SUMMARY' };
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [], unmet: [] }) };
    return { content: '', toolCalls: [] };
  };
  env.journal = createJournal(path.join(data, 'journal.json'));
  env.workspace = createWorkspace({
    getSettings: () => cfg, checkpointDir: path.join(data, 'checkpoints'),
    deps: {
      confirmEdit: async () => true,
      runCommand: async (cmd, cwd) => {
        const bad = fs.readFileSync(path.join(cwd, 'src/list.js'), 'utf8').includes('RED');
        return { ok: !bad, output: bad ? '# fail 1' : '# pass 1' };
      },
    },
  });
  env.eng = createEngine({ workspace: env.workspace, journal: env.journal, getSettings: () => cfg, dataDir: data, chat, retryDelays: [5, 5], ensureServer: async () => {} });
  env.eng.resume('chat-1', []);
  env.ask = (t) => env.eng.send(t);
  env.run = async (title, goal, plan, fault = () => null) => {
    env.plan = plan; env.fault = fault; env.n = 0; env.reqs = [];
    await env.eng.run(taskOf(title, goal), () => {});
  };
  env.read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  env.exists = (rel) => fs.existsSync(path.join(root, rel));
  env.done = () => { for (const d of [root, data]) fs.rmSync(d, { recursive: true, force: true }); };
  return env;
}

const RED = 'module.exports = 1; // RED\n';
const GOOD = 'module.exports = 2;\n';
const stateLine = (msgs) => {
  const m = msgs.find((x) => String(x.content).startsWith(STATE));
  return m ? String(m.content).split('\n').find((l) => l.startsWith('Changed files:')) : null;
};
const rollLines = (msgs) => msgs.filter((m) => String(m.content).includes(ROLL)).map((m) => String(m.content));

test('the run stopped by the server, «откати», «продолжай»: the next request has the line and no rolled back file in the state', async () => {
  const env = setup();
  try {
    await env.ask('что делает этот проект? one');
    await env.run('t1', 'change src/list.js', () => C(W('src/list.js', RED), W('src/new.js', 'n\n'), N('half done'), TEST), (n) => (n >= 2 ? new Error('fetch failed') : null));
    await env.ask('что делает этот проект? two');
    const u = await env.ask('откати');
    assert.equal(u.swarm && u.swarm.path, 'undo', u.reply || u.error);
    assert.equal(env.read('src/list.js'), 'module.exports = {};\n');
    assert.equal(env.exists('src/new.js'), false);
    await env.run('t2', 'продолжай', () => say('REPORT-2'));
    const msgs = env.reqs[0].messages;
    const lines = rollLines(msgs);
    assert.equal(lines.length, 1, 'one line about the rollback');
    assert.match(lines[0], /src\/list\.js/);
    assert.match(lines[0], /src\/new\.js/);
    assert.equal(stateLine(msgs), 'Changed files: none');
  } finally {
    env.done();
  }
});

test('a report, then «откати»: the next task sees the line', async () => {
  const env = setup();
  try {
    await env.ask('что делает этот проект? one');
    await env.run('t1', 'change src/list.js', () => C(W('src/list.js', GOOD), TEST), () => null);
    const reportRun = env.reqs.length;
    assert.ok(reportRun >= 1);
    await env.ask('что делает этот проект? two');
    const u = await env.ask('откати');
    assert.equal(u.swarm && u.swarm.path, 'undo', u.reply || u.error);
    await env.run('t2', 'новая задача', () => say('REPORT-2'));
    const lines = rollLines(env.reqs[0].messages);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /src\/list\.js\]/);
  } finally {
    env.done();
  }
});

test('without «откати» the next request has no line about a rollback', async () => {
  const env = setup();
  try {
    await env.ask('что делает этот проект? one');
    await env.run('t1', 'change src/list.js', () => C(W('src/list.js', RED), N('half'), TEST), (n) => (n >= 2 ? new Error('fetch failed') : null));
    await env.run('t2', 'продолжай', () => say('REPORT-2'));
    assert.equal(rollLines(env.reqs[0].messages).length, 0);
    assert.equal(stateLine(env.reqs[0].messages), 'Changed files: src/list.js');
  } finally {
    env.done();
  }
});

test('«откати» with no group, but an old edit without its request in the journal: one line about the button', async () => {
  const env = setup();
  try {
    env.journal.add({ task: 'old', path: 'src/list.js', checkpoint: 'cp-old-1', root: fs.realpathSync(env.root), created: false, preview: '' });
    const u = await env.ask('откати');
    assert.equal(u.reply, 'Более старые правки отменяются кнопкой в журнале.', u.reply || u.error);
    assert.equal(env.read('src/list.js'), 'module.exports = {};\n');
  } finally {
    env.done();
  }
});

test('«откати» with nothing to undo and no old edits: the ordinary answer, no line about the button', async () => {
  const env = setup();
  try {
    const u = await env.ask('откати');
    assert.doesNotMatch(String(u.reply || ''), /кнопкой в журнале/);
  } finally {
    env.done();
  }
});
