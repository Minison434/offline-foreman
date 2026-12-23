'use strict';
// The swarm works in a copy of the project: a real engine (no swarmInPlace), a real workspace in
// temp folders, a fake model. Only the files of accepted cards go back to the owner's folder; everything else stays in the copy.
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
const { openCopy, applyChanges, closeCopy } = require('../src/main/swarmcopy');
const swarmwork = require('../src/main/swarmwork');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// the delete command of the cards: cmd.exe has no rm
const DELETE_OLD = `node -e "require('fs').unlinkSync('docs/old.md')"`;

// A brief answer in the shape brief.js reads: one item per quote, each checked by a file of its own.
function briefJson(items) {
  return JSON.stringify({
    kind: 'fix', goal: 'Заметки', size: 'normal',
    items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: { type: 'judge', value: it.check }, after: 0 })),
    do_not_touch: [], notes: [], assumptions: [], unclear: [],
  });
}
const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');

// 13 items: three cards (items 1-5, 6-9, 10-13), each item checked by docs/item-N.md
const ITEMS = 13;
const quotesOf = () => Array.from({ length: ITEMS }, (_, i) => `Сделай заметку ${i + 1} в docs/item-${i + 1}.md`);
const thirteen = () => briefJson(quotesOf().map((q, i) => ({ text: `заметка ${i + 1}`, quote: q, check: `docs/item-${i + 1}.md` })));

