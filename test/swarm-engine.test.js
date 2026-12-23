'use strict';
// The swarm wired into the engine: a real engine, a real workspace in a temp folder, a fake model.
// The model answers the brief, the checker, the project agent (it writes files with ws_write / reads with ws_read)
// and the manager. Nothing is sent anywhere.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { BRIEF_SYSTEM } = require('../src/main/brief');
const { CHECKER_SYSTEM } = require('../src/main/checker');
const { createCardStore, cardsDir } = require('../src/main/cardstore');
const { projectName } = require('../src/main/swarmdeps');
const { defaults } = require('../src/main/settings');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };

// A brief answer in the shape brief.js reads.
function briefJson(items, extra = {}) {
  return JSON.stringify({
    kind: 'fix',
    goal: 'Заметки',
    size: 'normal',
    items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: it.check, after: it.after || 0 })),
    do_not_touch: [],
    notes: [],
    assumptions: [],
    unclear: [],
    ...extra,
  });
}

// The owner message: each quote is one sentence.
const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');

// The fake model. Brief and checker are answered by their system text; the project agent by its own steps.
// agentPlan(items, attempt) -> the files this attempt writes (a list of paths), in this order.
function fakeModel({ briefs = [], agentPlan = () => [], readFirst = null } = {}) {
  const log = { brief: [], checker: 0, manager: 0, agent: [], scout: 0 };
  const queue = [...briefs];
  const attempts = new Map();
  const toolCount = (msgs) => msgs.filter((m) => m.role === 'tool').length;
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) {
      log.brief.push(req);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next === undefined) throw new Error('no brief reply left');
      return { content: next };
    }
    if (sys === CHECKER_SYSTEM) {
      log.checker += 1;
      const user = String(req.messages.find((m) => m.role === 'user').content);
      const nums = [...new Set([...user.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))];
      // the text of a file as shown in this prompt (its own block, up to the next file); null when not shown
      const blockOf = (n) => {
        const head = `FILE docs/item-${n}.md (whole file):`;
        const at = user.indexOf(head);
        if (at < 0) return null;
        return user.slice(at + head.length).split('\nFILE ')[0].replace(/^\d+\| ?/gm, '').trim();
      };
      const items = nums.map((n) => {
        // a stub in the file is a proven FAIL (its line is quoted); an empty file shown whole is a FAIL with missing: true;
        // any other file gets a PASS with its own line
        const block = blockOf(n);
        if (block !== null && block.includes(`TODO: заметка ${n} не написана`)) {
          return { n, status: 'fail', file: `docs/item-${n}.md`, line: 0, quote: `TODO: заметка ${n} не написана`, output: '', missing: false, note: 'заглушка' };
        }
        if (block === '') return { n, status: 'fail', file: `docs/item-${n}.md`, line: 0, quote: '', output: '', missing: true, note: 'файл пустой' };
        return { n, status: 'pass', file: `docs/item-${n}.md`, line: 0, quote: `note for docs/item-${n}.md`, output: '', missing: false, note: '' };
      });
      return { content: JSON.stringify({ items, broken: [] }) };
    }
    if (sys.startsWith(AGENT_SYSTEM)) {
      log.agent.push(req);
      const msgs = req.messages;
      const user = String(msgs.find((m) => m.role === 'user').content);
      const tools = toolCount(msgs);
      if (readFirst && tools === 0) return { content: '', toolCalls: [{ function: { name: 'ws_read', arguments: { path: readFirst } } }] };
      // the card's own items: the items section of its task (the owner words in the task hold every item of the request)
      const section = (user.match(/\nitems:\n([\s\S]*?)(?:\n\n|$)/) || [])[1] || '';
      const items = [...new Set([...section.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
      const key = items.join(',');
      if (tools === 0 || (readFirst && tools === 1)) attempts.set(key, (attempts.get(key) || 0) + 1);
      const plan = agentPlan(items, attempts.get(key) || 1);
      const done = readFirst ? tools - 1 : tools;
      if (done < plan.length) {
        // the card with items 10..13 writes empty files: no item is done, so its rollback goes back to the original (new files removed)
        // a plan entry {path, text} writes its own text (a stub)
        const entry = plan[done];
        const path = typeof entry === 'string' ? entry : entry.path;
        const text = typeof entry !== 'string' ? entry.text : items.includes(10) ? '' : `note for ${entry}\n`;
        return { content: '', toolCalls: [{ function: { name: 'ws_write', arguments: { path, content: text } } }] };
      }
      return { content: 'report: changed the files' };
    }
    if (req.format) {
      log.manager += 1;
      return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    }
    log.scout += 1;
    return { content: '', toolCalls: [] }; // a read-only look finds nothing
  };
  return { chat, log };
}

// An engine on a temp project folder and a temp data folder. S holds the settings; the test may change them.
function makeEngine({ model, settings = {}, root = tmp('swarm-proj-'), now = null }) {
  // the swarm's own stop and limit tests use the same folders and model as the others
  const dataDir = tmp('swarm-data-');
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, ...settings,
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat, swarmInPlace: true, now });
  return { eng, root, dataDir, S };
}

