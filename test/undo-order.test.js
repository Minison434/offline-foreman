'use strict';
// «откати» undoes the latest change of the project: ordinary agent edits (the journal) and carries of the swarm (the stack).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { createJournal } = require('../src/main/journal');
const { BRIEF_SYSTEM } = require('../src/main/brief');
const { CHECKER_SYSTEM } = require('../src/main/checker');
const { defaults } = require('../src/main/settings');
const swarmwork = require('../src/main/swarmwork');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const has = (root, rel) => fs.existsSync(path.join(root, rel));

const ITEM = 'docs/item-1.md';
const QUOTE = 'Сделай заметку 1 в docs/item-1.md';
const NOTE = 'note for docs/item-1.md\n';
const BRIEF = JSON.stringify({
  kind: 'fix', goal: 'Заметки', size: 'normal', items: [{ n: 1, text: 'заметка 1', quote: QUOTE, check: { type: 'judge', value: ITEM }, after: 0 }],
  do_not_touch: [], notes: [], assumptions: [], unclear: [],
});
const TASK = { title: 'Правка', role: 'agent', goal: 'Поправь файлы', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };

function fakeModel() {
  const state = { writes: null }; // files of an ordinary agent run; null = the worker of the swarm
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) return { content: BRIEF };
    if (sys === CHECKER_SYSTEM) return { content: JSON.stringify({ items: [{ n: 1, status: 'pass', file: ITEM, line: 0, quote: 'note for docs/item-1.md', output: '', missing: false, note: '' }], broken: [] }) };
    if (sys.startsWith(AGENT_SYSTEM)) {
      // the agent keeps its session across runs of one engine: an ordinary run writes once, a worker of the swarm too
      if (state.writes ? state.sent : req.messages.some((m) => m.role === 'tool')) return { content: 'report: done' };
      state.sent = true;
      const writes = state.writes || [[ITEM, NOTE]];
      // [path, content] writes a file; ['$', command] runs a command
      return { content: '', toolCalls: writes.map(([p, content]) => ({ function: p === '$' ? { name: 'ws_run', arguments: { command: content } } : { name: 'ws_write', arguments: { path: p, content, overwrite: true } } })) };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  return { chat, state };
}

function setup({ restart = false, settings = {} } = {}) {
  const root = tmp('uo-root-');
  const dataDir = tmp('uo-data-');
  const model = fakeModel();
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, allowShell: true, ...settings,
  };
  const t = { root, dataDir, model, S, done: () => { for (const d of [root, dataDir]) fs.rmSync(d, { recursive: true, force: true }); } };
  t.boot = () => {
    t.journal = createJournal(path.join(dataDir, 'journal.json'));
    t.workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
    t.eng = createEngine({ workspace: t.workspace, journal: t.journal, getSettings: () => S, dataDir, chat: model.chat });
  };
  t.boot();
  t.say = async (text) => {
    if (restart) t.boot();
    return t.eng.send(text);
  };
  return t;
}

// an ordinary request of the person and the run of the project agent that writes the files
async function edit(t, tag, writes) {
  const q = await t.eng.send(`что делает этот проект? ${tag}`);
  assert.equal(q.error, undefined, q.error);
  t.model.state.writes = writes;
  t.model.state.sent = false;
  const events = [];
  await t.eng.run(TASK, (e) => events.push(e));
  t.model.state.writes = null;
  for (const [p, c] of writes) assert.equal(get(t.root, p), c, JSON.stringify(events.filter((e) => e.type === 'error' || e.type === 'done')));
}

async function carry(t) {
  const r = await t.eng.send(`${QUOTE}.`);
  assert.equal(r.swarm && r.swarm.path, 'swarm', r.reply || r.error);
  assert.equal(get(t.root, ITEM), NOTE);
}

async function undo(t, text = 'откати') {
  const r = await t.say(text);
  assert.equal(r.swarm && r.swarm.path, 'undo', r.reply || r.error);
  return r.reply;
}

