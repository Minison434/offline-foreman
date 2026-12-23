'use strict';
// The swarm's flow rules: talk and plain questions take no brief call, a plan or a text goes the plain way,
// a general card runs as an ordinary task, a stop names the changed files and "продолжай" goes on, a "нет" and a cancel
// on a question, old questions, the guard on cp / sed -i / tee, the question text without a fallback line.
// Unit tests call runSwarm with fake deps and a real snapshot in temp folders; the engine tests use the real engine and a fake model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSwarm, questionText, TEXTS } = require('../src/main/swarm');
const { createSnapshot, createFileOps, projectName } = require('../src/main/swarmdeps');
const { createGuard } = require('../src/main/swarmguard');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { BRIEF_SYSTEM } = require('../src/main/brief');
const { CHECKER_SYSTEM } = require('../src/main/checker');
const { CRITIC_SCHEMA } = require('../src/main/critic');
const { createCardStore, cardsDir } = require('../src/main/cardstore');
const { defaults } = require('../src/main/settings');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text, 'utf8');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (o) => JSON.stringify(o);
const BIG = 'a'.repeat(1024).concat('\n').repeat(450); // about 450 KB: above the copy limit, so the snapshot keeps no copy

// A brief answer of the given kind; items as { text, quote, check }.
function briefOf(kind, items, extra = {}) {
  return J({
    kind,
    goal: 'g',
    size: 'normal',
    items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: it.check || { type: 'test', value: '' }, after: 0 })),
    do_not_touch: [],
    notes: [],
    assumptions: [],
    unclear: [],
    ...extra,
  });
}

// Fake deps of runSwarm: chat answers by role, the store is a Map, files are real in the temp folder.
function depsOf(root, o = {}) {
  const ops = createFileOps(root);
  const cards = new Map();
  const calls = [];
  const deps = {
    settings: { swarmScout: false, swarmChecker: false, ...(o.settings || {}) },
    store: {
      save: (c) => cards.set(c.id, JSON.parse(J(c))),
      byParent: (p) => [...cards.values()].filter((c) => c.parent === p),
      all: () => [...cards.values()],
    },
    chat: async ({ role, messages }) => {
      calls.push(role);
      return o.chat(role, messages);
    },
    snapshot: () => createSnapshot(root),
    read: (p) => ops.read(p),
    write: (p, t) => ops.write(p, t),
    remove: (p) => ops.remove(p),
    runTest: async () => ({ ok: true, output: '' }),
    projectInfo: () => ({ hasProject: true, agentOn: o.agentOn !== false, testCommand: 'npm test', hasTests: true, projectTokens: 100, contextTokens: 100000 }),
    projectRules: () => [],
    run: async (a) => o.run(root, a),
    emit: () => {},
  };
  return { deps, calls, cards };
}

// ---------- A: talk, plan and text, the general card ----------

test('A1: a plan goes the plain way: no card, one brief call, no executor run', async () => {
  const root = tmp('flow-plan-');
  let runs = 0;
  try {
    const text = 'составь план миграции базы на постгрес';
    const { deps, calls, cards } = depsOf(root, {
      chat: () => briefOf('plan', [{ text: 'план', quote: text, check: { type: 'judge', value: 'plan' } }]),
      run: async () => { runs += 1; return { report: 'план', edits: [], steps: 1 }; },
    });
    const r = await runSwarm({ text, deps });
    assert.equal(r.path, 'legacy');
    assert.equal(cards.size, 0, 'no card is made');
    assert.equal(runs, 0, 'nothing is run');
    assert.deepEqual(calls, ['brief']);
  } finally {
    cleanup(root);
  }
});

test('A2: talk ("привет, как дела?") takes no brief call and goes the plain way', async () => {
  const root = tmp('flow-talk-');
  try {
    for (const text of ['привет, как дела?', 'спасибо!', 'добрый день', 'привіт, як справи?', 'how are you?', 'что такое замыкание?']) {
      const { deps, calls } = depsOf(root, { chat: () => briefOf('answer', []) });
      const r = await runSwarm({ text, deps });
      assert.equal(r.path, 'legacy', text);
      assert.deepEqual(calls, [], `no model call for: ${text}`);
    }
  } finally {
    cleanup(root);
  }
});

