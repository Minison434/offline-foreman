'use strict';
// «перенеси» / «откати» for the cards not accepted: an unverified card and a failed card stay in the copy,
// the owner carries them by word or by number, undoes the carry, and the waiting state survives a restart.
// A real engine, real workspace in temp folders, a fake model (the same shapes as test/swarm-copy-main.test.js).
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
  // Windows has no program rm: an rm command is done here in node (the same result shape as runcmd.runArgv);
  // any other command goes to the real runArgv. The product's check that rm needs the owner's yes is not changed.
  const runArgv = (opts) => {
    if (opts.argv[0] !== 'rm') return require('../src/main/runcmd').runArgv(opts);
    try {
      for (const f of opts.argv.slice(1)) fs.rmSync(path.resolve(opts.cwd, f));
      return Promise.resolve({ ok: true, code: 0, output: '', timedOut: false, timeoutSec: opts.timeoutSec });
    } catch (e) {
      return Promise.resolve({ ok: false, code: 1, output: String(e.message || e), timedOut: false, timeoutSec: opts.timeoutSec });
    }
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true, runArgv }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
  return { eng, S, dataDir };
}

// the number of the card of the reply with the given label ("не проверено" or "провалено или спорно")
const numberOf = (reply, label) => {
  const m = new RegExp(`(\\d+)\\) [^\\n]*\\[${label}\\]`).exec(reply);
  return m ? Number(m[1]) : null;
};