const cardsOf = (dataDir, root, parent) => createCardStore(cardsDir(dataDir, projectName(root))).byParent(parent);

// 13 items: the swarm cuts them into 3 cards (5, 4, 4). Card 1 is done at once; card 2 misses item 7 at first and gets it back;
// card 3 writes empty files and never item 11, so it fails three times and its own new files are rolled back.
const ITEMS = 13;
const quotesOf = () => Array.from({ length: ITEMS }, (_, i) => `Сделай заметку ${i + 1} в docs/item-${i + 1}.md`);
const thirteen = () => {
  const quotes = quotesOf();
  return briefJson(quotes.map((q, i) => ({ text: `заметка ${i + 1}: docs/item-${i + 1}.md`, quote: q, check: { type: 'judge', value: `docs/item-${i + 1}.md` } })));
};
const planThirteen = (items, attempt) => {
  const all = items.map((n) => `docs/item-${n}.md`);
  if (items.includes(1)) return all;
  // card 2, first round: item 7 is written as a stub, the checker proves it is not done (its line is quoted)
  if (items.includes(6)) return attempt === 1 ? all.map((p) => (p === 'docs/item-7.md' ? { path: p, text: 'TODO: заметка 7 не написана\n' } : p)) : all;
  if (items.includes(10)) return all.filter((p) => p !== 'docs/item-11.md');
  return all;
};

test('(a) 13 items: 3 cards; accepted by the checker proof, returned and fixed the second time, the failed card keeps its files (no red tests)', async () => {
  const model = fakeModel({ briefs: [thirteen()], agentPlan: planThirteen });
  const { eng, root, dataDir } = makeEngine({ model, settings: {} });
  try {
    const events = [];
    const text = msgOf(quotesOf());
    const r = await eng.send(text, { emit: (e) => events.push(e) });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.swarm.path, 'swarm');
    const cards = cardsOf(dataDir, root, r.swarm.parent);
    assert.equal(cards.length, 3);
    // cards are told apart by their first item (the list order of the store is by creation time, not by the items)
    const byFirst = new Map(cards.map((c) => [c.items[0].n, c]));
    assert.deepEqual([...byFirst.keys()].sort((x, y) => x - y), [1, 6, 10]);
    assert.deepEqual(cards.map((c) => c.items.length).sort(), [4, 4, 5]);
    assert.equal(byFirst.get(1).status, 'accepted');
    assert.equal(byFirst.get(6).status, 'accepted');
    assert.equal(byFirst.get(6).round, 2, 'the second card was returned once');
    assert.equal(byFirst.get(10).status, 'failed');
    assert.equal(model.log.brief.length, 1, 'one brief call');
    // the files on disk: 1..9 written; the failed card has no red test before or after, so its files stay as they are
    for (let n = 1; n <= 9; n += 1) assert.equal(fs.readFileSync(path.join(root, `docs/item-${n}.md`), 'utf8'), `note for docs/item-${n}.md\n`);
    assert.equal(fs.existsSync(path.join(root, 'docs/item-11.md')), false, 'item 11 was never written');
    for (const n of [10, 12, 13]) assert.equal(fs.readFileSync(path.join(root, `docs/item-${n}.md`), 'utf8'), '', `item ${n}`);
    // the owner lines come from code only
    assert.ok(r.reply.startsWith('Сделано 9 из 13.'), r.reply); // items, not cards
    assert.ok(r.reply.includes('правки оставил'), r.reply);
    assert.ok(events.some((e) => e.type === 'swarm' && e.phase === 'card-returned'));
    assert.ok(events.some((e) => e.type === 'swarm' && e.phase === 'card-failed'));
    assert.ok(!events.some((e) => e.type === 'swarm' && e.phase === 'rollback'));
  } finally {
    cleanup(root, dataDir);
  }
});

