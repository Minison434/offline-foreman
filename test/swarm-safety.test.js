'use strict';
// Safety of the swarm copy: a locked project file, the state of a cut-off carry, a new request beside an old
// one, a copy that does not open, the undo of a conflict, "done" only when all is carried, the case-only rename, the git head.
// A real engine, real workspace in temp folders, a fake model (the harness of test/swarm-carry.test.js).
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

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const has = (root, rel) => fs.existsSync(path.join(root, rel));
const stateFileOf = (dataDir, root) => {
  const dir = path.join(dataDir, 'swarm-pending');
  return fs.existsSync(dir) ? path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.json')) || 'none') : null;
};

// 13 items: cards 1-5, 6-9, 10-13. Items 1-5 have no checker answer (their card has no proof: unverified); items 10-13 are written empty (failed).
const ITEMS = 13;
const SILENT = new Set([1, 2, 3, 4, 5]);
const EMPTY = new Set([10, 11, 12, 13]);
const quotesOf = () => Array.from({ length: ITEMS }, (_, i) => `Сделай заметку ${i + 1} в docs/item-${i + 1}.md`);
const briefJson = (items) => JSON.stringify({
  kind: 'fix', goal: 'Заметки', size: 'normal',
  items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: { type: 'judge', value: it.check }, after: 0 })),
  do_not_touch: [], notes: [], assumptions: [], unclear: [],
});
const thirteen = () => briefJson(quotesOf().map((q, i) => ({ text: `заметка ${i + 1}`, quote: q, check: `docs/item-${i + 1}.md` })));
const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');