test('(carry-1) an unverified card: listed with a hint, «перенеси» carries it, «откати» returns it, «перенеси» again carries it', async () => {
  const root = tmp('swarmcarry-1-');
  put(root, 'docs/keep.md', 'keep\n');
  const dataDir = tmp('swarmcarry-1-data-');
  const { eng } = makeEngine({ model: fakeModel({}), root, dataDir });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.match(r.reply, /\[не проверено\]: docs\/item-1\.md/, r.reply);
    assert.match(r.reply, /\[провалено или спорно\]: docs\/item-10\.md/, r.reply);
    assert.match(r.reply, /Чтобы перенести, напишите «перенеси»/, r.reply);
    assert.equal(has(root, 'docs/item-1.md'), false, 'the unverified card is not carried by the request');
    assert.equal(has(root, 'docs/item-6.md'), true, 'the accepted card is carried');
    const c = await eng.send('перенеси');
    assert.equal(c.swarm.path, 'carry', c.reply);
    for (let n = 1; n <= 5; n += 1) assert.equal(has(root, `docs/item-${n}.md`), true, `item ${n} is carried`);
    assert.equal(has(root, 'docs/item-10.md'), false, 'the failed card is not carried by a word');
    assert.match(c.reply, /Перенёс в проект/, c.reply);
    assert.match(c.reply, /Отменить: напишите «откати»/, c.reply);
    const u = await eng.send('откати');
    for (let n = 1; n <= 5; n += 1) assert.equal(has(root, `docs/item-${n}.md`), false, `item ${n} is undone`);
    assert.equal(get(root, 'docs/keep.md'), 'keep\n');
    const again = await eng.send('перенеси');
    assert.equal(again.swarm.path, 'carry', again.reply);
    for (let n = 1; n <= 5; n += 1) assert.equal(has(root, `docs/item-${n}.md`), true, `item ${n} is carried again after the undo: ${u.reply}`);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(carry-2) a failed card: «перенеси» skips it, «перенеси N» by its number carries it', async () => {
  const root = tmp('swarmcarry-2-');
  const dataDir = tmp('swarmcarry-2-data-');
  const { eng } = makeEngine({ model: fakeModel({}), root, dataDir });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    const failed = numberOf(r.reply, 'провалено или спорно');
    assert.ok(failed, r.reply);
    await eng.send('перенеси');
    for (const n of [10, 11, 12, 13]) assert.equal(has(root, `docs/item-${n}.md`), false, `item ${n} is not carried by a word`);
    const byNumber = await eng.send(`перенеси ${failed}`);
    assert.equal(byNumber.swarm.path, 'carry', byNumber.reply);
    for (const n of [10, 11, 12, 13]) assert.equal(has(root, `docs/item-${n}.md`), true, `item ${n} is carried by its number`);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(carry-3) the owner changed a file: the conflict is reported and the owner edit stays', async () => {
  const root = tmp('swarmcarry-3-');
  const dataDir = tmp('swarmcarry-3-data-');
  const { eng } = makeEngine({ model: fakeModel({}), root, dataDir });
  try {
    await eng.send(msgOf(quotesOf()));
    put(root, 'docs/item-1.md', 'owner text\n');
    const c = await eng.send('перенеси');
    assert.equal(get(root, 'docs/item-1.md'), 'owner text\n', 'the owner edit is not overwritten');
    assert.match(c.reply, /не перенёс, вы меняли файл: docs\/item-1\.md/, c.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(carry-4) after a restart a new engine on the same data folder carries «перенеси» and the yes on a deletion', async () => {
  // (a) the waiting state: the unverified card is carried by a new engine
  {
    const root = tmp('swarmcarry-4a-');
    const dataDir = tmp('swarmcarry-4a-data-');
    const first = makeEngine({ model: fakeModel({}), root, dataDir });
    try {
      await first.eng.send(msgOf(quotesOf()));
      const second = makeEngine({ model: fakeModel({}), root, dataDir });
      await second.eng.swarmStartup();
      const c = await second.eng.send('перенеси');
      assert.equal(c.swarm.path, 'carry', c.reply);
      assert.equal(has(root, 'docs/item-1.md'), true, 'carried after the restart');
    } finally {
      cleanup(root, dataDir);
    }
  }
  // (b) a deletion waiting for the owner's yes: the new engine carries it on «да»
  {
    const root = tmp('swarmcarry-4b-');
    put(root, 'docs/old.md', 'old\n');
    const dataDir = tmp('swarmcarry-4b-data-');
    const brief = briefJson([
      { text: 'замена', quote: 'Замени старый файл docs/old.md', check: 'docs/item-1.md' },
      { text: 'заметка', quote: 'Сделай заметку 1 в docs/item-1.md', check: 'docs/item-1.md' },
    ]);
    const model = fakeModel({ brief, silent: new Set(), steps: (items) => [{ name: 'ws_run', args: { command: 'rm docs/old.md' } }, ...writesOf(items)] });
    const first = makeEngine({ model, root, dataDir });
    try {
      const r = await first.eng.send(msgOf(['Замени старый файл docs/old.md', 'Сделай заметку 1 в docs/item-1.md']));
      assert.match(r.reply, /ждут вашего «да» на удаление: docs\/old\.md/, r.reply);
      assert.equal(get(root, 'docs/old.md'), 'old\n', 'the deletion waits');
      const second = makeEngine({ model, root, dataDir });
      await second.eng.swarmStartup();
      const yes = await second.eng.send('да');
      assert.equal(has(root, 'docs/old.md'), false, 'the new engine carries the yes');
      assert.match(yes.reply, /Удалил в проекте: docs\/old\.md/, yes.reply);
    } finally {
      cleanup(root, dataDir);
    }
  }
});

test('(carry-6) a request waiting for the owner\'s «да»: a new engine on the same data folder runs the card in the same copy, the carry passes', async () => {
  const root = tmp('swarmcarry-6-');
  put(root, 'docs/old.md', 'old\n');
  const dataDir = tmp('swarmcarry-6-data-');
  const brief = briefJson([
    { text: 'замена', quote: 'Замени старый файл docs/old.md', check: 'docs/item-1.md' },
    { text: 'заметка', quote: 'Сделай заметку 1 в docs/item-1.md', check: 'docs/item-1.md' },
  ]);
  const model = fakeModel({ brief, silent: new Set(), steps: (items) => [{ name: 'ws_run', args: { command: 'rm docs/old.md' } }, ...writesOf(items)] });
  const first = makeEngine({ model, root, dataDir });
  try {
    const r = await first.eng.send(msgOf(['Замени старый файл docs/old.md', 'Сделай заметку 1 в docs/item-1.md']));
    assert.match(r.reply, /ждут вашего «да» на удаление: docs\/old\.md/, r.reply);
    assert.equal(get(root, 'docs/old.md'), 'old\n', 'the deletion waits for the yes');
    // the saved state of the waiting request names its copy
    const state = JSON.parse(fs.readFileSync(stateFileOf(dataDir, root), 'utf8'));
    const copyDir = state.copy && state.copy.dir;
    assert.ok(copyDir && fs.existsSync(copyDir), 'the waiting request has its copy: ' + JSON.stringify(state.copy));
    const copiesBefore = fs.readdirSync(path.join(dataDir, 'w'));
    const second = makeEngine({ model, root, dataDir });
    await second.eng.swarmStartup();
    const yes = await second.eng.send('да');
    assert.equal(has(root, 'docs/old.md'), false, 'the new engine carries the yes');
    const newCopies = fs.readdirSync(path.join(dataDir, 'w')).filter((n) => !copiesBefore.includes(n));
    assert.deepEqual(newCopies, [], 'no new copy: the yes works in the copy of the waiting request');
    assert.match(yes.reply, /Удалил в проекте: docs\/old\.md/, yes.reply);
    assert.equal(has(copyDir, 'docs/old.md'), false, 'the deletion ran in the same copy');
    assert.equal(has(root, 'docs/item-1.md'), true, 'the card\'s file is carried to the project');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(carry-5) «перенеси функцию в другой файл» goes the ordinary way; «перенеси» with no state goes the ordinary way', async () => {
  const root = tmp('swarmcarry-5-');
  const dataDir = tmp('swarmcarry-5-data-');
  const { eng } = makeEngine({ model: fakeModel({}), root, dataDir });
  try {
    const none = await eng.send('перенеси');
    assert.notEqual(none.swarm && none.swarm.path, 'carry', 'no state: the ordinary way');
    await eng.send(msgOf(quotesOf()));
    const tail = await eng.send('перенеси функцию в другой файл');
    assert.notEqual(tail.swarm && tail.swarm.path, 'carry', 'a tail that is not a number is not the carry');
    assert.equal(has(root, 'docs/item-1.md'), false, 'nothing is carried by it');
    assert.ok(stateFileOf(dataDir, root), 'the state is kept');
  } finally {
    cleanup(root, dataDir);
  }
});
