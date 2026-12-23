'use strict';
// send() waits for the startup recovery; an ordinary manager task keeps the undo stack of the swarm.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { BRIEF_SYSTEM } = require('../src/main/brief');
const { CHECKER_SYSTEM } = require('../src/main/checker');
const { defaults } = require('../src/main/settings');
const swarmwork = require('../src/main/swarmwork');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const has = (root, rel) => fs.existsSync(path.join(root, rel));

const QUOTE = 'Сделай заметку 1 в docs/item-1.md';
const NOTE = 'note for docs/item-1.md\n';
const BRIEF = JSON.stringify({
  kind: 'fix', goal: 'Заметки', size: 'normal', items: [{ n: 1, text: 'заметка 1', quote: QUOTE, check: { type: 'judge', value: 'docs/item-1.md' }, after: 0 }],
  do_not_touch: [], notes: [], assumptions: [], unclear: [],
});
const TASK = { title: 'Описание проекта', role: 'general', goal: 'Опиши проект кратко', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none' };

function fakeModel() {
  const state = { task: null };
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) return { content: BRIEF };
    if (sys === CHECKER_SYSTEM) return { content: JSON.stringify({ items: [{ n: 1, status: 'pass', file: 'docs/item-1.md', line: 0, quote: 'note for docs/item-1.md', output: '', missing: false, note: '' }], broken: [] }) };
    if (sys.startsWith(AGENT_SYSTEM)) {
      if (!req.messages.some((m) => m.role === 'tool')) return { content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: 'docs/item-1.md', content: NOTE, overwrite: true } } }] };
      return { content: 'report: done' };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: Boolean(state.task), task: state.task, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  return { chat, state };
}

function setup() {
  const root = tmp('su-root-');
  const dataDir = tmp('su-data-');
  const model = fakeModel();
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, allowShell: true,
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
  return { eng, root, dataDir, workspace, model, done: () => cleanup(root, dataDir) };
}

async function withPatched(name, fn, body) {
  const orig = swarmwork[name];
  swarmwork[name] = fn(orig);
  try {
    await body();
  } finally {
    swarmwork[name] = orig;
  }
}

test('send waits for the startup recovery: its lines are in the same reply and «откати» does not run beside it', async () => {
  const t = setup();
  const order = [];
  try {
    put(t.root, 'a.txt', 'a\n');
    swarmwork.saveLast(t.dataDir, fs.realpathSync(t.root), ['apply-1']);
    await withPatched('startup', () => async () => {
      await new Promise((r) => setTimeout(r, 200));
      order.push('recovered');
      return ['восстановил после обрыва: a.txt'];
    }, async () => {
      await withPatched('undoRequest', () => async () => { order.push('undo'); return ['undone']; }, async () => {
        const first = t.eng.swarmStartup();
        const r = await t.eng.send('откати');
        await first;
        assert.deepEqual(order, ['recovered', 'undo']);
        assert.match(r.reply, /восстановил после обрыва: a\.txt/);
      });
    });
  } finally {
    t.done();
  }
});

test('a failed startup recovery does not break send', async () => {
  const t = setup();
  try {
    await withPatched('startup', () => async () => { await new Promise((r) => setTimeout(r, 50)); throw new Error('boom'); }, async () => {
      const first = t.eng.swarmStartup();
      first.catch(() => {});
      const r = await t.eng.send('привет');
      assert.equal(r.error, undefined, r.error);
      assert.match(r.reply, /manager reply/);
      await assert.rejects(first, /boom/);
    });
  } finally {
    t.done();
  }
});

// a carry, then an ordinary message that the manager turns into a task
async function carryThenTask(t) {
  const r = await t.eng.send(`${QUOTE}.`);
  assert.equal(r.swarm && r.swarm.path, 'swarm', r.reply || r.error);
  assert.equal(get(t.root, 'docs/item-1.md'), NOTE);
  t.model.state.task = TASK;
  const q = await t.eng.send('что делает этот проект?');
  assert.ok(q.task, `the manager gave a task: ${q.reply || q.error}`);
  t.model.state.task = null;
}

// what the ordinary project agent does: a workspace write with a checkpoint; returns the checkpoint id
async function agentWrite(t, rel, content) {
  const before = new Set(t.workspace.listCheckpoints().map((c) => c.id));
  await t.workspace.execute('ws_write', { path: rel, content, overwrite: true });
  assert.equal(get(t.root, rel), content);
  return t.workspace.listCheckpoints().find((c) => !before.has(c.id)).id;
}

test('a) carry, then a manager task, then «откати» returns the files', async () => {
  const t = setup();
  try {
    put(t.root, 'docs/item-1.md', 'owner v0\n');
    await carryThenTask(t);
    const u = await t.eng.send('откати');
    assert.equal(u.swarm && u.swarm.path, 'undo', u.reply || u.error);
    assert.equal(get(t.root, 'docs/item-1.md'), 'owner v0\n');
  } finally {
    t.done();
  }
});

test('b) an agent edit of the same file after the carry is not overwritten; after its own undo «откати» finishes', async () => {
  const t = setup();
  try {
    put(t.root, 'docs/item-1.md', 'owner v0\n');
    await carryThenTask(t);
    const id = await agentWrite(t, 'docs/item-1.md', 'agent edit\n');
    const u = await t.eng.send('откати');
    assert.equal(u.swarm && u.swarm.path, 'undo', u.reply || u.error);
    assert.equal(get(t.root, 'docs/item-1.md'), 'agent edit\n');
    assert.match(u.reply, /docs\/item-1\.md/);
    assert.doesNotMatch(u.reply, /^вернул.*item-1/m);
    await t.workspace.undo(id); // the button ws:undo
    assert.equal(get(t.root, 'docs/item-1.md'), NOTE, 'the ordinary undo works as before');
    const u2 = await t.eng.send('откати');
    assert.equal(u2.swarm && u2.swarm.path, 'undo', u2.reply || u2.error);
    assert.equal(get(t.root, 'docs/item-1.md'), 'owner v0\n');
  } finally {
    t.done();
  }
});

test('c) an agent edit of another file: «откати» returns the swarm files and leaves the agent edit', async () => {
  const t = setup();
  try {
    put(t.root, 'docs/other.md', 'other v0\n');
    await carryThenTask(t);
    await agentWrite(t, 'docs/other.md', 'agent edit\n');
    const u = await t.eng.send('откати');
    assert.equal(u.swarm && u.swarm.path, 'undo', u.reply || u.error);
    assert.equal(has(t.root, 'docs/item-1.md'), false);
    assert.equal(get(t.root, 'docs/other.md'), 'agent edit\n');
  } finally {
    t.done();
  }
});