test('A2b: a question with a request word still takes the brief', async () => {
  const root = tmp('flow-req-');
  try {
    const text = 'почини вход на сайте, а?';
    const { deps, calls } = depsOf(root, { chat: () => briefOf('answer', [{ text: 'x', quote: text }]) });
    await runSwarm({ text, deps });
    assert.equal(calls[0], 'brief', 'the brief is asked first');
  } finally {
    cleanup(root);
  }
});

test('A1b: a general card (no file edits) runs as an ordinary task: the critic is asked after its answer, the owner gets the answer whole', async () => {
  const root = tmp('flow-gen-');
  let criticAsked = 0;
  const model = {
    chat: async (req) => {
      const sys = String(req.messages[0].content);
      if (sys === BRIEF_SYSTEM) return { content: briefOf('fix', [{ text: 'вход', quote: 'почини вход на сайте', check: { type: 'judge', value: 'вход' } }]) };
      if (req.format === CRITIC_SCHEMA) { criticAsked += 1; return { content: '' }; }
      if (req.format) return { content: J({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
      if (sys.startsWith(AGENT_SYSTEM)) throw new Error('no agent: edits are off');
      return { content: 'Ответ владельцу: вход починен в тексте' };
    },
  };
  const dataDir = tmp('flow-gen-data-');
  const S = { ...defaults(), gpuLock: false, criticEnabled: true, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root], allowFileRead: true, allowWorkspaceEdit: false, confirmWorkspaceEdits: false, swarmEnabled: true, swarmChecker: false };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
  try {
    put(root, 'a.js', 'x\n');
    const r = await eng.send('почини вход на сайте');
    assert.equal(r.swarm.path, 'swarm');
    assert.ok(r.reply.includes('Ответ владельцу: вход починен в тексте'), `the whole answer is in the reply: ${r.reply}`);
    await sleep(150);
    assert.ok(criticAsked >= 1, 'the critic was asked: the card ran through the ordinary run()');
  } finally {
    cleanup(root, dataDir);
  }
});

// ---------- B: stop and go on ----------

test('B1: a stop names the files changed so far and says that «продолжай» goes on', async () => {
  const root = tmp('flow-stop-');
  try {
    put(root, 'a.js', 'A0\n');
    put(root, 'b.js', 'B0\n');
    const text = 'почини вход на сайте';
    const ac = new AbortController();
    const { deps } = depsOf(root, {
      chat: () => briefOf('fix', [{ text: 'fix', quote: text }]),
      run: async (dir) => {
        fs.writeFileSync(path.join(dir, 'a.js'), 'A-HALF\n');
        fs.writeFileSync(path.join(dir, 'b.js'), 'B-HALF\n');
        ac.abort();
        const e = new Error('stopped');
        e.edits = ['a.js', 'b.js'];
        throw e;
      },
    });
    const r = await runSwarm({ text, deps, signal: ac.signal });
    assert.equal(r.status, 'stopped');
    const line = r.lines.find((l) => l.includes('a.js') && l.includes('b.js'));
    assert.ok(line, `the reply names the changed files: ${J(r.lines)}`);
    assert.ok(r.lines.join('\n').includes('продолжай'), 'the reply says how to go on');
  } finally {
    cleanup(root);
  }
});

test('B2: engine: after a stop «продолжай» resumes the same request (no brief call); another message gets the stop line once', async () => {
  const root = tmp('flow-go-');
  const dataDir = tmp('flow-go-data-');
  const state = { hang: true };
  const hangUntilAbort = (req) => new Promise((_, rej) => {
    if (req.signal && req.signal.aborted) rej(new Error('aborted'));
    else if (req.signal) req.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  let briefs = 0;
  const model = {
    chat: async (req) => {
      const sys = String(req.messages[0].content);
      if (sys === BRIEF_SYSTEM) {
        briefs += 1;
        return { content: briefOf('fix', [{ text: 'заметка', quote: 'Сделай заметку 1 в docs/item-1.md', check: { type: 'judge', value: 'docs/item-1.md' } }]) };
      }
      if (sys === CHECKER_SYSTEM) return { content: J({ items: [], broken: [] }) };
      if (req.format) return { content: J({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
      if (sys.startsWith(AGENT_SYSTEM)) {
        const tools = req.messages.filter((m) => m.role === 'tool').length;
        if (state.hang && tools === 0) return hangUntilAbort(req);
        if (tools === 0) return { content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path: 'docs/item-1.md', content: 'note\n' } } }] };
        return { content: 'report: written' };
      }
      return { content: '' };
    },
  };
  const S = { ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root], allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, swarmChecker: false };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat, swarmInPlace: true });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const r1 = await eng.send('Сделай заметку 1 в docs/item-1.md', { signal: ac.signal });
    assert.equal(r1.swarm.status, 'stopped');
    assert.ok(r1.reply.includes('продолжай'), 'the stop reply says how to go on');
    // another message: its reply carries the stop line once
    state.hang = false;
    const r2 = await eng.send('что нового в проекте?');
    assert.ok(r2.reply.includes('Прошлая работа остановлена'), `the stop line is in the reply: ${r2.reply}`);
    const r3 = await eng.send('что нового ещё?');
    assert.ok(!r3.reply.includes('Прошлая работа остановлена'), 'the stop line is shown once');
    // «продолжай» goes on with the stopped request: no new brief, the same parent, the file is written
    const briefsBefore = briefs;
    const r4 = await eng.send('продолжай');
    assert.equal(briefs, briefsBefore, 'no new brief for «продолжай»');
    assert.equal(r4.swarm.parent, r1.swarm.parent, 'the same request goes on');
    assert.ok(fs.existsSync(path.join(root, 'docs/item-1.md')), 'the file is written by the resumed run');
  } finally {
    cleanup(root, dataDir);
  }
});

