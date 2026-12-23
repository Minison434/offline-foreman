'use strict';
// The main scenarios of the swarm in copy mode: no swarmInPlace, a real engine, real workspace in temp
// folders, a fake model. Also: a carry that fails is told in the reply and keeps the copy; the copy texts; the secrets line.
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
const { textsFor, TEXTS } = require('../src/main/swarm');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const copiesIn = (dataDir) => (fs.existsSync(path.join(dataDir, 'w')) ? fs.readdirSync(path.join(dataDir, 'w')) : []);

// A brief answer in the shape brief.js reads; unclear lists the questions of the brief (an irreversible item asks for a yes).
function briefJson(items, unclear = []) {
  return JSON.stringify({
    kind: 'fix', goal: 'Заметки', size: 'normal',
    items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: { type: 'judge', value: it.check }, after: 0 })),
    do_not_touch: [], notes: [], assumptions: [], unclear,
  });
}
const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');

// 13 items: three cards (items 1-5, 6-9, 10-13), each item checked by docs/item-N.md
const ITEMS = 13;
const quotesOf = () => Array.from({ length: ITEMS }, (_, i) => `Сделай заметку ${i + 1} в docs/item-${i + 1}.md`);
const thirteen = () => briefJson(quotesOf().map((q, i) => ({ text: `заметка ${i + 1}`, quote: q, check: `docs/item-${i + 1}.md` })));