// The fake model: the checker answers for item files except SILENT; an empty file fails. The project agent writes its items.
function fakeModel({ brief = thirteen(), steps = (items) => writesOf(items), silent = SILENT }) {
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) return { content: brief };
    if (sys === CHECKER_SYSTEM) {
      const user = String(req.messages.find((m) => m.role === 'user').content);
      const nums = [...new Set([...user.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))];
      const items = nums.filter((n) => !silent.has(n)).map((n) => {
        const head = `FILE docs/item-${n}.md (whole file):`;
        const at = user.indexOf(head);
        const block = at < 0 ? null : user.slice(at + head.length).split('\nFILE ')[0].replace(/^\d+\| ?/gm, '').trim();
        if (block === '') return { n, status: 'fail', file: `docs/item-${n}.md`, line: 0, quote: '', output: '', missing: true, note: 'файл пустой' };
        return { n, status: 'pass', file: `docs/item-${n}.md`, line: 0, quote: `note for docs/item-${n}.md`, output: '', missing: false, note: '' };
      });
      return { content: JSON.stringify({ items, broken: [] }) };
    }
    if (sys.startsWith(AGENT_SYSTEM)) {
      const user = String(req.messages.find((m) => m.role === 'user').content);
      const section = (user.match(/\nitems:\n([\s\S]*?)(?:\n\n|$)/) || [])[1] || '';
      const items = [...new Set([...section.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
      const tools = req.messages.filter((m) => m.role === 'tool').length;
      const plan = steps(items);
      if (tools < plan.length) return { content: '', toolCalls: [{ function: { name: plan[tools].name, arguments: plan[tools].args } }] };
      return { content: 'report: done' };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  return { chat };
}

const writesOf = (items, textOf = (n) => (EMPTY.has(n) ? '' : `note for docs/item-${n}.md\n`)) => items.map((n) => ({ name: 'ws_write', args: { path: `docs/item-${n}.md`, content: textOf(n) } }));

function makeEngine({ model, root, dataDir, settings = {} }) {
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, allowShell: true, ...settings,
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
  return { eng, S, dataDir };
}

// the number of the card of the reply with the given label ("не проверено" or "провалено или спорно")
const numberOf = (reply, label) => {
  const m = new RegExp(`(\\d+)\\) [^\\n]*\\[${label}\\]`).exec(reply);
  return m ? Number(m[1]) : null;
};

// a rename into the project fails with EPERM while `locked` is on (what a file held by another program does)
function lockProject(realRoot) {
  const state = { locked: true };
  const real = {};
  // every way a file is put into the project: rename over it, or a no-replace link / copy of a new one
  for (const [method, op] of [['renameSync', 'rename'], ['linkSync', 'link'], ['copyFileSync', 'copyfile']]) {
    const orig = fs[method];
    real[method] = orig;
    fs[method] = (a, b, ...rest) => {
      if (state.locked && String(b).startsWith(realRoot + path.sep)) {
        const e = new Error(`EPERM: operation not permitted, ${op} '${a}' -> '${b}'`);
        e.code = 'EPERM';
        throw e;
      }
      return orig(a, b, ...rest);
    };
  }
  return { state, restore: () => { Object.assign(fs, real); } };
}

test('(safety-1) a locked project file: the accepted cards are kept, the reply says the file is busy, «перенеси» carries them once it is free', async () => {
  const root = tmp('swarmsafe-1-');
  put(root, 'docs/keep.md', 'keep\n');
  const dataDir = tmp('swarmsafe-1-data-');
  const lock = lockProject(fs.realpathSync(root));
  const { eng } = makeEngine({ model: fakeModel({}), root, dataDir });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.match(r.reply, /занят другой программой/, r.reply);
    assert.equal(has(root, 'docs/item-6.md'), false, 'the accepted card is not in the project while the file is locked');
    const busy = await eng.send('перенеси');
    assert.match(busy.reply, /занят другой программой/, busy.reply);
    assert.equal(has(root, 'docs/item-6.md'), false, 'still not carried');
    assert.equal(get(root, 'docs/keep.md'), 'keep\n', 'the project is as it was');
    lock.state.locked = false;
    const c = await eng.send('перенеси');
    assert.equal(c.swarm.path, 'carry', c.reply);
    for (let n = 1; n <= 9; n += 1) assert.equal(has(root, `docs/item-${n}.md`), true, `item ${n} is carried after the lock`);
  } finally {
    lock.restore();
    cleanup(root, dataDir);
  }
});

test('(safety-1b) the locked accepted card survives a restart: a new engine on the same data folder carries it', async () => {
  const root = tmp('swarmsafe-1b-');
  const dataDir = tmp('swarmsafe-1b-data-');
  const lock = lockProject(fs.realpathSync(root));
  const first = makeEngine({ model: fakeModel({}), root, dataDir });
  try {
    await first.eng.send(msgOf(quotesOf()));
    lock.state.locked = false;
    const second = makeEngine({ model: fakeModel({}), root, dataDir });
    await second.eng.swarmStartup();
    const c = await second.eng.send('перенеси');
    assert.equal(c.swarm.path, 'carry', c.reply);
    for (let n = 1; n <= 9; n += 1) assert.equal(has(root, `docs/item-${n}.md`), true, `item ${n} is carried by the new engine`);
  } finally {
    lock.restore();
    cleanup(root, dataDir);
  }
});

// a request cut off after a carry: a child process carries an accepted card, edits the copy and exits without a flush
function cutOffChild({ dataDir, root }) {
  const mod = path.resolve(__dirname, '../src/main/swarmwork.js');
  const code = `
    const sw = require(${JSON.stringify(mod)});
    (async () => {
      const opened = await sw.openWork({ dataDir: ${JSON.stringify(dataDir)}, realRoot: ${JSON.stringify(root)} });
      const work = opened.work;
      work.setLabel('сделай заметку');
      const dir = work.dir;
      require('fs').mkdirSync(require('path').join(dir, 'notes'), { recursive: true });
      require('fs').writeFileSync(require('path').join(dir, 'notes/new.md'), 'carried\\n');
      require('fs').writeFileSync(require('path').join(dir, 'notes/left.md'), 'only in the copy\\n');
      const card = { id: 'card-1', status: 'accepted', goal: 'заметка', items: [], result: { files_changed: ['notes/new.md'] } };
      await work.transferCard(card, [card]);
      process.stdout.write(JSON.stringify({ dir }));
      process.exit(0);
    })().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
  `;
  const r = require('node:child_process').spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('(safety-2) a request cut off after a carry: the undo group is on disk, startup names the carried file and the copy, the line is said once', async () => {
  const root = tmp('swarmsafe-2-');
  put(root, 'docs/keep.md', 'keep\n');
  const dataDir = tmp('swarmsafe-2-data-');
  const realRoot = fs.realpathSync(root);
  const swarmwork = require('../src/main/swarmwork');
  try {
    const { dir } = cutOffChild({ dataDir, root: realRoot });
    assert.equal(has(root, 'notes/new.md'), true, 'the carry reached the project before the cut');
    assert.equal(swarmwork.hasLast(dataDir, realRoot), true, 'the undo group is on disk without a flush');
    const lines = await swarmwork.startup(dataDir, 'Russian');
    const line = lines.find((x) => /прервался/.test(x));
    assert.ok(line, JSON.stringify(lines));
    assert.match(line, /notes\/new\.md/, line);
    assert.ok(line.includes(dir), `the copy folder is named: ${line}`);
    assert.match(line, /откати/, line);
    const undo = await swarmwork.undoRequest({ dataDir, realRoot, lang: 'Russian' });
    assert.equal(has(root, 'notes/new.md'), false, 'the carried file is undone: ' + undo.join(' | '));
    const again = await swarmwork.startup(dataDir, 'Russian');
    assert.equal(again.some((x) => /прервался/.test(x)), false, 'the line is said once: ' + again.join(' | '));
  } finally {
    cleanup(root, dataDir);
  }
});

// two requests in a row: request 1 leaves a failed card (an empty file of item 1), request 2 an unverified one (item 2, silent checker)
function twoRequests({ root, dataDir }) {
  const steps = (items) => items.map((n) => ({ name: 'ws_write', args: { path: `docs/item-${n}.md`, content: n === 1 ? '' : `note ${n}\n` } }));
  const base = fakeModel({ silent: new Set([2]), steps });
  let brief = null;
  const model = { chat: (req) => (String(req.messages[0].content) === BRIEF_SYSTEM && brief ? Promise.resolve({ content: brief }) : base.chat(req)) };
  const ask = (eng, text, b) => { brief = b; return eng.send(text); };
  const one = (n) => briefJson([{ text: `заметка ${n}`, quote: `Сделай заметку ${n} в docs/item-${n}.md`, check: `docs/item-${n}.md` }]);
  const engine = () => makeEngine({ model, root, dataDir }).eng;
  return { engine, ask, one };
}

test('(safety-3) a new request does not overwrite the last one: its leftover is named, the numbers differ, «перенеси 1» carries only the old card', async () => {
  const root = tmp('swarmsafe-3-');
  put(root, 'docs/keep.md', 'keep\n');
  const dataDir = tmp('swarmsafe-3-data-');
  const { engine, ask, one } = twoRequests({ root, dataDir });
  const eng = engine();
  try {
    const r1 = await ask(eng, 'Сделай заметку 1 в docs/item-1.md.', one(1));
    assert.equal(numberOf(r1.reply, 'провалено или спорно'), 1, r1.reply);
    const r2 = await ask(eng, 'Сделай заметку 2 в docs/item-2.md.', one(2));
    assert.equal(numberOf(r2.reply, 'не проверено'), 2, r2.reply);
    assert.match(r2.reply, /Из прошлого запроса «[^»]*» в копии осталось: 1\) [^\n]*\[провалено или спорно\]: docs\/item-1\.md; перенести: «перенеси 1»; копия: /, r2.reply);
    const c = await eng.send('перенеси 1');
    assert.equal(c.swarm.path, 'carry', c.reply);
    assert.equal(has(root, 'docs/item-1.md'), true, 'the old card is carried by its number');
    assert.equal(has(root, 'docs/item-2.md'), false, 'the new request\'s file is not touched');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-3b) after a restart: «перенеси 1» carries the old request, «перенеси» the last one; the state files are separate', async () => {
  const root = tmp('swarmsafe-3b-');
  const dataDir = tmp('swarmsafe-3b-data-');
  const { engine, ask, one } = twoRequests({ root, dataDir });
  try {
    const first = engine();
    await ask(first, 'Сделай заметку 1 в docs/item-1.md.', one(1));
    await ask(first, 'Сделай заметку 2 в docs/item-2.md.', one(2));
    const files = fs.readdirSync(path.join(dataDir, 'swarm-pending'));
    assert.equal(files.length, 2, 'one state file per request: ' + files.join(' '));
    const second = engine();
    await second.swarmStartup();
    const last = await second.send('перенеси');
    assert.equal(last.swarm.path, 'carry', last.reply);
    assert.equal(has(root, 'docs/item-2.md'), true, 'the last request is carried by a bare word');
    assert.equal(has(root, 'docs/item-1.md'), false, 'the old card is not carried by a bare word');
    const old = await second.send('перенеси 1');
    assert.equal(old.swarm.path, 'carry', old.reply);
    assert.equal(has(root, 'docs/item-1.md'), true, 'the old card is carried by its number after a restart');
    const none = await second.send('перенеси 7');
    assert.match(none.reply, /нет карточки с номером 7; ничего не перенёс/, none.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

// the copy cannot be opened (the data folder inside the project): the swarm asks before it edits the project
function noCopyEngine() {
  const root = tmp('swarmsafe-4-');
  const dataDir = path.join(root, 'data-inside');
  fs.mkdirSync(dataDir);
  const model = fakeModel({ brief: thirteen(), steps: (items) => writesOf(items) });
  const { eng } = makeEngine({ model, root, dataDir });
  return { root, dataDir, model, eng };
}

test('(safety-4) no copy: the answer asks «Править прямо в проекте? (да / нет)» and changes nothing; «нет» stops; the question is taken once', async () => {
  const { root, dataDir, model, eng } = noCopyEngine();
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.swarm.path, 'ask-inplace', r.reply);
    assert.match(r.reply, /Рой не запускал: не смог открыть копию проекта \(/, r.reply);
    assert.match(r.reply, /Править прямо в проекте\? \(да \/ нет\)/, r.reply);
    assert.equal(fs.existsSync(path.join(root, 'docs')), false, 'the project is not touched');
    const no = await eng.send('нет');
    assert.match(no.reply, /Не делаю, проект не тронут/, no.reply);
    const again = await eng.send('да');
    assert.equal(again.swarm.path, 'ask-inplace', 'the question is gone: a yes after a no is a new request of its own');
    assert.equal(fs.existsSync(path.join(root, 'docs')), false, 'the no-answer left the project as it was');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-4b) no copy: «да» runs the original request the ordinary way and says why', async () => {
  const { root, dataDir, eng } = noCopyEngine();
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.swarm.path, 'ask-inplace', r.reply);
    const yes = await eng.send('да');
    assert.equal(yes.swarmPath && yes.swarmPath.path, 'legacy', JSON.stringify(yes));
    assert.match(yes.swarmPath.reason, /^copy: /, JSON.stringify(yes.swarmPath));
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-5) «откати» with a conflict: the group stays, the earlier request is not touched, the repeat does the same', async () => {
  const root = tmp('swarmsafe-5-');
  const dataDir = tmp('swarmsafe-5-data-');
  const { engine, ask, one } = twoRequests({ root, dataDir });
  const eng = engine();
  try {
    await ask(eng, 'Сделай заметку 1 в docs/item-1.md.', one(1));
    const c1 = await eng.send('перенеси 1');
    assert.equal(c1.swarm.path, 'carry', c1.reply);
    assert.equal(has(root, 'docs/item-1.md'), true, 'the first request is carried');
    await ask(eng, 'Сделай заметку 2 в docs/item-2.md.', one(2));
    const c2 = await eng.send('перенеси');
    assert.equal(c2.swarm.path, 'carry', c2.reply);
    assert.equal(has(root, 'docs/item-2.md'), true, 'the second request is carried');
    put(root, 'docs/item-2.md', 'owner edit\n');
    for (let k = 0; k < 2; k += 1) {
      const u = await eng.send('откати');
      assert.match(u.reply, /^Откатываю запрос «/, u.reply);
      assert.match(u.reply, /не вернул, файл меняли после роя: docs\/item-2\.md/, u.reply);
      assert.match(u.reply, /Отмену этого запроса оставил незаконченной, прошлые запросы не трогаю/, u.reply);
      assert.equal(get(root, 'docs/item-2.md'), 'owner edit\n', 'the owner edit is kept');
      assert.equal(has(root, 'docs/item-1.md'), true, `the first request is not touched by «откати» (try ${k + 1})`);
    }
  } finally {
    cleanup(root, dataDir);
  }
});

// ---- found by reading the diff, and task 2 ----

const swarmworkMod = () => require('../src/main/swarmwork');
const one = (n, text = `Сделай заметку ${n} в docs/item-${n}.md`) => briefJson([{ text: `заметка ${n}`, quote: text, check: `docs/item-${n}.md` }]);
const reqText = (n) => `Сделай заметку ${n} в docs/item-${n}.md.`;

// one request per call: item 2 and 4 have a silent checker (unverified); item 1 is accepted, or failed when written empty
function manyRequests({ root, dataDir, silent = new Set([2]) }) {
  let empty = false;
  const steps = (items) => items.map((n) => ({ name: 'ws_write', args: { path: `docs/item-${n}.md`, content: empty ? '' : `note for docs/item-${n}.md\n` } }));
  const base = fakeModel({ silent, steps });
  let brief = null;
  const model = { chat: (req) => (String(req.messages[0].content) === BRIEF_SYSTEM && brief ? Promise.resolve({ content: brief }) : base.chat(req)) };
  const ask = (eng, n, { failed = false } = {}) => { brief = one(n); empty = failed; return eng.send(reqText(n)); };
  const engine = () => makeEngine({ model, root, dataDir }).eng;
  return { engine, ask };
}

test('(safety-6) the numbers are not used again after a request was carried whole', async () => {
  const root = tmp('swarmsafe-6-');
  const dataDir = tmp('swarmsafe-6-data-');
  const { engine, ask } = manyRequests({ root, dataDir });
  const eng = engine();
  try {
    assert.equal(numberOf((await ask(eng, 2)).reply, 'не проверено'), 1);
    await eng.send('перенеси');
    const r = await ask(eng, 1, { failed: true });
    assert.equal(numberOf(r.reply, 'провалено или спорно'), 2, r.reply);
    const c = await eng.send('перенеси 1');
    assert.equal(has(root, 'docs/item-1.md'), false, 'an old number does not carry a new card: ' + c.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-6b) a bare «перенеси» is of the last request: nothing there, the older leftovers are only listed', async () => {
  const root = tmp('swarmsafe-6b-');
  const dataDir = tmp('swarmsafe-6b-data-');
  const { engine, ask } = manyRequests({ root, dataDir });
  const eng = engine();
  try {
    await ask(eng, 2); // unverified, not carried
    await ask(eng, 1); // accepted, carried whole
    assert.equal(has(root, 'docs/item-1.md'), true);
    const c = await eng.send('перенеси');
    assert.equal(has(root, 'docs/item-2.md'), false, 'the old card is not carried by a bare word: ' + c.reply);
    assert.match(c.reply, /В последнем запросе переносить нечего/, c.reply);
    assert.match(c.reply, /перенеси 1/, c.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-6c) a carry of an old card does not make its request the last one', async () => {
  const root = tmp('swarmsafe-6c-');
  const dataDir = tmp('swarmsafe-6c-data-');
  const { engine, ask } = manyRequests({ root, dataDir, silent: new Set([2, 4]) });
  const eng = engine();
  try {
    await ask(eng, 2);
    await ask(eng, 4);
    await eng.send('перенеси 1');
    assert.equal(has(root, 'docs/item-2.md'), true);
    await eng.send('перенеси');
    assert.equal(has(root, 'docs/item-4.md'), true, 'the bare word takes the last request');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-6d) the state of one copy is never written over or removed by the work of another', async () => {
  const root = tmp('swarmsafe-6d-');
  const dataDir = tmp('swarmsafe-6d-data-');
  const sw = swarmworkMod();
  const realRoot = fs.realpathSync(root);
  try {
    const a = (await sw.openWork({ dataDir, realRoot })).work;
    a.setRequest([{ n: 1, id: 'a', title: 'a', items: [], cls: 'unverified', files: ['a.md'] }], 'pa', 'partial');
    put(a.dir, 'a.md', 'a\n');
    a.persist();
    a.setRequest([], 'pa', null);
    const b = (await sw.openWork({ dataDir, realRoot })).work; // A has nothing listed: its state goes aside
    b.setRequest([], 'pb', 'waiting');
    b.persist();
    a.persist(); // A has nothing: it drops only its own state
    assert.equal(sw.restoreWork({ dataDir, realRoot, parent: 'pb' }) !== null, true, 'the state of B is kept');
    a.setRequest([], 'pa', 'waiting');
    a.persist();
    assert.equal(sw.restoreWork({ dataDir, realRoot, parent: 'pb' }) !== null, true, 'B is not written over');
    assert.equal(sw.restoreWork({ dataDir, realRoot, parent: 'pa' }) !== null, true, 'A has its own file');
  } finally {
    cleanup(root, dataDir);
  }
});

for (const [name, between] of [
  ['a message with a file', (eng) => eng.send('посмотри', { attachments: [{ name: 'a.txt', kind: 'text', text: 'x' }] })],
  ['an automatic step', (eng) => eng.send('дальше', { auto: true })],
  ['«откати» with nothing to undo', (eng) => eng.send('перенеси 9')],
]) {
  test(`(safety-7) no copy: ${name} takes the question away, a later «да» does not run the old request`, async () => {
    const { root, dataDir, eng } = noCopyEngine();
    try {
      const r = await eng.send(msgOf(quotesOf()));
      assert.equal(r.swarm.path, 'ask-inplace', r.reply);
      await between(eng);
      const yes = await eng.send('да');
      assert.equal(yes.swarmPath, undefined, JSON.stringify(yes));
    } finally {
      cleanup(root, dataDir);
    }
  });
}

test('(safety-8) a locked file at «да»: the deletion stays waiting, the reply says busy, the next «да» deletes', async () => {
  const root = tmp('swarmsafe-8-');
  put(root, 'docs/old.md', 'old\n');
  put(root, 'rm.js', "require('fs').unlinkSync('docs/old.md');\n");
  const dataDir = tmp('swarmsafe-8-data-');
  const model = fakeModel({ brief: one(1), silent: new Set(), steps: (items) => [{ name: 'ws_run', args: { command: 'node rm.js' } }, ...writesOf(items)] });
  const { eng } = makeEngine({ model, root, dataDir });
  const orig = fs.unlinkSync;
  let locked = true;
  const real = path.join(fs.realpathSync(root), 'docs', 'old.md');
  fs.unlinkSync = (p, ...rest) => {
    if (locked && String(p) === real) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${p}'`), { code: 'EPERM' });
    return orig(p, ...rest);
  };
  try {
    const r = await eng.send(reqText(1));
    assert.match(r.reply, /^Частично[^\n]*ждут «да» на удаление: docs\/old\.md/, r.reply);
    assert.equal(r.swarm.status, 'partial');
    const busy = await eng.send('да');
    assert.match(busy.reply, /занят другой программой/, busy.reply);
    assert.equal(has(root, 'docs/old.md'), true);
    locked = false;
    await eng.send('да');
    assert.equal(has(root, 'docs/old.md'), false, 'the deletion was still waiting');
  } finally {
    fs.unlinkSync = orig;
    cleanup(root, dataDir);
  }
});

test('(safety-9) a changed file left in the copy: not «Сделано», the first line names it', async () => {
  const root = tmp('swarmsafe-9-');
  put(root, 'make.js', "require('fs').writeFileSync('extra.log', 'x\\n');\n");
  const dataDir = tmp('swarmsafe-9-data-');
  const model = fakeModel({ brief: one(1), silent: new Set(), steps: (items) => [{ name: 'ws_run', args: { command: 'node make.js' } }, ...writesOf(items)] });
  const { eng } = makeEngine({ model, root, dataDir });
  try {
    const r = await eng.send(reqText(1));
    assert.equal(r.swarm.status, 'partial', r.reply);
    assert.match(r.reply, /^Частично[^\n]*остались в копии: extra\.log/, r.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-10) a case-only rename of a card goes together, without a yes', async () => {
  const root = tmp('swarmsafe-10-');
  put(root, 'docs/Readme.md', 'text\n');
  const dataDir = tmp('swarmsafe-10-data-');
  const sw = swarmworkMod();
  try {
    const work = (await sw.openWork({ dataDir, realRoot: fs.realpathSync(root) })).work;
    fs.renameSync(path.join(work.dir, 'docs/Readme.md'), path.join(work.dir, 'docs/README.md'));
    const card = { id: 'c', status: 'accepted', goal: 'rename', items: [], result: { files_changed: ['docs/README.md'] } };
    const out = await work.transferCard(card, [card]);
    assert.deepEqual(out.pending, []);
    assert.deepEqual(fs.readdirSync(path.join(root, 'docs')), ['README.md']);
    assert.equal(work.hasPending(), false);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-11) a damaged carry journal: startup names the journal folder', async () => {
  const root = tmp('swarmsafe-11-');
  const dataDir = tmp('swarmsafe-11-data-');
  const folder = path.join(dataDir, 'backup', 'k', '1');
  put(dataDir, 'backup/k/1/journal.json', '');
  try {
    const lines = await swarmworkMod().startup(dataDir, 'Russian');
    assert.ok(lines.includes(`журнал переноса повреждён, проверьте файлы проекта; папка журнала: ${folder}`), JSON.stringify(lines));
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-12) an apply that was rolled back leaves no empty undo group', async () => {
  const root = tmp('swarmsafe-12-');
  const dataDir = tmp('swarmsafe-12-data-');
  const sw = swarmworkMod();
  const realRoot = fs.realpathSync(root);
  const lock = lockProject(realRoot);
  try {
    const work = (await sw.openWork({ dataDir, realRoot })).work;
    put(work.dir, 'a.md', 'a\n');
    const card = { id: 'c', status: 'accepted', goal: 'a', items: [], result: { files_changed: ['a.md'] } };
    await work.transferCard(card, [card]);
    assert.equal(sw.hasLast(dataDir, realRoot), false);
  } finally {
    lock.restore();
    cleanup(root, dataDir);
  }
});

test('(safety-13) «откати» with a damaged journal: it says so and keeps the group', async () => {
  const root = tmp('swarmsafe-13-');
  const dataDir = tmp('swarmsafe-13-data-');
  const sw = swarmworkMod();
  const realRoot = fs.realpathSync(root);
  try {
    const work = (await sw.openWork({ dataDir, realRoot })).work;
    work.setLabel('сделай а');
    put(work.dir, 'a.md', 'a\n');
    const card = { id: 'c', status: 'accepted', goal: 'a', items: [], result: { files_changed: ['a.md'] } };
    await work.transferCard(card, [card]);
    const backup = path.join(dataDir, 'backup');
    const key = path.join(backup, fs.readdirSync(backup)[0]);
    fs.writeFileSync(path.join(key, fs.readdirSync(key)[0], 'journal.json'), '{broken');
    const lines = await sw.undoRequest({ dataDir, realRoot, lang: 'Russian' });
    assert.equal(lines[0], 'Откатываю запрос «сделай а»');
    assert.match(lines.join('\n'), /Журнал переноса повреждён/);
    assert.equal(sw.hasLast(dataDir, realRoot), true);
    assert.equal(has(root, 'a.md'), true);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-13b) «откати» after startup renamed a damaged journal away: still «damaged», the group stays', async () => {
  const root = tmp('swarmsafe-13b-');
  const dataDir = tmp('swarmsafe-13b-data-');
  const sw = swarmworkMod();
  const realRoot = fs.realpathSync(root);
  try {
    const work = (await sw.openWork({ dataDir, realRoot })).work;
    work.setLabel('сделай а');
    put(work.dir, 'a.md', 'a\n');
    const card = { id: 'c', status: 'accepted', goal: 'a', items: [], result: { files_changed: ['a.md'] } };
    await work.transferCard(card, [card]);
    const backup = path.join(dataDir, 'backup');
    const key = path.join(backup, fs.readdirSync(backup)[0]);
    const folder = path.join(key, fs.readdirSync(key)[0]);
    fs.writeFileSync(path.join(folder, 'journal.json'), '{broken');
    await sw.startup(dataDir, 'Russian');
    assert.equal(has(folder, 'journal.broken'), true);
    const lines = await sw.undoRequest({ dataDir, realRoot, lang: 'Russian' });
    assert.match(lines.join('\n'), /Журнал переноса повреждён/);
    assert.doesNotMatch(lines.join('\n'), /откатывать нечего/i);
    assert.equal(sw.hasLast(dataDir, realRoot), true);
    assert.equal(has(root, 'a.md'), true);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-14) killed in the middle of the first carry: startup puts the file back and names the copy', async () => {
  const root = tmp('swarmsafe-14-');
  put(root, 'a.md', 'old a\n');
  put(root, 'b.md', 'old b\n');
  const dataDir = tmp('swarmsafe-14-data-');
  const realRoot = fs.realpathSync(root);
  const mod = path.resolve(__dirname, '../src/main/swarmwork.js');
  const code = `
    const fs = require('fs'); const path = require('path');
    const sw = require(${JSON.stringify(mod)});
    (async () => {
      const work = (await sw.openWork({ dataDir: ${JSON.stringify(dataDir)}, realRoot: ${JSON.stringify(realRoot)} })).work;
      work.setLabel('поменяй а и б');
      for (const f of ['a.md', 'b.md']) fs.writeFileSync(path.join(work.dir, f), 'new\\n');
      const orig = fs.renameSync;
      fs.renameSync = (a, b) => { if (String(b) === path.join(${JSON.stringify(realRoot)}, 'b.md')) process.exit(0); return orig(a, b); };
      const card = { id: 'c', status: 'accepted', goal: 'ab', items: [], result: { files_changed: ['a.md', 'b.md'] } };
      await work.transferCard(card, [card]);
      process.exit(2);
    })().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
  `;
  try {
    const r = require('node:child_process').spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const lines = await swarmworkMod().startup(dataDir, 'Russian');
    assert.equal(get(root, 'a.md'), 'old a\n', lines.join(' | '));
    assert.ok(lines.some((x) => x.startsWith('Прошлый запрос «поменяй а и б» прервался.') && /копии: /.test(x)), lines.join(' | '));
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-15) the cards of a git project remember the owner\'s HEAD, not the snapshot commit of the copy', async () => {
  const root = tmp('swarmsafe-15-');
  const git = (...a) => require('node:child_process').execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  put(root, 'docs/keep.md', 'keep\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  put(root, 'docs/keep.md', 'keep, not committed\n');
  const dataDir = tmp('swarmsafe-15-data-');
  const { eng } = makeEngine({ model: fakeModel({ brief: one(1), silent: new Set([1]) }), root, dataDir });
  try {
    const r = await eng.send(reqText(1));
    const heads = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== 'w') walk(full); } else if (e.name.endsWith('.json')) {
          let j = null;
          try { j = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { j = null; }
          if (j && j.roll && j.roll.head !== undefined) heads.push(j.roll.head);
        }
      }
    };
    walk(dataDir);
    assert.ok(heads.length, r.reply);
    assert.deepEqual([...new Set(heads)], [git('rev-parse', 'HEAD')]);
  } finally {
    cleanup(root, dataDir);
  }
});

// a journal left by a dead process in state applying: every file is 'new' now, its backup is 'old'
function plantCutOff(root, dataDir, rels) {
  const crypto = require('node:crypto');
  const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const realRoot = fs.realpathSync(root);
  const base = path.join(dataDir, 'backup', crypto.createHash('sha1').update(realRoot).digest('hex').slice(0, 16));
  const pid = require('node:child_process').spawnSync(process.execPath, ['-e', '0']).pid;
  const ops = rels.map((rel, i) => ({ rel, before: sha('old\n'), after: sha('new\n'), file: i }));
  rels.forEach((rel, i) => { put(base, `ap-1/f/${i}`, 'old\n'); put(root, rel, 'new\n'); });
  put(base, 'ap-1/journal.json', JSON.stringify({ root: realRoot, applyId: 'ap-1', pid, createdAt: Date.now(), state: 'applying', ops, dirs: [] }));
  return { base, realRoot };
}

test('(safety-16) startup with the project held by a live lock: says it could not restore, not that it did', async () => {
  const root = tmp('swarmsafe-16-');
  const dataDir = tmp('swarmsafe-16-data-');
  const { base, realRoot } = plantCutOff(root, dataDir, ['a.txt']);
  put(base, 'lock', JSON.stringify({ pid: process.pid, token: 'x', stamp: require('../src/main/swarmcopy').selfStamp(), at: Date.now() }));
  try {
    const lines = await swarmworkMod().startup(dataDir, 'Russian');
    assert.deepEqual(lines, [`Не смог восстановить незавершённый перенос: проект ${realRoot} (занят). Проверьте файлы; повторю при следующем запуске`]);
    assert.equal(get(root, 'a.txt'), 'new\n');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-16b) a partial restore is not called a full one', async () => {
  const root = tmp('swarmsafe-16b-');
  const dataDir = tmp('swarmsafe-16b-data-');
  const { realRoot } = plantCutOff(root, dataDir, ['a.txt', 'b.txt']);
  put(root, 'b.txt', 'owner\n');
  try {
    const lines = await swarmworkMod().startup(dataDir, 'Russian');
    assert.deepEqual(lines, [`Незавершённый перенос восстановил не полностью: проект ${realRoot}; вернул: a.txt; не смог вернуть: b.txt`]);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-16c) nothing restored because the owner changed the file: not called restored', async () => {
  const root = tmp('swarmsafe-16c-');
  const dataDir = tmp('swarmsafe-16c-data-');
  const { realRoot } = plantCutOff(root, dataDir, ['a.txt']);
  put(root, 'a.txt', 'owner\n');
  try {
    const lines = await swarmworkMod().startup(dataDir, 'Russian');
    assert.deepEqual(lines, [`Не смог восстановить незавершённый перенос: проект ${realRoot}; не смог вернуть: a.txt`]);
  } finally {
    cleanup(root, dataDir);
  }
});

// ---- a deletion made by a script of the card, not by a command of its name ----

// the card writes its item and runs `node <script>`; `during` acts in the owner's project while the card works
function scriptRun(script, { during = () => {} } = {}) {
  const root = tmp('swarmsafe-17-');
  put(root, 'docs/old.md', 'old\n');
  put(root, 'docs/mine.md', 'mine\n');
  put(root, 'rm.js', script);
  const dataDir = tmp('swarmsafe-17-data-');
  const model = fakeModel({
    brief: one(1),
    silent: new Set(),
    steps: (items) => {
      during(root);
      return [{ name: 'ws_run', args: { command: 'node rm.js' } }, ...writesOf(items)];
    },
  });
  const { eng } = makeEngine({ model, root, dataDir });
  return { root, dataDir, eng };
}

const UNLINK = "require('fs').unlinkSync('docs/old.md');\n";

test('(safety-17) a script of the card deletes a file: not «Сделано», a yes is asked, «да» deletes it', async () => {
  const { root, dataDir, eng } = scriptRun(UNLINK);
  try {
    const r = await eng.send(reqText(1));
    assert.match(r.reply, /^Частично[^\n]*ждут «да» на удаление: docs\/old\.md/, r.reply);
    assert.equal(r.swarm.status, 'partial');
    assert.equal(has(root, 'docs/old.md'), true, 'not deleted without a yes');
    assert.equal(has(root, 'docs/item-1.md'), true, 'the edit of the card is carried');
    await eng.send('да');
    assert.equal(has(root, 'docs/old.md'), false, 'deleted after the yes');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-17b) a file the owner removes during the work is not a deletion of the swarm', async () => {
  const { root, dataDir, eng } = scriptRun(UNLINK, { during: (r) => fs.rmSync(path.join(r, 'docs/mine.md'), { force: true }) });
  try {
    const r = await eng.send(reqText(1));
    assert.match(r.reply, /ждут «да» на удаление: docs\/old\.md/, r.reply);
    assert.doesNotMatch(r.reply, /mine\.md/, r.reply);
    const yes = await eng.send('да');
    assert.doesNotMatch(yes.reply, /mine\.md/, yes.reply);
    assert.equal(has(root, 'docs/old.md'), false);
    assert.equal(has(root, 'docs/mine.md'), false);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(safety-17c) a script renames a file: the question names the new file that is only in the copy', async () => {
  const { root, dataDir, eng } = scriptRun("require('fs').renameSync('docs/old.md', 'docs/new.md');\n");
  try {
    const r = await eng.send(reqText(1));
    assert.match(r.reply, /^Частично[^\n]*ждут «да» на удаление: docs\/old\.md; остались в копии: docs\/new\.md/, r.reply);
    assert.match(r.reply, /осталось только в копии: docs\/new\.md/, r.reply);
    await eng.send('да');
    assert.equal(has(root, 'docs/old.md'), false);
    assert.equal(has(root, 'docs/new.md'), false, 'the new name stays in the copy');
  } finally {
    cleanup(root, dataDir);
  }
});