// ---------- V: answers to questions ----------

// A question about a missing thing: the item waits, the options are given.
function missingBrief(options) {
  return briefOf('fix', [{ text: 'вход', quote: 'почини вход на сайте', check: { type: 'test', value: '' } }], {
    unclear: [{ item: 1, why: 'нужен доступ к серверу, брать ключ из ~/.ssh?', reason: 'missing', options, default: '' }],
  });
}

// The same request, answered with the given text; returns the store's cards and the run count.
async function answerOf(answers, options) {
  const root = tmp('flow-ans-');
  try {
    put(root, 'a.js', 'x\n');
    let runs = 0;
    const text = 'почини вход на сайте';
    const { deps, cards } = depsOf(root, {
      chat: () => missingBrief(options),
      run: async () => { runs += 1; return { report: 'готово', edits: [], steps: 1 }; },
    });
    const r1 = await runSwarm({ text, deps });
    assert.equal(r1.status, 'waiting');
    const r2 = await runSwarm({ resume: r1.parent, answers, deps });
    return { r2, runs, cards: [...cards.values()] };
  } finally {
    cleanup(root);
  }
}

test('V1: «нет» to a question without a negative option declines the item (no run, the question is gone)', async () => {
  const { r2, runs, cards } = await answerOf('нет', ['да, бери']);
  assert.equal(runs, 0, 'the item is not run');
  assert.equal(cards[0].reason, 'declined');
  assert.ok(r2.lines.some((l) => l.includes('Отменено')), `the reply names what was cancelled: ${J(r2.lines)}`);
  assert.deepEqual(r2.questions, []);
});

test('V1b: «нет» to a question with a negative option takes that option as the answer and runs the item', async () => {
  const { runs, cards } = await answerOf('нет', ['да, бери', 'нет']);
  assert.equal(runs, 1, 'the item runs with the negative option');
  assert.ok(cards[0].assumptions.some((a) => a.includes('owner answered: нет')));
});

test('V2: a plain cancel («отмени») declines the waiting item and takes the question away', async () => {
  const { r2, runs, cards } = await answerOf('отмени', ['да, бери', 'нет']);
  assert.equal(runs, 0, 'the item is not run');
  assert.equal(cards[0].reason, 'declined');
  assert.deepEqual(r2.questions, []);
});

test('V4: a missing question has no «если не ответишь, сделаю» line; another reason keeps it', () => {
  const q = { item: 1, why: 'нужен доступ', reason: 'missing', options: ['да, бери', 'нет'], default: 'да, бери' };
  assert.ok(!questionText(q, TEXTS.Russian).includes('если не ответишь'), questionText(q, TEXTS.Russian));
  const irr = { ...q, reason: 'irreversible' };
  assert.ok(!questionText(irr, TEXTS.Russian).includes('если не ответишь'));
  const other = { ...q, reason: 'choice' };
  assert.ok(questionText(other, TEXTS.Russian).includes('если не ответишь, сделаю: да, бери'));
});