// The fake model. onStart(items) runs once when a card's project agent starts. hang(req) -> true makes the first call of a card wait for the owner's stop.
function fakeModel({ briefs = [], steps = () => [], onStart = () => {}, hang = () => false }) {
  const queue = [...briefs];
  const log = { agent: 0, brief: 0 };
  const started = new Set();
  const hangUntilAbort = (req) => new Promise((_, rej) => {
    if (req.signal && req.signal.aborted) rej(new Error('aborted'));
    else if (req.signal) req.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) {
      log.brief += 1;
      return { content: queue.length > 1 ? queue.shift() : queue[0] };
    }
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
      if (tools === 0 && hang(req)) return hangUntilAbort(req);
      const plan = steps(items);
      if (tools < plan.length) return { content: '', toolCalls: [{ function: { name: plan[tools].name, arguments: plan[tools].args } }] };
      return { content: 'report: done' };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  return { chat, log };
}

// The plain writes of a card: each item file gets its text (an empty text makes a failing item).
const writesOf = (items, textOf = (n) => `note for docs/item-${n}.md\n`) => items.map((n) => ({ name: 'ws_write', args: { path: `docs/item-${n}.md`, content: textOf(n) } }));

// An engine on a temp project and a temp data folder. The project agent runs in a copy (no swarmInPlace).
function makeEngine({ model, root, dataDir = tmp('swarmcopy-main-data-'), settings = {} }) {
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, allowShell: true, ...settings,
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
  return { eng, S, dataDir };
}

test('(main-1) a request of several cards: the files reach the owner, the status is done, the copy is closed', async () => {
  const root = tmp('swarmcopy-main1-');
  put(root, 'docs/keep.md', 'keep\n');
  const model = fakeModel({ briefs: [thirteen()], steps: (items) => writesOf(items) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.swarm.status, 'done', r.reply);
    for (let n = 1; n <= ITEMS; n += 1) assert.equal(get(root, `docs/item-${n}.md`), `note for docs/item-${n}.md\n`, `item ${n} is carried`);
    assert.equal(get(root, 'docs/keep.md'), 'keep\n', 'an owner file is not touched');
    assert.match(r.reply, /Перенёс в проект/, r.reply);
    assert.equal(copiesIn(dataDir).length, 0, 'the copy is closed after a clean carry');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(main-2) a failed card: its files are not at the owner, the request is partial, the others are carried', async () => {
  const root = tmp('swarmcopy-main2-');
  const model = fakeModel({ briefs: [thirteen()], steps: (items) => (items.includes(10) ? writesOf(items, () => '') : writesOf(items)) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.swarm.status, 'partial', r.reply);
    for (let n = 1; n <= 9; n += 1) assert.ok(fs.existsSync(path.join(root, `docs/item-${n}.md`)), `item ${n} is carried`);
    for (const n of [10, 11, 12, 13]) assert.equal(fs.existsSync(path.join(root, `docs/item-${n}.md`)), false, `the failed card: item ${n} is not at the owner`);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(main-3) a question: the owner says «да», the card runs and is carried', async () => {
  const root = tmp('swarmcopy-main3-');
  const quotes = ['Поправь скин в профиле', 'Удали старый конфиг'];
  const brief = briefJson([
    { text: 'скин', quote: quotes[0], check: 'docs/item-1.md' },
    { text: 'конфиг', quote: quotes[1], check: 'docs/item-2.md' },
  ], [{ item: 2, why: 'удалять ли конфиг', reason: 'irreversible', options: ['да', 'нет'], default: 'да' }]);
  const model = fakeModel({ briefs: [brief], steps: (items) => writesOf(items) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r1 = await eng.send(msgOf(quotes));
    assert.equal(r1.swarm.status, 'waiting', r1.reply);
    assert.equal(fs.existsSync(path.join(root, 'docs/item-2.md')), false, 'the question is not answered yet');
    const r2 = await eng.send('да');
    assert.equal(r2.swarm.status, 'done', r2.reply);
    assert.equal(get(root, 'docs/item-2.md'), 'note for docs/item-2.md\n', 'the card runs after the yes and is carried');
    assert.equal(get(root, 'docs/item-1.md'), 'note for docs/item-1.md\n', 'the other card is carried');
    assert.equal(copiesIn(dataDir).length, 0, 'the copy is closed');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(main-4) a stop by the owner: the reply names the changed files in the copy; «продолжай» goes on and carries everything', async () => {
  const root = tmp('swarmcopy-main4-');
  const state = { hang: true };
  const model = fakeModel({ briefs: [thirteen()], steps: (items) => writesOf(items), hang: () => state.hang });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const r1 = await eng.send(msgOf(quotesOf()), { signal: ac.signal });
    assert.equal(r1.swarm.status, 'stopped', r1.reply);
    assert.match(r1.reply, /Изменено в копии до остановки/, r1.reply);
    assert.equal(fs.existsSync(path.join(root, 'docs/item-1.md')), false, 'nothing reached the owner before the stop');
    state.hang = false;
    const r2 = await eng.send('продолжай');
    assert.equal(r2.swarm.parent, r1.swarm.parent, 'the same request goes on');
    assert.equal(r2.swarm.status, 'done', r2.reply);
    for (let n = 1; n <= ITEMS; n += 1) assert.ok(fs.existsSync(path.join(root, `docs/item-${n}.md`)), `item ${n} is carried after the go-on`);
    assert.equal(copiesIn(dataDir).length, 0, 'the copy is closed');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(main-5) an ordinary message goes the usual way: no copy is left in the data folder', async () => {
  const root = tmp('swarmcopy-main5-');
  put(root, 'docs/a.md', 'a\n');
  const model = fakeModel({ briefs: [thirteen()], steps: (items) => writesOf(items) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send('что нового в проекте?');
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.swarm, undefined, 'not a swarm request');
    assert.equal(get(root, 'docs/a.md'), 'a\n');
    assert.deepEqual(copiesIn(dataDir), [], 'nothing is left in the data folder');
  } finally {
    cleanup(root, dataDir);
  }
});

// A carry that the file system refuses: the card stays in the copy, the first line of the reply says so, the copy is kept.
for (const code of ['EACCES', 'EBUSY']) {
  test(`(main-6 ${code}) a carry that fails on a project file is told first in the reply; the request is not done; the copy is kept`, async (t) => {
    const root = tmp('swarmcopy-main6-');
    const dataDir = tmp('swarmcopy-main6-data-');
    // every way a file is put into the project: rename over it, or a no-replace link / copy of a new one
    for (const method of ['renameSync', 'linkSync', 'copyFileSync']) {
      const real = fs[method];
      t.mock.method(fs, method, (from, to, ...rest) => {
        if (String(to).startsWith(root)) {
          const e = new Error(`${code}: refused: ${path.relative(root, String(to))}`);
          e.code = code;
          throw e;
        }
        return real(from, to, ...rest);
      });
    }
    const model = fakeModel({ briefs: [thirteen()], steps: (items) => writesOf(items) });
    const { eng } = makeEngine({ model, root, dataDir });
    try {
      const r = await eng.send(msgOf(quotesOf()));
      assert.equal(r.error, undefined, r.error);
      assert.equal(r.swarm.status, 'partial', r.reply);
      const [head, first] = r.reply.split('\n');
      assert.match(head, /^Частично[^\n]*остались в копии: /, r.reply);
      assert.match(first, /^файл docs\/item-1\.md занят другой программой/, r.reply);
      assert.match(first, /копия: /, r.reply);
      assert.equal(fs.existsSync(path.join(root, 'docs/item-1.md')), false, 'the owner has no file of the failed carry');
      assert.equal(copiesIn(dataDir).length, 1, 'the copy is kept');
    } finally {
      t.mock.restoreAll();
      cleanup(root, dataDir);
    }
  });
}

test('(main-7) the owner changes a file during the run: the carry conflicts, the request is not done, the first line says so', async () => {
  const root = tmp('swarmcopy-main7-');
  const dataDir = tmp('swarmcopy-main7-data-');
  put(root, 'docs/item-7.md', 'original\n');
  const model = fakeModel({
    briefs: [thirteen()],
    steps: (items) => writesOf(items),
    onStart: (items) => { if (items.includes(6)) put(root, 'docs/item-7.md', 'OWNER EDIT\n'); },
  });
  const { eng } = makeEngine({ model, root, dataDir });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.equal(get(root, 'docs/item-7.md'), 'OWNER EDIT\n', 'the owner edit is not overwritten');
    assert.equal(r.swarm.status, 'partial', r.reply);
    assert.match(r.reply.split('\n')[0], /^Частично[^\n]*остались в копии: docs\/item-7\.md/, r.reply);
    assert.match(r.reply.split('\n')[1], /^Сделано в копии, перенести не удалось: вы поменяли файл: docs\/item-7\.md/, r.reply);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(main-8) a file of the project that the copy does not take (.env) is named; its content is not in the reply', async () => {
  const root = tmp('swarmcopy-main8-');
  put(root, '.env', 'API_KEY=hunter2-secret\n');
  const model = fakeModel({ briefs: [thirteen()], steps: (items) => writesOf(items) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await eng.send(msgOf(quotesOf()));
    assert.equal(r.error, undefined, r.error);
    assert.match(r.reply, /чего не было в копии \(секреты\): .*\.env/, r.reply);
    assert.ok(!r.reply.includes('hunter2'), 'the secret is not in the reply');
    assert.equal(get(root, '.env'), 'API_KEY=hunter2-secret\n', 'the secret file is untouched');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(main-9) the copy texts: ru and en say «в копии» and the guard question has no «удалить/переписать»; without a copy the texts are as before', () => {
  const ru = textsFor('Russian', true);
  assert.match(ru.stoppedFiles, /^Изменено в копии до остановки \(в вашу папку не перенесено, если не сказано иное\)$/);
  assert.equal(ru.guardYes, 'нужно ваше «да», чтобы выполнить');
  assert.ok(!ru.guardYes.includes('удалить'), ru.guardYes);
  assert.match(ru.leftEdits, /в копии/);
  assert.match(ru.rolled, /в копии/);
  assert.equal(textsFor('Russian', false), TEXTS.Russian, 'without a copy: the same texts');
  assert.equal(textsFor('Russian', false).stoppedFiles, 'Изменено до остановки');

  const en = textsFor('English', true);
  assert.match(en.stoppedFiles, /in the copy/);
  assert.match(en.guardYes, /your explicit "yes" is needed/);
  assert.ok(!en.guardYes.includes('delete'), en.guardYes);
  assert.match(en.outside, /in the copy/);
  assert.equal(textsFor('English', false).stoppedFiles, TEXTS.English.stoppedFiles);
  assert.equal(textsFor('English', false).guardYes, TEXTS.English.guardYes);
});