test('(b) swarmEnabled false: the brief is not called, the manager is asked as before; its "no task" for file work goes to the project agent', async () => {
  const model = fakeModel({ briefs: [thirteen()], agentPlan: planThirteen });
  const { eng, root, dataDir } = makeEngine({ model, settings: { swarmEnabled: false } });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.task.role, 'agent');
    assert.equal(r.swarm, undefined);
    assert.equal(model.log.brief.length, 0);
    assert.equal(model.log.manager, 1);
    assert.equal(fs.existsSync(path.join(root, 'docs')), false);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(b2) swarm() with swarmEnabled false: returns an error, the brief and the model are not called, no files appear', async () => {
  const model = fakeModel({ briefs: [thirteen()], agentPlan: planThirteen });
  const { eng, root, dataDir } = makeEngine({ model, settings: { swarmEnabled: false } });
  try {
    const r = await eng.swarm({ text: 'x' });
    assert.equal(r.error, 'the swarm is off: switch on swarmEnabled');
    assert.equal(model.log.brief.length, 0);
    assert.equal(model.log.manager, 0);
    assert.equal(fs.existsSync(path.join(root, 'docs')), false);
  } finally {
    cleanup(root, dataDir);
  }
});

// An irreversible question: item 2 (delete the old config) waits for a clear yes.
function irreversibleBrief() {
  const quotes = ['Поправь скин в профиле', 'Удали старый конфиг'];
  return {
    text: msgOf(quotes),
    brief: briefJson([
      { text: 'скин', quote: quotes[0], check: { type: 'judge', value: 'docs/item-1.md' } },
      { text: 'конфиг', quote: quotes[1], check: { type: 'judge', value: 'docs/item-2.md' } },
    ], { unclear: [{ item: 2, why: 'удалять ли конфиг', reason: 'irreversible', options: ['да', 'нет'], default: 'да' }] }),
  };
}
const irrPlan = (items) => items.map((n) => `docs/item-${n}.md`);

test('(c) irreversible: "нет" declines it; "да" in a new request runs it; other text is a new request', async () => {
  // "нет" after the question: the item is not run
  {
    const { text, brief } = irreversibleBrief();
    const model = fakeModel({ briefs: [brief], agentPlan: irrPlan });
    const { eng, root, dataDir } = makeEngine({ model });
    try {
      const r1 = await eng.send(text);
      assert.equal(r1.swarm.status, 'waiting');
      const r2 = await eng.send('нет');
      assert.equal(model.log.brief.length, 1, 'the answer is not a new request');
      assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), false, 'declined item is not run');
      assert.ok(r2.reply.length > 0);
    } finally {
      cleanup(root, dataDir);
    }
  }
  // "да" to a new request with the same question: the item runs
  {
    const { text, brief } = irreversibleBrief();
    const model = fakeModel({ briefs: [brief, brief], agentPlan: irrPlan });
    const { eng, root, dataDir } = makeEngine({ model });
    try {
      const r1 = await eng.send(text);
      assert.equal(r1.swarm.status, 'waiting');
      const before = model.log.agent.length;
      await eng.send('да');
      assert.ok(model.log.agent.length > before, 'the agent runs after the yes');
      assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), true, 'the item runs after a clear yes');
    } finally {
      cleanup(root, dataDir);
    }
  }
  // other text after the question: a new request, which goes to the brief again
  {
    const { text, brief } = irreversibleBrief();
    const model = fakeModel({ briefs: [brief, brief], agentPlan: irrPlan });
    const { eng, root, dataDir } = makeEngine({ model });
    try {
      const r1 = await eng.send(text);
      assert.equal(r1.swarm.status, 'waiting');
      await eng.send('расскажи про погоду');
      // the brief is asked again for the new text (its quotes are not in it, so the call may repeat; the same brief fails there)
      assert.ok(model.log.brief.length >= 2, 'a new request asks the brief again');
      const last = model.log.brief[1].messages.map((m) => m.content).join('\n');
      assert.ok(last.includes('расскажи про погоду'));
      assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), false);
    } finally {
      cleanup(root, dataDir);
    }
  }
});