test('V3: an old question (over 7 days) is dropped at the next message with one line; a fresh one is kept', async () => {
  const root = tmp('flow-old-');
  const dataDir = tmp('flow-old-data-');
  const model = {
    chat: async (req) => {
      const sys = String(req.messages[0].content);
      if (sys === BRIEF_SYSTEM) return { content: missingBrief(['да, бери', 'нет']) };
      if (req.format) return { content: J({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
      return { content: '' };
    },
  };
  const S = { ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root], allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, swarmChecker: false };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
  try {
    put(root, 'a.js', 'x\n');
    const r1 = await eng.send('почини вход на сайте');
    assert.equal(r1.swarm.status, 'waiting');
    const store = createCardStore(cardsDir(dataDir, projectName(root)));
    for (const c of store.byParent(r1.swarm.parent)) {
      c.createdAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      store.save(c);
    }
    const r2 = await eng.send('что нового в проекте?');
    assert.ok(r2.reply.includes('Снял старый вопрос'), `one line says what was dropped: ${r2.reply}`);
    assert.ok(!r2.reply.includes('Ещё ждёт ответа'), 'the old question does not wait any more');
    assert.equal(store.byParent(r1.swarm.parent)[0].reason, 'declined');
  } finally {
    cleanup(root, dataDir);
  }
});

// ---------- G: the guard on cp, sed -i and tee ----------

test('G1: cp, sed -i and tee over an existing project file with no saved copy are refused; with a copy they are not', () => {
  const root = tmp('flow-guard-');
  put(root, 'docs/big.md', BIG); // no copy: too big for the snapshot
  put(root, 'docs/small.md', 'x\n'); // has a copy
  put(root, 'out/small.md', BIG); // a folder target with no copy
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    const run = (command) => ({ command });
    assert.deepEqual(g.check('ws_run', run('cp docs/small.md docs/big.md')), { path: 'docs/big.md', why: 'has no saved copy' });
    assert.deepEqual(g.check('ws_run', run('copy docs/small.md docs/big.md')), { path: 'docs/big.md', why: 'has no saved copy' });
    assert.deepEqual(g.check('ws_run', run('cp docs/small.md out')), { path: 'out/small.md', why: 'has no saved copy' }, 'a folder target takes each source under its name');
    assert.equal(g.check('ws_run', run('cp docs/small.md docs')), null, 'a folder target with no such name in it is not an overwrite');
    assert.equal(g.check('ws_run', run('cp docs/small.md docs/fresh.md')), null, 'a new file is not an overwrite');
    assert.deepEqual(g.check('ws_run', run("sed -i 's/a/b/' docs/big.md")), { path: 'docs/big.md', why: 'has no saved copy' });
    assert.deepEqual(g.check('ws_run', run("sed -i.bak 's/a/b/' docs/big.md")), { path: 'docs/big.md', why: 'has no saved copy' });
    assert.deepEqual(g.check('ws_run', run("sed -i -e 's/a/b/' docs/big.md")), { path: 'docs/big.md', why: 'has no saved copy' });
    assert.equal(g.check('ws_run', run("sed -i 's/x/y/' docs/small.md")), null, 'a file with a copy may be edited in place');
    assert.equal(g.check('ws_run', run("sed 's/a/b/' docs/big.md")), null, 'sed without -i prints, it does not write');
    assert.deepEqual(g.check('ws_run', run('tee docs/big.md')), { path: 'docs/big.md', why: 'has no saved copy' });
    assert.equal(g.check('ws_run', run('tee docs/new.md')), null, 'tee to a new file is not an overwrite');
  } finally {
    cleanup(root);
  }
});

// ---------- rule of talk, used by the engine: no brief for talk, a request is not talk ----------

test('A2c: a message that is a request is not talk; a plain question is', () => {
  const { needsNoBrief } = require('../src/main/swarm');
  assert.equal(needsNoBrief('почини вход?'), false);
  assert.equal(needsNoBrief('add a button, please'), false);
  assert.equal(needsNoBrief('что такое замыкание?'), true);
  assert.equal(needsNoBrief('спасибо, всё работает'), false, 'thanks with a sentence about work is not only talk');
});