// The fake model. onStart(items) runs once when a card's project agent starts (a hook for the owner's own edits).
// steps(items) -> the tool calls of the card: {name, args}. The checker passes a file that has text and fails an empty one.
function fakeModel({ brief, steps = () => [], onStart = () => {} }) {
  const log = { agent: 0, manager: 0 };
  const started = new Set();
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) return { content: brief };
    if (sys === CHECKER_SYSTEM) {
      const user = String(req.messages.find((m) => m.role === 'user').content);
      const nums = [...new Set([...user.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))];
      const items = nums.map((n) => {
        const head = `FILE docs/item-${n}.md (whole file):`;
        const at = user.indexOf(head);
        const block = at < 0 ? null : user.slice(at + head.length).split('\nFILE ')[0].replace(/^\d+\| ?/gm, '').trim();
        if (block === '') return { n, status: 'fail', file: `docs/item-${n}.md`, line: 0, quote: '', output: '', missing: true, note: 'файл пустой' };
        return { n, status: 'pass', file: `docs/item-${n}.md`, line: 0, quote: `note for docs/item-${n}.md`, output: '', missing: false, note: '' };
      });
      return { content: JSON.stringify({ items, broken: [] }) };
    }
    if (sys.startsWith(AGENT_SYSTEM)) {
      log.agent += 1;
      const user = String(req.messages.find((m) => m.role === 'user').content);
      const section = (user.match(/\nitems:\n([\s\S]*?)(?:\n\n|$)/) || [])[1] || '';
      const items = [...new Set([...section.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
      const key = items.join(',');
      const tools = req.messages.filter((m) => m.role === 'tool').length;
      if (tools === 0 && !started.has(key)) {
        started.add(key);
        onStart(items);
      }
      const plan = steps(items);
      if (tools < plan.length) return { content: '', toolCalls: [{ function: { name: plan[tools].name, arguments: plan[tools].args } }] };
      return { content: 'report: done' };
    }
    if (req.format) {
      log.manager += 1;
      return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    }
    return { content: '', toolCalls: [] };
  };
  return { chat, log };
}

// The plain writes of a card: each item file gets its text (an empty text makes a failing item).
const writesOf = (items, textOf = (n) => `note for docs/item-${n}.md\n`) => items.map((n) => ({ name: 'ws_write', args: { path: `docs/item-${n}.md`, content: textOf(n) } }));

// An engine on a temp project and a temp data folder. The project agent runs in a copy (no swarmInPlace).
function makeEngine({ model, root, dataDir = tmp('swarmcopy-data-'), settings = {} }) {
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, allowShell: true, ...settings,
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
  return { eng, S, dataDir };
}

test('(1) the executor runs a script that corrupts other files: only the accepted card files reach the owner; the rest is named with the copy folder', async () => {
  const root = tmp('swarmcopy-p1-');
  put(root, 'script.js', "require('fs').writeFileSync('docs/other.md', 'CHANGED\\n');\n");
  put(root, 'docs/other.md', 'keep\n');
  const model = fakeModel({
    brief: thirteen(),
    steps: (items) => (items.includes(1) ? [{ name: 'ws_run', args: { command: 'node script.js' } }, ...writesOf(items)] : writesOf(items)),
  });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.swarm.path, 'swarm');
    for (let n = 1; n <= ITEMS; n += 1) assert.equal(get(root, `docs/item-${n}.md`), `note for docs/item-${n}.md\n`, `item ${n} is carried`);
    assert.equal(get(root, 'docs/other.md'), 'keep\n', 'the owner file is byte for byte as it was');
    assert.equal(get(root, 'script.js'), "require('fs').writeFileSync('docs/other.md', 'CHANGED\\n');\n");
    assert.ok(r.reply.includes('docs/other.md'), r.reply);
    assert.match(r.reply, /путь копии: .*hsc-/, r.reply);
    assert.match(r.reply, /Перенёс в проект/, r.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(2) a failed card: its files stay in the copy, the owner has none of them', async () => {
  const root = tmp('swarmcopy-p2-');
  const model = fakeModel({
    brief: thirteen(),
    steps: (items) => (items.includes(10) ? writesOf(items, () => '') : writesOf(items)),
  });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    for (let n = 1; n <= 9; n += 1) assert.ok(fs.existsSync(path.join(root, `docs/item-${n}.md`)), `item ${n} is carried`);
    for (const n of [10, 11, 12, 13]) assert.equal(fs.existsSync(path.join(root, `docs/item-${n}.md`)), false, `failed card: item ${n} is not at the owner`);
    assert.match(r.reply, /только в копии: .*docs\/item-10\.md/, r.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(3) the owner changes a file while the swarm works: a conflict line, the owner edit stays', async () => {
  const root = tmp('swarmcopy-p3-');
  put(root, 'docs/item-7.md', 'original\n');
  const model = fakeModel({
    brief: thirteen(),
    steps: (items) => writesOf(items),
    onStart: (items) => { if (items.includes(6)) put(root, 'docs/item-7.md', 'OWNER EDIT\n'); },
  });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(get(root, 'docs/item-7.md'), 'OWNER EDIT\n', 'the owner edit is not overwritten');
    assert.match(r.reply, /не перенёс, вы меняли файл: docs\/item-7\.md/, r.reply);
    assert.equal(get(root, 'docs/item-8.md'), 'note for docs/item-8.md\n', 'the rest of the card is carried');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(4) "откати": the carry goes back and names the files; an owner edit made after the swarm is not overwritten', async () => {
  const root = tmp('swarmcopy-p4-');
  const model = fakeModel({ brief: thirteen(), steps: (items) => writesOf(items) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(get(root, 'docs/item-2.md'), 'note for docs/item-2.md\n');
    put(root, 'docs/item-2.md', 'MY EDIT\n');
    const u = await eng.send('откати');
    assert.equal(u.swarm.path, 'undo', u.reply);
    assert.ok(u.reply.includes('вернул'), u.reply);
    assert.ok(u.reply.includes('docs/item-1.md'), u.reply);
    assert.equal(fs.existsSync(path.join(root, 'docs/item-1.md')), false, 'the file the swarm added is removed');
    assert.equal(get(root, 'docs/item-2.md'), 'MY EDIT\n', 'the owner edit is kept');
    assert.match(u.reply, /не вернул, файл меняли после роя: docs\/item-2\.md/, u.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(5) the copy cannot be opened (the data folder inside the project): the swarm does not touch the folder, the answer asks before any edit in the project', async () => {
  const root = tmp('swarmcopy-p5-');
  const dataDir = path.join(root, 'data-inside');
  fs.mkdirSync(dataDir);
  const model = fakeModel({ brief: thirteen(), steps: (items) => writesOf(items) });
  const { eng } = makeEngine({ model, root, dataDir });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.swarm.path, 'ask-inplace', r.reply);
    assert.match(r.swarm.reason, /^copy: /);
    assert.equal(model.log.agent, 0, 'no project agent ran');
    assert.ok(r.reply.includes('Рой не запускал'), r.reply);
    assert.ok(r.reply.includes('Править прямо в проекте? (да / нет)'), r.reply);
    assert.equal(fs.existsSync(path.join(root, 'docs')), false, 'the project folder got no swarm file');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(6) deletions: "удали" in the owner words carries them by itself; without the words they wait for a yes; a no leaves them', async () => {
  // (a) with the word: the card's deletion is carried at once
  {
    const root = tmp('swarmcopy-p6a-');
    put(root, 'docs/old.md', 'old\n');
    const brief = briefJson([
      { text: 'старый файл', quote: 'Удали файл docs/old.md', check: 'docs/item-1.md' },
      { text: 'заметка', quote: 'Сделай заметку 1 в docs/item-1.md', check: 'docs/item-1.md' },
    ]);
    const model = fakeModel({ brief, steps: (items) => [{ name: 'ws_run', args: { command: DELETE_OLD } }, ...writesOf(items)] });
    const { eng, dataDir } = makeEngine({ model, root });
    try {
      const r = await eng.send(msgOf(['Удали файл docs/old.md', 'Сделай заметку 1 в docs/item-1.md']));
      assert.equal(r.error, undefined, r.error);
      assert.equal(fs.existsSync(path.join(root, 'docs/old.md')), false, 'the deletion is carried by itself');
      assert.match(r.reply, /Удалил в проекте: docs\/old\.md/, r.reply);
    } finally {
      cleanup(root, dataDir);
    }
  }
  // (b) without the word: waits; "да" carries it
  {
    const root = tmp('swarmcopy-p6b-');
    put(root, 'docs/old.md', 'old\n');
    const brief = briefJson([
      { text: 'замена', quote: 'Замени старый файл docs/old.md', check: 'docs/item-1.md' },
      { text: 'заметка', quote: 'Сделай заметку 1 в docs/item-1.md', check: 'docs/item-1.md' },
    ]);
    const model = fakeModel({ brief, steps: (items) => [{ name: 'ws_run', args: { command: DELETE_OLD } }, ...writesOf(items)] });
    const { eng, dataDir } = makeEngine({ model, root });
    try {
      const r = await eng.send(msgOf(['Замени старый файл docs/old.md', 'Сделай заметку 1 в docs/item-1.md']));
      assert.equal(r.error, undefined, r.error);
      assert.equal(get(root, 'docs/old.md'), 'old\n', 'the deletion waits');
      assert.match(r.reply, /ждут вашего «да» на удаление: docs\/old\.md/, r.reply);
      const yes = await eng.send('да');
      assert.equal(fs.existsSync(path.join(root, 'docs/old.md')), false, 'a yes carries the deletion');
      assert.match(yes.reply, /Удалил в проекте: docs\/old\.md/, yes.reply);
    } finally {
      cleanup(root, dataDir);
    }
  }
  // (c) without the word: a no leaves the file
  {
    const root = tmp('swarmcopy-p6c-');
    put(root, 'docs/old.md', 'old\n');
    const brief = briefJson([
      { text: 'замена', quote: 'Замени старый файл docs/old.md', check: 'docs/item-1.md' },
      { text: 'заметка', quote: 'Сделай заметку 1 в docs/item-1.md', check: 'docs/item-1.md' },
    ]);
    const model = fakeModel({ brief, steps: (items) => [{ name: 'ws_run', args: { command: DELETE_OLD } }, ...writesOf(items)] });
    const { eng, dataDir } = makeEngine({ model, root });
    try {
      await eng.send(msgOf(['Замени старый файл docs/old.md', 'Сделай заметку 1 в docs/item-1.md']));
      const no = await eng.send('нет');
      assert.equal(get(root, 'docs/old.md'), 'old\n', 'a no leaves the file');
      assert.match(no.reply, /Удаления не делаю: docs\/old\.md/, no.reply);
    } finally {
      cleanup(root, dataDir);
    }
  }
});

test('(6d) 11 deletions wait: the limit of deletions carried by themselves is 10 per request', async () => {
  const root = tmp('swarmcopy-p6d-');
  const names = Array.from({ length: 11 }, (_, i) => `docs/d${i + 1}.md`);
  for (const n of names) put(root, n, 'x\n');
  const dataDir = tmp('swarmcopy-p6d-data-');
  const opened = await swarmwork.openWork({ dataDir, realRoot: root });
  assert.equal(opened.ok, true, opened.message);
  const work = opened.work;
  try {
    for (const n of names) fs.unlinkSync(path.join(work.dir, n));
    const card = { id: 'c-del', parent: 'p-del', status: 'accepted', owner_words: 'Удали все старые файлы', items: [], roll: { files: {} }, result: { files_changed: [] } };
    work.noteTouched('c-del', names);
    await work.transferCard(card, [card]);
    for (const n of names) assert.equal(fs.existsSync(path.join(root, n)), true, `${n} waits at the owner`);
    const lines = await work.report('Russian');
    assert.ok(lines.some((l) => l.startsWith('ждут вашего «да» на удаление: ') && l.includes('docs/d11.md')), lines.join('\n'));
    await work.applyPending();
    for (const n of names) assert.equal(fs.existsSync(path.join(root, n)), false, `${n} is deleted after the yes`);
  } finally {
    await work.finish({ keep: false });
    cleanup(root, dataDir);
  }
});

test('(7) dependencies: an npm install in the copy makes the copy own folder and leaves the owner folder alone; a pip install is refused; a change of the real dependencies is named', async () => {
  // (a) the rule itself: the copy gets its own folder, the owner folder is not touched, no npm runs
  {
    const root = tmp('swarmcopy-p7a-');
    put(root, 'node_modules/lib/index.js', 'module.exports = 1;\n');
    put(root, 'src/a.js', 'a\n');
    const dataDir = tmp('swarmcopy-p7a-data-');
    const opened = await swarmwork.openWork({ dataDir, realRoot: root });
    assert.equal(opened.ok, true, opened.message);
    const { work } = opened;
    try {
      assert.equal(work.guardCopy.deps('npm install x', { cwd: work.dir }), null);
      const inCopy = path.join(work.dir, 'node_modules');
      assert.equal(fs.lstatSync(inCopy).isSymbolicLink(), false, 'the copy has its own folder now');
      assert.equal(fs.readFileSync(path.join(inCopy, 'lib/index.js'), 'utf8'), 'module.exports = 1;\n');
      assert.equal(get(root, 'node_modules/lib/index.js'), 'module.exports = 1;\n', 'the owner folder is intact');
      assert.equal(work.guardCopy.linked.includes('node_modules'), false);
    } finally {
      await work.finish({ keep: false });
      cleanup(root, dataDir);
    }
  }
  // (b) pip install outside a venv in the copy: refused, no question to the owner
  {
    const root = tmp('swarmcopy-p7b-');
    const dataDir = tmp('swarmcopy-p7b-data-');
    const opened = await swarmwork.openWork({ dataDir, realRoot: root });
    assert.equal(opened.ok, true, opened.message);
    const { work } = opened;
    try {
      const r = work.guardCopy.deps('pip install requests', { cwd: work.dir });
      assert.equal(r.noAsk, true);
      assert.match(r.why, /only into a virtual environment inside the copy/);
    } finally {
      await work.finish({ keep: false });
      cleanup(root, dataDir);
    }
  }
  // (c) a change of the real dependencies while the swarm works: the reply names them
  {
    const root = tmp('swarmcopy-p7c-');
    put(root, 'node_modules/lib/index.js', 'module.exports = 1;\n');
    const model = fakeModel({
      brief: thirteen(),
      steps: (items) => writesOf(items),
      onStart: () => fs.mkdirSync(path.join(root, 'node_modules', 'newpkg')),
    });
    const { eng, dataDir } = makeEngine({ model, root });
    try {
      const r = await eng.send(msgOf(quotesOf()));
      assert.equal(r.error, undefined, r.error);
      assert.match(r.reply, /изменились настоящие зависимости: node_modules/, r.reply);
    } finally {
      cleanup(root, dataDir);
    }
  }
});

test('(7d) the executor runs pip install outside a venv: refused without a question, the reply does not ask for a yes', async () => {
  const root = tmp('swarmcopy-p7d-');
  const model = fakeModel({
    brief: thirteen(),
    steps: (items) => (items.includes(1) ? [{ name: 'ws_run', args: { command: 'pip install requests' } }, ...writesOf(items)] : writesOf(items)),
  });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.doesNotMatch(r.reply, /нужно ваше да/, r.reply);
    assert.equal(get(root, 'docs/item-13.md'), 'note for docs/item-13.md\n', 'the other cards are carried');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(8) startup after a carry that was cut off (journal applying, dead pid): the carry is undone and a line says so', async () => {
  const root = tmp('swarmcopy-p8-');
  put(root, 'docs/a.md', 'orig\n');
  const dataDir = tmp('swarmcopy-p8-data-');
  const opened = await openCopy({ root, dataDir });
  assert.equal(opened.ok, true, opened.message);
  const copy = opened.copy;
  try {
    put(copy.dir, 'docs/a.md', 'swarm\n');
    const res = await applyChanges(copy, { allowDeletes: false });
    assert.deepEqual(res.written, ['docs/a.md']);
    assert.equal(get(root, 'docs/a.md'), 'swarm\n');
    // the journal of that carry says it was cut off by a dead process
    const bRoot = path.join(dataDir, 'backup');
    const key = fs.readdirSync(bRoot)[0];
    const applyId = fs.readdirSync(path.join(bRoot, key))[0];
    const jfile = path.join(bRoot, key, applyId, 'journal.json');
    const j = JSON.parse(fs.readFileSync(jfile, 'utf8'));
    j.state = 'applying';
    j.pid = 999999;
    fs.writeFileSync(jfile, JSON.stringify(j, null, 1));
    const model = fakeModel({ brief: thirteen(), steps: () => [] });
    const { eng } = makeEngine({ model, root, dataDir });
    const lines = await eng.swarmStartup();
    assert.ok(lines.length >= 1, 'a line about the recovery');
    assert.ok(lines.some((l) => l.includes('docs/a.md')), lines.join('\n'));
    assert.equal(get(root, 'docs/a.md'), 'orig\n', 'the cut carry is undone');
    const next = await eng.send('что нового в проекте?');
    assert.ok(next.reply.includes('docs/a.md'), `the recovery line is in the next reply: ${next.reply}`);
  } finally {
    closeCopy(copy);
    cleanup(root, dataDir);
  }
});

test('(9) swarmEnabled false: no copy, no backup and no last-carry folder appear in the data folder', async () => {
  const root = tmp('swarmcopy-p9-');
  const model = fakeModel({ brief: thirteen(), steps: (items) => writesOf(items) });
  const { eng, dataDir } = makeEngine({ model, root, settings: { swarmEnabled: false } });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.task.role, 'agent'); // "no task" for file work goes to the project agent
    assert.equal(model.log.agent, 0);
    for (const d of ['w', 'backup', 'swarm-last']) assert.equal(fs.existsSync(path.join(dataDir, d)), false, `${d} is not created`);
  } finally {
    cleanup(root, dataDir);
  }
});