test('(d) projectMapEnabled: the agent system text has PROJECT OVERVIEW, the same in every request of the run; the project folder gets no new files', async () => {
  const root = tmp('swarm-map-');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'alpha.js'), 'function alpha() {\n  return 1;\n}\n');
  const model = fakeModel({ briefs: [], readFirst: 'src/alpha.js' });
  const { eng, dataDir } = makeEngine({ model, root, settings: { projectMapEnabled: true, swarmEnabled: false } });
  const listing = () => {
    const out = [];
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        out.push(r);
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
      }
    };
    walk(root, '');
    return out.sort();
  };
  try {
    const before = listing();
    const task = { title: 'T', role: 'agent', goal: 'Посмотри src', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
    const events = [];
    await eng.run(task, (e) => events.push(e));
    assert.ok(model.log.agent.length >= 2, 'the run made at least two requests');
    const systems = model.log.agent.map((req) => String(req.messages[0].content));
    for (const sys of systems) assert.ok(sys.includes('PROJECT OVERVIEW'), 'PROJECT OVERVIEW in the system text');
    assert.ok(systems.every((sys) => sys === systems[0]), 'the same system text in every request of the run');
    assert.ok(systems[0].includes('alpha.js'), 'the map names the file');
    assert.ok(events.some((e) => e.type === 'map'));
    assert.deepEqual(listing(), before, 'nothing appeared in the project folder');
  } finally {
    cleanup(root, dataDir);
  }
});

// (e) the executor writes one file; the owner may change it after that write. The card records the write and the owner's change.
async function oneItemWrite({ ownerChanges }) {
  const quote = 'Сделай заметку 1 в docs/item-1.md';
  const one = briefJson([{ text: 'заметка 1: docs/item-1.md', quote, check: { type: 'judge', value: 'docs/item-1.md' } }]);
  const model = fakeModel({ briefs: [one], agentPlan: (items) => items.map((n) => `docs/item-${n}.md`) });
  const inner = model.chat;
  const { eng, root, dataDir } = (() => {
    model.chat = async (req) => {
      const sys = String(req.messages[0].content);
      const tools = req.messages.filter((m) => m.role === 'tool').length;
      if (ownerChanges && sys.startsWith(AGENT_SYSTEM) && tools === 1) fs.writeFileSync(path.join(root, 'docs/item-1.md'), 'OWNER\n');
      return inner(req);
    };
    return makeEngine({ model, settings: { swarmChecker: false } });
  })();
  try {
    const r = await eng.send(msgOf([quote]));
    assert.equal(r.error, undefined, r.error);
    const cards = cardsOf(dataDir, root, r.swarm.parent);
    const file = fs.readFileSync(path.join(root, 'docs/item-1.md'), 'utf8');
    return { entry: cards[0].roll.files['docs/item-1.md'], file, cards };
  } finally {
    cleanup(root, dataDir);
  }
}

test('(e) the owner changes the file after the executor wrote it: the card marks it foreign and keeps the owner text', async () => {
  const { entry, file } = await oneItemWrite({ ownerChanges: true });
  assert.equal(file, 'OWNER\n');
  assert.equal(entry.foreign, true);
});

test('(e2) no owner change: the executor write is the last state, the card does not mark the file foreign', async () => {
  const { entry, file } = await oneItemWrite({ ownerChanges: false });
  assert.equal(file, 'note for docs/item-1.md\n');
  assert.equal(entry.foreign, false);
});

// ---- waiting answers (swarmwait.js) ----

// The classifier is asked with the system text "The owner was asked ..."; this answers it with the given verdict.
function withClassifier(model, verdict) {
  const inner = model.chat;
  model.chat = async (req) => {
    if (String(req.messages[0].content).startsWith('The owner was asked')) return { content: JSON.stringify(verdict) };
    return inner(req);
  };
  return model;
}

// A second engine on the same data folder and project folder: a restart.
function engineAgain(model, root, dataDir, S) {
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  return createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat, swarmInPlace: true });
}