for (const restart of [false, true]) {
  const mode = restart ? ' (restart before every «откати»)' : '';

  test(`edit, carry, edit of different files: «откати» thrice goes strictly backwards${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      put(t.root, 'b.js', 'b0\n');
      await edit(t, 'первая', [['a.js', 'a1\n']]);
      await carry(t);
      await edit(t, 'вторая', [['b.js', 'b1\n']]);

      let reply = await undo(t);
      assert.match(reply, /^Откатываю правки агента по запросу «[^»]*вторая[^»]*»: b\.js$/m);
      assert.deepEqual([get(t.root, 'a.js'), get(t.root, ITEM), get(t.root, 'b.js')], ['a1\n', NOTE, 'b0\n']);
      reply = await undo(t);
      assert.match(reply, /^Откатываю запрос «/);
      assert.deepEqual([get(t.root, 'a.js'), has(t.root, ITEM)], ['a1\n', false]);
      reply = await undo(t);
      assert.match(reply, /^Откатываю правки агента по запросу «[^»]*первая[^»]*»: a\.js$/m);
      assert.equal(get(t.root, 'a.js'), 'a0\n');
    } finally {
      t.done();
    }
  });

  test(`the same file in all three: «откати» thrice${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, ITEM, 'v0\n');
      await edit(t, 'первая', [[ITEM, 'v1\n']]);
      await carry(t);
      await edit(t, 'вторая', [[ITEM, 'v2\n']]);
      assert.match(await undo(t), /вторая/);
      assert.equal(get(t.root, ITEM), NOTE);
      assert.match(await undo(t), /Откатываю запрос «/);
      assert.equal(get(t.root, ITEM), 'v1\n');
      assert.match(await undo(t), /первая/);
      assert.equal(get(t.root, ITEM), 'v0\n');
    } finally {
      t.done();
    }
  });

  test(`carry, then an edit: «откати» twice${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      await carry(t);
      await edit(t, 'вторая', [['a.js', 'a1\n']]);
      assert.match(await undo(t), /вторая/);
      assert.equal(get(t.root, 'a.js'), 'a0\n');
      assert.equal(get(t.root, ITEM), NOTE);
      await undo(t);
      assert.equal(has(t.root, ITEM), false);
    } finally {
      t.done();
    }
  });

  test(`two files of one request go back together${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      await edit(t, 'два файла', [['a.js', 'a1\n'], ['new/b.js', 'b1\n']]);
      const reply = await undo(t);
      assert.match(reply, /: a\.js, new\/b\.js$/m);
      assert.equal(get(t.root, 'a.js'), 'a0\n');
      assert.equal(has(t.root, 'new/b.js'), false);
    } finally {
      t.done();
    }
  });

  test(`undone by the button: «откати» goes to the next one${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      put(t.root, 'b.js', 'b0\n');
      await edit(t, 'первая', [['a.js', 'a1\n']]);
      await edit(t, 'вторая', [['b.js', 'b1\n']]);
      const last = t.journal.list().find((e) => e.path === 'b.js');
      assert.equal(t.workspace.undo(last.checkpoint).ok, true);
      t.journal.markUndone(last.checkpoint);
      assert.match(await undo(t), /первая/);
      assert.equal(get(t.root, 'a.js'), 'a0\n');
      assert.equal(get(t.root, 'b.js'), 'b0\n');
    } finally {
      t.done();
    }
  });

  test(`the owner changed the file: «откати» touches nothing, «откати дальше» undoes the previous one${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      put(t.root, 'b.js', 'b0\n');
      put(t.root, 'c.js', 'c0\n');
      await edit(t, 'первая', [['a.js', 'a1\n']]);
      await edit(t, 'вторая', [['b.js', 'b1\n'], ['c.js', 'c1\n']]);
      put(t.root, 'b.js', 'owner\n');
      for (let i = 0; i < 2; i += 1) {
        const reply = await undo(t);
        assert.match(reply, /вторая/);
        assert.match(reply, /b\.js/);
        assert.match(reply, /изменён/);
        assert.match(reply, /откати дальше/);
        assert.match(reply, /откати перенос/);
        assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js'), get(t.root, 'c.js')], ['a1\n', 'owner\n', 'c1\n']);
      }
      const reply = await undo(t, 'откати дальше');
      assert.match(reply, /Откатываю правки агента по запросу «[^»]*первая/);
      assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js'), get(t.root, 'c.js')], ['a0\n', 'owner\n', 'c1\n']);
      put(t.root, 'b.js', 'b1\n'); // the postponed edit is not chosen again by «откати»
      const after = await t.say('откати');
      assert.doesNotMatch(String(after.reply), /Откатываю/);
      assert.equal(get(t.root, 'b.js'), 'b1\n');
    } finally {
      t.done();
    }
  });

  test(`no restore point: nothing is touched, «откати дальше» goes on${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      put(t.root, 'b.js', 'b0\n');
      await edit(t, 'первая', [['a.js', 'a1\n']]);
      await edit(t, 'вторая', [['b.js', 'b1\n']]);
      fs.rmSync(path.join(t.dataDir, 'cp', `${t.journal.list()[0].checkpoint}.json`));
      const reply = await undo(t);
      assert.match(reply, /вторая/);
      assert.match(reply, /b\.js.*нет точки возврата/);
      assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js')], ['a1\n', 'b1\n']);
      await undo(t, 'откати дальше');
      assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js')], ['a0\n', 'b1\n']);
    } finally {
      t.done();
    }
  });

  test(`«откати перенос» over a newer edit of the same file: the conflict is named, the edit stays${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, ITEM, 'v0\n');
      await carry(t);
      await edit(t, 'вторая', [[ITEM, 'v2\n']]);
      const reply = await undo(t, 'откати перенос');
      assert.match(reply, /docs\/item-1\.md.*после переноса.*вторая/);
      assert.equal(get(t.root, ITEM), 'v2\n');
      await undo(t);
      assert.equal(get(t.root, ITEM), NOTE);
      await undo(t);
      assert.equal(get(t.root, ITEM), 'v0\n');
    } finally {
      t.done();
    }
  });

  test(`«откати перенос» takes the carry, a newer edit of another file stays${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      await carry(t);
      await edit(t, 'вторая', [['a.js', 'a1\n']]);
      assert.match(await undo(t, 'undo transfer'), /Undoing the request/);
      assert.equal(has(t.root, ITEM), false);
      assert.equal(get(t.root, 'a.js'), 'a1\n');
    } finally {
      t.done();
    }
  });

  test(`«откати дальше» postpones a carry in conflict; «откати перенос» still sees it${mode}`, async () => {
    const t = setup({ restart });
    try {
      put(t.root, 'a.js', 'a0\n');
      await edit(t, 'первая', [['a.js', 'a1\n']]);
      await carry(t);
      put(t.root, ITEM, 'owner\n');
      await undo(t);
      assert.equal(get(t.root, 'a.js'), 'a1\n');
      await undo(t, 'откати дальше');
      assert.equal(get(t.root, 'a.js'), 'a0\n');
      assert.equal(get(t.root, ITEM), 'owner\n');
      put(t.root, ITEM, NOTE);
      await undo(t, 'откати перенос');
      assert.equal(has(t.root, ITEM), false);
    } finally {
      t.done();
    }
  });
}

test('a rollback inside the run is not an edit of the owner; a file left as before leaves the group', async () => {
  const t = setup();
  try {
    put(t.root, 'a.js', 'a0\n');
    put(t.root, 'b.js', 'b0\n');
    await edit(t, 'первая', [['a.js', 'a1\n']]);
    await edit(t, 'вторая', [['b.js', 'b0\n']]); // the run ends with the same text as before
    assert.match(await undo(t), /первая/);
    assert.equal(get(t.root, 'a.js'), 'a0\n');
  } finally {
    t.done();
  }
});

test('an undo of a group cut in the middle is finished by the next «откати»', async () => {
  const t = setup();
  try {
    put(t.root, 'a.js', 'a0\n');
    put(t.root, 'b.js', 'b0\n');
    await edit(t, 'два', [['a.js', 'a1\n'], ['b.js', 'b1\n']]);
    // killed between the restore of a file and its mark in the journal
    const last = t.journal.list()[0];
    assert.equal(t.workspace.undo(last.checkpoint).ok, true);
    await undo(t);
    assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js')], ['a0\n', 'b0\n']);
    assert.ok(t.journal.list().every((e) => e.undone));
  } finally {
    t.done();
  }
});

test('swarmEnabled=false: «откати» goes to the manager as before', async () => {
  const t = setup({ settings: { swarmEnabled: false } });
  try {
    put(t.root, 'a.js', 'a0\n');
    await edit(t, 'первая', [['a.js', 'a1\n']]);
    const r = await t.eng.send('откати');
    assert.equal(r.reply, 'manager reply');
    assert.equal(get(t.root, 'a.js'), 'a1\n');
  } finally {
    t.done();
  }
});

test('isUndoRequest names the kind', () => {
  const k = swarmwork.isUndoRequest;
  for (const s of ['откати', 'Откати изменения.', 'поверни як було', 'відкоти', 'undo', 'roll back']) assert.equal(k(s), 'last', s);
  for (const s of ['откати дальше', 'відкоти далі', 'undo further', 'undo more']) assert.equal(k(s), 'further', s);
  for (const s of ['откати перенос', 'відкоти перенесення', 'відкоти перенос', 'undo transfer', 'undo the carry']) assert.equal(k(s), 'carry', s);
  for (const s of ['отмени', 'откати базу к версии 3', 'undo the last commit']) assert.equal(k(s), null, s);
});

test('a group of the swarm without a name is called the carry', async () => {
  const dataDir = tmp('uo-data-');
  const root = fs.realpathSync(tmp('uo-root-'));
  try {
    swarmwork.saveLast(dataDir, root, ['apply-x']);
    const lines = await swarmwork.undoRequest({ dataDir, realRoot: root, lang: 'Russian' });
    assert.equal(lines[0], 'Откатываю перенос роя');
  } finally {
    for (const d of [dataDir, root]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('an interrupted undo of a carry is found under a postponed group', () => {
  // the startup recovery reads the marks of every group, not only of the top one
  const dataDir = tmp('uo-data-');
  const root = fs.realpathSync(tmp('uo-root-'));
  try {
    const file = path.join(dataDir, 'swarm-last', `${require('../src/main/swarmdeps').projectName(root)}.json`);
    swarmwork.saveLast(dataDir, root, ['apply-1']);
    swarmwork.saveLast(dataDir, root, ['apply-2']);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    j.undoing = [{ pid: 999999999, stamp: null, at: 1, root }, null];
    j.skipped = [false, true];
    fs.writeFileSync(file, JSON.stringify(j));
    return swarmwork.startup(dataDir).then((lines) => {
      assert.ok(lines.some((l) => /отмен/i.test(l)), JSON.stringify(lines));
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    });
  } catch (e) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
});

test('the recorder reads the disk again after the run: a rollback of the agent is not an edit of the owner', async () => {
  const t = setup();
  try {
    const { createRecorder, editGroups } = require('../src/main/undoorder');
    const rec = createRecorder(t.journal, t.workspace);
    put(t.root, 'a.js', 'a0\n');
    put(t.root, 'b.js', 'b0\n');
    const settle = rec.begin(true);
    for (const rel of ['a.js', 'b.js']) {
      const r = await t.workspace.execute('ws_write', { path: rel, content: 'new\n', overwrite: true });
      rec.add({ path: rel, checkpoint: r.edit.id, request: 'x' });
    }
    put(t.root, 'a.js', 'best state\n'); // restored by the agent itself, not journaled
    put(t.root, 'b.js', 'b0\n');
    settle();
    const groups = editGroups(t.journal, t.root);
    assert.deepEqual(groups.map((g) => g.entries.map((e) => e.path)), [['a.js']]);
    assert.match(await undo(t), /a\.js$/m);
    assert.equal(get(t.root, 'a.js'), 'a0\n');
    assert.equal(get(t.root, 'b.js'), 'b0\n');
  } finally {
    t.done();
  }
});

// two attempts of one request: the second starts from the state before the request, the restore point of the first is dropped
async function attempts(t, rel, first, second, start) {
  const { createRecorder } = require('../src/main/undoorder');
  const rec = createRecorder(t.journal, t.workspace);
  const settle = rec.begin(true);
  const write = async (content) => {
    const r = await t.workspace.execute('ws_write', { path: rel, content, overwrite: true });
    rec.add({ path: rel, checkpoint: r.edit.id, request: 'две попытки' });
    return r.edit.id;
  };
  const lost = await write(first);
  if (start === null) fs.rmSync(path.join(t.root, rel));
  else put(t.root, rel, start);
  await write(second);
  settle();
  fs.rmSync(path.join(t.dataDir, 'cp', `${lost}.json`));
}

for (const before of ['v0\n', null]) {
  test(`a dropped restore point: the surviving one with the state before the request undoes the file (${before === null ? 'no file' : 'file'})`, async () => {
    const t = setup();
    try {
      if (before !== null) put(t.root, 'a.js', before);
      await attempts(t, 'a.js', 'v1\n', 'v2\n', before);
      assert.match(await undo(t), /a\.js$/m);
      if (before === null) assert.equal(has(t.root, 'a.js'), false);
      else assert.equal(get(t.root, 'a.js'), before);
      assert.ok(t.journal.list().every((e) => e.undone), JSON.stringify(t.journal.list()));
    } finally {
      t.done();
    }
  });
}

test('a dropped restore point: a survivor with another content or an edit of the owner refuses', async () => {
  for (const [start, owner, why] of [['other\n', null, /нет точки возврата/], ['v0\n', 'owner\n', /нет точки возврата|изменён/]]) {
    const t = setup();
    try {
      put(t.root, 'a.js', 'v0\n');
      await attempts(t, 'a.js', 'v1\n', 'v2\n', start);
      if (owner) put(t.root, 'a.js', owner);
      assert.match(await undo(t), why);
      assert.equal(get(t.root, 'a.js'), owner || 'v2\n');
      assert.ok(t.journal.list().every((e) => !e.undone));
    } finally {
      t.done();
    }
  }
});

test('commands with «ё» are recognised', () => {
  for (const s of ['откати всё', 'Откати всё.', 'откати все', 'верни всё как было', 'верни все как было']) assert.equal(swarmwork.isUndoRequest(s), 'last', s);
  for (const s of ['перенеси всё', 'перенеси все']) assert.deepEqual(swarmwork.parseCarry(s), { all: true, ns: [] }, s);
});

for (const kind of ['run', 'mission']) {
  test(`«откати» while a ${kind} works touches nothing`, async () => {
    const t = setup();
    let release;
    let entered;
    const gate = new Promise((res) => { release = res; });
    const inside = new Promise((res) => { entered = res; });
    let hold = false;
    try {
      const chat = async (req) => {
        if (hold) {
          hold = false;
          entered();
          await gate;
        }
        return t.model.chat(req);
      };
      const missionStore = { save: () => {}, load: () => null, list: () => [] };
      t.eng = createEngine({ workspace: t.workspace, journal: t.journal, getSettings: () => t.S, dataDir: t.dataDir, chat, missionStore });
      put(t.root, 'a.js', 'a0\n');
      await edit(t, 'первая', [['a.js', 'a1\n']]);
      hold = true;
      const stop = new AbortController();
      const job = kind === 'run' ? t.eng.run(TASK, () => {}, stop.signal) : t.eng.mission({ goal: 'Поправь файлы' }, () => {}, stop.signal);
      await inside;
      for (const [text, line] of [['откати', /^Сейчас идёт работа над проектом, дождитесь конца или остановите и повторите „откати“/], ['відкоти', /^Зараз триває робота над проєктом/], ['undo', /^Work on the project is running/]]) {
        const r = await t.eng.send(text);
        assert.match(String(r.reply), line);
        assert.equal(get(t.root, 'a.js'), 'a1\n');
      }
      for (const [text, line] of [['перенеси', /^Сейчас идёт работа над проектом: сначала закончу, или остановите и повторите „перенеси“/], ['перенеси всі', /^Зараз триває робота над проєктом: спочатку закінчу/], ['transfer', /^Work on the project is running: I will finish first/]]) {
        const r = await t.eng.send(text);
        assert.match(String(r.reply), line);
        assert.equal(r.swarm && r.swarm.path, 'carry');
        assert.equal(get(t.root, 'a.js'), 'a1\n');
      }
      stop.abort();
      release();
      await job;
      assert.match(await undo(t), /первая/);
      assert.equal(get(t.root, 'a.js'), 'a0\n');
    } finally {
      release();
      t.done();
    }
  });
}

// ---- what the commands of ws_run changed: not part of the undo, but the owner is told

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' });
// s.js writes gen.txt and appends to x.txt; idle.js changes nothing
function scripts(t) {
  put(t.root, 's.js', "const fs = require('fs'); fs.writeFileSync('gen.txt', 'g\\n'); fs.appendFileSync('x.txt', 'more\\n');\n");
  put(t.root, 'idle.js', 'console.log(1);\n');
  put(t.root, 'x.txt', 'x\n');
}
function repo(t, dir = t.root) {
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'start');
}

// one request of the person and the run of the agent with these calls
async function act(t, tag, calls) {
  const q = await t.eng.send(`что делает этот проект? ${tag}`);
  assert.equal(q.error, undefined, q.error);
  t.model.state.writes = calls;
  t.model.state.sent = false;
  await t.eng.run(TASK, () => {});
  t.model.state.writes = null;
}

const CHANGED = /^скрипт менял gen\.txt, x\.txt; это не возвращено$/m;
const UNCHECKED = /^в запросе запускались команды, что они меняли, не могу проверить \(нет git\)$/m;

for (const restart of [false, true]) {
  const mode = restart ? ' (restart before every «откати»)' : '';

  test(`an edit and a script: the undo names what the script changed${mode}`, async () => {
    const t = setup({ restart });
    try {
      scripts(t);
      put(t.root, 'a.js', 'a0\n');
      repo(t);
      put(t.root, 'dirty.txt', 'the owner, before the script\n');
      await act(t, 'первая', [['a.js', 'a1\n'], ['$', 'node s.js']]);
      const reply = await undo(t);
      assert.match(reply, /: a\.js$/m);
      assert.match(reply, CHANGED);
      assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'gen.txt'), get(t.root, 'x.txt')], ['a0\n', 'g\n', 'x\nmore\n']);
    } finally {
      t.done();
    }
  });

  test(`only a script: «откати» answers with the line, once${mode}`, async () => {
    const t = setup({ restart });
    try {
      scripts(t);
      repo(t);
      await act(t, 'скрипт', [['$', 'node s.js']]);
      assert.match(await undo(t), CHANGED);
      assert.equal((await t.say('откати')).reply, 'manager reply');
    } finally {
      t.done();
    }
  });

  test(`no git: the commands cannot be checked${mode}`, async () => {
    const t = setup({ restart });
    try {
      scripts(t);
      await act(t, 'скрипт', [['$', 'node s.js']]);
      assert.match(await undo(t), UNCHECKED);
    } finally {
      t.done();
    }
  });
}

test('newer requests with scripts only are named with the undo of the older edits, each once', async () => {
  const t = setup();
  try {
    scripts(t);
    put(t.root, 'a.js', 'a0\n');
    put(t.root, 'b.js', 'b0\n');
    repo(t);
    await act(t, 'первая', [['a.js', 'a1\n']]);
    await act(t, 'вторая', [['b.js', 'b1\n']]);
    await act(t, 'третья', [['$', 'node s.js']]);
    const reply = await undo(t);
    assert.match(reply, /вторая/);
    assert.match(reply, CHANGED);
    assert.doesNotMatch(await undo(t), /скрипт/);
    assert.equal(get(t.root, 'a.js'), 'a0\n');
  } finally {
    t.done();
  }
});

test('a command that changes nothing, or that the person did not allow, adds no line', async () => {
  for (const [withGit, command] of [[true, 'node idle.js'], [false, 'curl http://example.invalid']]) {
    const t = setup();
    try {
      scripts(t);
      put(t.root, 'a.js', 'a0\n');
      if (withGit) repo(t);
      t.workspace = createWorkspace({ getSettings: () => t.S, deps: { confirmEdit: async (title) => !/command/.test(title) }, checkpointDir: path.join(t.dataDir, 'cp') });
      t.eng = createEngine({ workspace: t.workspace, journal: t.journal, getSettings: () => t.S, dataDir: t.dataDir, chat: t.model.chat });
      await act(t, 'первая', [['a.js', 'a1\n'], ['$', command]]);
      assert.doesNotMatch(await undo(t), /скрипт|команды/);
    } finally {
      t.done();
    }
  }
});

test('the project in a sub-folder of a repository; a folder that git ignores cannot be checked', async () => {
  for (const ignored of [false, true]) {
    const t = setup();
    const top = t.root;
    try {
      t.root = path.join(top, 'sub');
      scripts(t);
      t.S.workspaceFolder = t.root;
      t.S.allowedFolders = [t.root];
      put(top, 'outer.txt', 'o\n');
      if (ignored) put(top, '.gitignore', 'sub/\n');
      repo(t, top);
      await act(t, 'скрипт', [['$', 'node s.js']]);
      assert.match(await undo(t), ignored ? UNCHECKED : CHANGED);
    } finally {
      t.root = top;
      t.done();
    }
  }
});

test('a file the script changed after the agent wrote it goes back with the undo and is not named', async () => {
  const t = setup();
  try {
    scripts(t);
    repo(t);
    await act(t, 'первая', [['x.txt', 'agent\n'], ['$', 'node s.js']]);
    const reply = await undo(t);
    assert.match(reply, /^скрипт менял gen\.txt; это не возвращено$/m);
    assert.equal(get(t.root, 'x.txt'), 'x\n');
  } finally {
    t.done();
  }
});

test('the line about the script in Ukrainian and English', async () => {
  for (const [text, line] of [['відкоти', /^скрипт змінював gen\.txt, x\.txt; це не повернуто$/m], ['undo', /^a script changed gen\.txt, x\.txt; this is not restored$/m]]) {
    const t = setup();
    try {
      scripts(t);
      repo(t);
      await act(t, 'скрипт', [['$', 'node s.js']]);
      assert.match(await undo(t, text), line);
    } finally {
      t.done();
    }
  }
});

test('a copy of the swarm (a root inside dataDir) is not looked at', async () => {
  const { watchScripts } = require('../src/main/undoorder');
  const dataDir = tmp('uo-data-');
  try {
    const dir = path.join(dataDir, 'w', '1', 't');
    fs.mkdirSync(dir, { recursive: true });
    const ws = watchScripts({ root: () => dir, run: async () => ({ ok: true, result: 'exit code 0' }) }, { dataDir, request: () => 'r1' });
    await ws.run('ws_run', { command: 'node s.js' });
    assert.equal(fs.existsSync(path.join(dataDir, 'undo-scripts.json')), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---- the journal keeps 500 changes: what was pushed out is remembered, «откати» does not jump over it

// fills the journal with [n] changes of another project: the oldest ones of this project are pushed out
function flood(t, n) {
  for (let i = 0; i < n; i += 1) t.journal.add({ req: 'other', root: path.join(t.dataDir, 'other'), path: `f${i}`, checkpoint: `o${i}` });
}
const FORGOTTEN = /^Более старые правки агента в этом проекте я уже не помню/m;

test('the journal remembers what was pushed out: the requests and the latest time, per folder', () => {
  const dir = tmp('uo-data-');
  try {
    const file = path.join(dir, 'journal.json');
    const j = createJournal(file);
    j.add({ req: 'r1', root: '/p', path: 'a', checkpoint: '1' });
    j.add({ req: 'r2', root: '/p', path: 'b', checkpoint: '2' });
    j.add({ req: 'gone', root: '/q', path: 'c', checkpoint: '3' });
    j.markUndone('3'); // nothing left to undo there
    assert.deepEqual(j.evicted(), {});
    for (let i = 0; i < 500; i += 1) j.add({ path: `f${i}`, checkpoint: `x${i}` });
    const e = createJournal(file).evicted();
    assert.deepEqual(Object.keys(e), ['/p']);
    assert.deepEqual(e['/p'].reqs, ['r1', 'r2']);
    assert.ok(Date.parse(e['/p'].at) > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a group partly pushed out is not undone by halves; «откати дальше» postpones it', async () => {
  const t = setup();
  try {
    put(t.root, 'a.js', 'a0\n');
    put(t.root, 'b.js', 'b0\n');
    await edit(t, 'большая', [['a.js', 'a1\n'], ['b.js', 'b1\n']]);
    flood(t, 499);
    for (let i = 0; i < 2; i += 1) {
      const reply = await undo(t);
      assert.match(reply, /большая[^\n]*вытеснена из журнала\. Ничего не трогал/);
      assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js')], ['a1\n', 'b1\n']);
    }
    const reply = await undo(t, 'откати дальше');
    assert.match(reply, /^Отложил правки агента/m);
    assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js')], ['a1\n', 'b1\n']);
  } finally {
    t.done();
  }
});

test('nothing left to remember: «откати» says so, in three languages', async () => {
  const t = setup();
  try {
    put(t.root, 'a.js', 'a0\n');
    await edit(t, 'первая', [['a.js', 'a1\n']]);
    flood(t, 500);
    for (const [text, line] of [['откати', FORGOTTEN], ['відкоти', /^Давніші правки агента в цьому проєкті я вже не пам/m], ['undo', /^I no longer remember older edits of the agent in this project/m]]) assert.match(await undo(t, text), line);
    assert.equal(get(t.root, 'a.js'), 'a1\n');
  } finally {
    t.done();
  }
});

test('a carry older than the forgotten edits is not taken by «откати»; «откати дальше» and «откати перенос» go on', async () => {
  for (const next of ['откати дальше', 'откати перенос']) {
    const t = setup();
    try {
      put(t.root, 'a.js', 'a0\n');
      await carry(t);
      await new Promise((res) => setTimeout(res, 5));
      await edit(t, 'вторая', [['a.js', 'a1\n']]);
      flood(t, 500);
      assert.match(await undo(t), FORGOTTEN);
      assert.equal(has(t.root, ITEM), true);
      assert.match(await undo(t, next), /Откатываю перенос|Откатываю запрос/);
      assert.equal(has(t.root, ITEM), false);
      assert.equal(get(t.root, 'a.js'), 'a1\n');
    } finally {
      t.done();
    }
  }
});

test('an edit group newer than the forgotten edits is undone, then «откати» stops at the forgotten ones', async () => {
  const t = setup();
  try {
    put(t.root, 'a.js', 'a0\n');
    put(t.root, 'b.js', 'b0\n');
    await edit(t, 'первая', [['a.js', 'a1\n']]);
    flood(t, 499);
    await new Promise((res) => setTimeout(res, 5));
    await edit(t, 'вторая', [['b.js', 'b1\n']]);
    assert.match(await undo(t), /вторая/);
    assert.match(await undo(t), FORGOTTEN);
    assert.deepEqual([get(t.root, 'a.js'), get(t.root, 'b.js')], ['a1\n', 'b0\n']);
  } finally {
    t.done();
  }
});