test('(w1) a new request after a question is a new request; the waiting card is named in the reply; "да" from another chat does not run it', async () => {
  const { text, brief } = irreversibleBrief();
  const model = fakeModel({ briefs: [brief, brief, brief], agentPlan: irrPlan });
  const { eng, root, dataDir } = makeEngine({ model });
  try {
    const r1 = await eng.send(text);
    assert.equal(r1.swarm.status, 'waiting');
    const r2 = await eng.send('Создай файл docs/other.md с текстом');
    assert.ok(model.log.brief.length > 1, 'the long request goes to the brief as a new request');
    assert.match(r2.reply, /Ещё ждёт ответа|Still waiting/);
    const card = cardsOf(dataDir, root, r1.swarm.parent).find((c) => c.reason === 'question');
    assert.ok(card, 'the waiting card is still on disk');
    eng.resume('another-chat', []);
    await eng.send('да');
    assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), false, 'a yes after another chat does not run the irreversible item');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(w2) restart: the waiting answer survives a new engine on the same folders; "да" runs it', async () => {
  const { text, brief } = irreversibleBrief();
  const model = fakeModel({ briefs: [brief], agentPlan: irrPlan });
  const { eng, root, dataDir, S } = makeEngine({ model });
  try {
    const r1 = await eng.send(text);
    assert.equal(r1.swarm.status, 'waiting');
    const chatId = eng.chatId;
    const eng2 = engineAgain(model, root, dataDir, S);
    eng2.resume(chatId, []);
    await eng2.send('да');
    assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), true, 'the item runs after the yes that came after the restart');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(w3) a long answer the classifier takes for an answer resumes the waiting request; a long new request does not', async () => {
  const { text, brief } = irreversibleBrief();
  {
    const model = withClassifier(fakeModel({ briefs: [brief], agentPlan: irrPlan }), { answers: true, new_request: false });
    const { eng, root, dataDir } = makeEngine({ model });
    try {
      await eng.send(text);
      await eng.send('Ну, в общем, конфиг мне не нужен, так что удаляй его уж точно сейчас');
      assert.equal(model.log.brief.length, 1, 'the answer resumes the request; it is not a new brief');
    } finally {
      cleanup(root, dataDir);
    }
  }
  {
    const model = withClassifier(fakeModel({ briefs: [brief, brief], agentPlan: irrPlan }), { answers: true, new_request: true });
    const { eng, root, dataDir } = makeEngine({ model });
    try {
      await eng.send(text);
      await eng.send('нет, лучше сделай docs/x.md');
      assert.ok(model.log.brief.length > 1, 'a message with a new request is a new request');
      assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), false);
    } finally {
      cleanup(root, dataDir);
    }
  }
});

// ---- stop and limits ----

// The executor's model calls go to fn(req, inner); the rest of the fake model is kept.
function wrapAgent(model, fn) {
  const inner = model.chat;
  model.chat = (req) => {
    const sys = String(req.messages[0].content);
    if (sys.startsWith(AGENT_SYSTEM)) {
      model.log.agent.push(req);
      return fn(req, () => inner(req));
    }
    return inner(req);
  };
  return model;
}
// A model call that waits until its signal is aborted, then fails the way an aborted request does.
const hangUntilAbort = (req) => new Promise((_, rej) => {
  if (req.signal && req.signal.aborted) rej(new Error('aborted'));
  else if (req.signal) req.signal.addEventListener('abort', () => rej(new Error('aborted')));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('(s-a) the owner stops during the executor call: send returns "stopped", cards stay on disk, no further call', async () => {
  const model = wrapAgent(fakeModel({ briefs: [briefJson([{ text: 'заметка 1', quote: 'Сделай заметку 1 в docs/item-1.md', check: { type: 'judge', value: 'docs/item-1.md' } }])] }), hangUntilAbort);
  const { eng, root, dataDir } = makeEngine({ model, settings: { swarmChecker: false } });
  const ac = new AbortController();
  try {
    setTimeout(() => ac.abort(), 150);
    const r = await eng.send('Сделай заметку 1 в docs/item-1.md', { signal: ac.signal });
    assert.equal(r.swarm.status, 'stopped');
    assert.ok(cardsOf(dataDir, root, r.swarm.parent).length > 0, 'the cards are kept');
    const calls = model.log.agent.length;
    await sleep(120);
    assert.equal(model.log.agent.length, calls, 'no model call after the stop');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(s-b) the owner stops on the first of two tool calls of one answer: the second file is not written', async () => {
  const quotes = ['Сделай заметку 1 в docs/item-1.md', 'Сделай заметку 2 в docs/item-2.md'];
  const brief = briefJson(quotes.map((q, i) => ({ text: `заметка ${i + 1}`, quote: q, check: { type: 'judge', value: `docs/item-${i + 1}.md` } })));
  const model = fakeModel({ briefs: [brief] });
  const inner = model.chat;
  model.chat = (req) => {
    if (String(req.messages[0].content).startsWith(AGENT_SYSTEM) && req.messages.filter((m) => m.role === 'tool').length === 0) {
      model.log.agent.push(req);
      return { content: '', toolCalls: [
        { function: { name: 'ws_write', arguments: { path: 'docs/item-1.md', content: 'one\n' } } },
        { function: { name: 'ws_write', arguments: { path: 'docs/item-2.md', content: 'two\n' } } },
      ] };
    }
    return inner(req);
  };
  const { eng, root, dataDir } = makeEngine({ model, settings: { swarmChecker: false } });
  const ac = new AbortController();
  try {
    const r = await eng.send(msgOf(quotes), { signal: ac.signal, emit: (e) => { if (e.type === 'edit') ac.abort(); } });
    assert.equal(r.swarm.status, 'stopped');
    assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), false, 'the second write of the answer is not run');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(s-c) swarmCardMaxMinutes: a card whose call hangs is cut at its time; send returns', async () => {
  const model = wrapAgent(fakeModel({ briefs: [briefJson([{ text: 'заметка 1', quote: 'Сделай заметку 1 в docs/item-1.md', check: { type: 'judge', value: 'docs/item-1.md' } }])] }), hangUntilAbort);
  const { eng, root, dataDir } = makeEngine({ model, settings: { swarmChecker: false, swarmCardMaxMinutes: 0.005 } });
  try {
    const r = await eng.send('Сделай заметку 1 в docs/item-1.md');
    assert.equal(typeof r.reply, 'string');
    assert.ok(model.log.agent.length >= 1);
    assert.equal(fs.existsSync(path.join(root, 'docs/item-1.md')), false);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(s-d) swarmMaxMinutes: after the request time is over the next card is not started', async () => {
  // a fake clock: the model calls of the first card (items 1..5) move it 11 minutes on, past the 10-minute request time
  let clock = 0;
  const model = wrapAgent(fakeModel({ briefs: [thirteen()], agentPlan: planThirteen }), (req, inner) => {
    const user = String(req.messages.find((m) => m.role === 'user').content);
    const items = (user.match(/\nitems:\n([\s\S]*?)(?:\n\n|$)/) || [])[1] || '';
    if (items.includes('docs/item-5.md') && !items.includes('docs/item-6.md')) clock = 11 * 60000;
    return inner();
  });
  const { eng, root, dataDir } = makeEngine({ model, settings: { swarmChecker: false, swarmMaxMinutes: 10 }, now: () => clock });
  try {
    await eng.send(msgOf(quotesOf()));
    assert.equal(fs.existsSync(path.join(root, 'docs/item-1.md')), true, 'the first card ran');
    assert.equal(fs.existsSync(path.join(root, 'docs/item-6.md')), false, 'the second card did not start');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(w4) a long yes counts only for the question still live in this chat: a foreign chat in between blocks it even if the classifier says answer; right after the question it runs', async () => {
  const { text, brief } = irreversibleBrief();
  const YES = 'да, давай, конечно, всё это пожалуйста';
  {
    const verdict = { answers: false, new_request: true };
    const model = withClassifier(fakeModel({ briefs: [brief, brief, brief], agentPlan: irrPlan }), verdict);
    let asked = 0;
    const inner = model.chat;
    model.chat = async (req) => {
      if (String(req.messages[0].content).startsWith('The owner was asked')) asked += 1;
      return inner(req);
    };
    const { eng, root, dataDir } = makeEngine({ model });
    try {
      const r1 = await eng.send(text);
      assert.equal(r1.swarm.status, 'waiting');
      const chatId = eng.chatId;
      eng.resume('another-chat', []);
      await eng.send('Создай файл docs/other.md с текстом');
      verdict.answers = true;
      eng.resume(chatId, []);
      const before = asked;
      await eng.send(YES);
      assert.equal(asked, before, 'the classifier is not asked about a yes that is not for a live question');
      assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), false, 'the irreversible item is not run by a yes after a foreign chat');
    } finally {
      cleanup(root, dataDir);
    }
  }
  {
    const verdict = { answers: true, new_request: false };
    const model = withClassifier(fakeModel({ briefs: [brief], agentPlan: irrPlan }), verdict);
    const { eng, root, dataDir } = makeEngine({ model });
    try {
      const r1 = await eng.send(text);
      assert.equal(r1.swarm.status, 'waiting');
      await eng.send(YES);
      assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), true, 'the same yes right after the question runs the item');
    } finally {
      cleanup(root, dataDir);
    }
  }
});
