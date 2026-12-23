'use strict';
// Swarm loop with fake deps: chat, run, snapshot and files are in memory; the card store is real, in a temp folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSwarm, consentOf, ownWordsWithout } = require('../src/main/swarm');
const { createCardStore } = require('../src/main/cardstore');
const cardLib = require('../src/main/card');
const { textHash } = require('../src/main/swarmdeps');

// A brief answer in the shape brief.js reads.
function briefJson(items, extra = {}) {
  return JSON.stringify({
    kind: 'fix',
    goal: 'Поправить',
    size: 'normal',
    items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: it.check, after: it.after || 0 })),
    do_not_touch: [],
    notes: [],
    assumptions: [],
    unclear: [],
    ...extra,
  });
}

// The owner message made of the item quotes, each one a sentence.
const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');

function harness(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-test-'));
  const files = new Map(Object.entries(opts.files || {}));
  const h = {
    dir,
    files,
    store: createCardStore(dir),
    events: [],
    calls: [],
    runs: [],
    writes: [],
    diskChecks: [],
    scoutCalls: 0,
    clock: 1000000,
    replies: { brief: [], checker: ['{"items":[],"broken":[]}'], ...(opts.replies || {}) },
    onRun: () => ({ report: 'done', edits: [], steps: 1 }),
    onTest: () => ({ ok: true, output: 'ok' }),
    onTestFile: () => ({ ok: true, output: 'ok' }),
    onTestOrig: () => ({ ran: true, ok: false, output: 'not ok 1 - new test' }),
  };
  const next = (role) => {
    const q = h.replies[role] || [];
    if (!q.length) throw new Error(`no reply for ${role}`);
    const r = q.length > 1 ? q.shift() : q[0];
    return typeof r === 'function' ? r() : r;
  };
  h.deps = {
    chat: async ({ role, messages }) => {
      h.calls.push({ role, messages });
      const r = next(role);
      if (r instanceof Error) throw r;
      return r;
    },
    run: async (args) => {
      h.runs.push(args);
      return h.onRun(h.runs.length, args, h);
    },
    snapshot: () => {
      const copy = new Map(files);
      return {
        read: (p) => (copy.has(p) ? copy.get(p) : null),
        listChanged: () => {
          const out = [];
          for (const p of new Set([...copy.keys(), ...files.keys()])) {
            if (!copy.has(p)) out.push({ path: p, status: 'added' });
            else if (!files.has(p)) out.push({ path: p, status: 'deleted' });
            else if (copy.get(p) !== files.get(p)) out.push({ path: p, status: 'modified' });
          }
          return out;
        },
        release: () => {},
        manifest: () => Object.fromEntries(files),
      };
    },
    read: (p) => (files.has(p) ? files.get(p) : null),
    write: (p, t) => {
      files.set(p, t);
      h.writes.push(p);
    },
    remove: (p) => {
      files.delete(p);
    },
    runTest: (value) => h.onTest(value || '', h),
    runTestFile: async (f) => h.onTestFile(f, h),
    runTestOnOrig: async (f) => h.onTestOrig(f, h),
    projectInfo: async () => ({
      hasProject: true, agentOn: false, testCommand: '', hasTests: true, projectTokens: 100, contextTokens: 16384,
      ...(opts.info || {}),
    }),
    projectRules: () => [],
    emit: (e) => h.events.push(e),
    now: () => h.clock,
    settings: opts.settings || {},
    store: h.store,
  };
  if (opts.scout) {
    h.deps.scout = async () => {
      h.scoutCalls += 1;
      return opts.scout;
    };
  }
  return h;
}

// A checker reply: a proven PASS for each [n, file, quote]; the quote is a line of the file (8+ characters).
const passOf = (rows) => JSON.stringify({
  items: rows.map(([n, file, quote]) => ({ n, status: 'pass', file, line: 0, quote, output: '', missing: false, note: '' })),
  broken: [],
});
// The project tests: green before the card (the first call), red after it: a card that fails breaks them and is rolled back.
const greenThenRed = (red) => {
  let calls = 0;
  return () => {
    calls += 1;
    return calls === 1 ? { ok: true, output: 'ok' } : red;
  };
};
const RED = { ok: false, output: 'not ok 1 - broken' };
const LONG = 'export const value = 1;';
// A harness with a test command, for cases where the project tests are green before the card and red after it.
const testedHarness = (files, extra = {}) => {
  const h = harness({ files, info: { testCommand: 'npm test' }, ...extra });
  h.onTest = greenThenRed(RED);
  return h;
};

function go(h, extra = {}) {
  return runSwarm({ text: '', history: [], openCards: [], deps: h.deps, ...extra });
}

const phases = (h) => h.events.filter((e) => e.type === 'swarm').map((e) => e.phase);
const roles = (h) => h.calls.map((c) => c.role);

function cleanup(h) {
  fs.rmSync(h.dir, { recursive: true, force: true });
}

// ---------- paths ----------

test('small path: one card, the checker proves the item, no scout', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/skin.js': 'old' }, scout: { summary: '' }, info: { agentOn: true } });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'judge', value: 'src/skin.js' } }])];
    h.replies.checker = [passOf([[1, 'src/skin.js', LONG]])];
    h.onRun = () => {
      h.files.set('src/skin.js', LONG);
      return { report: 'done', edits: ['src/skin.js'], steps: 2 };
    };
    const r = await go(h, { text });
    assert.equal(r.path, 'swarm');
    assert.equal(r.status, 'done');
    assert.deepEqual(roles(h), ['brief', 'checker']);
    assert.equal(h.scoutCalls, 0);
    assert.equal(r.cards[0].route, 'small-fix');
    assert.deepEqual(phases(h), ['brief', 'card-start', 'card-accepted', 'final']);
    assert.equal(r.lines[0], 'Сделано 1 из 1.');
  } finally {
    cleanup(h);
  }
});

test('normal path: accepted at the first round, checker passes the judge item', async () => {
  const text = msgOf(['Поправь скин в профиле', 'Поправь кнопку входа', 'Добавь таймер']);
  const h = harness({ files: {}, scout: null });
  try {
    h.replies.brief = [briefJson([
      { text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } },
      { text: 'кнопка', quote: 'Поправь кнопку входа', check: { type: 'judge', value: 'src/btn.js' } },
      { text: 'таймер', quote: 'Добавь таймер', check: { type: 'judge', value: 'есть таймер' } },
    ])];
    h.replies.checker = [passOf([[1, 'src/timer.js', 'function timer() {'], [2, 'src/timer.js', 'function timer() {'], [3, 'src/timer.js', 'function timer() {']])];
    h.onRun = () => {
      h.files.set('src/btn.js', 'btn');
      h.files.set('src/timer.js', 'function timer() {\n  return 1;\n}\n');
      return { report: 'все сделал', edits: ['src/btn.js', 'src/timer.js'], steps: 3 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'done');
    assert.deepEqual(roles(h), ['brief', 'checker']);
    assert.ok(phases(h).includes('card-accepted'));
    assert.equal(r.lines[0], 'Сделано 3 из 3.');
  } finally {
    cleanup(h);
  }
});

test('returns with the failing check output, and the card is on disk at each step', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ info: { testCommand: 'npm test' } });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])];
    h.replies.checker = [passOf([[1, 'src/skin.js', 'export const skin = "v2";']])];
    h.onTest = () => (h.files.get('src/skin.js') === 'export const skin = "v2";'
      ? { ok: true, output: 'ok' }
      : { ok: false, output: 'not ok 1 - skin renders\n  expected red' });
    h.onRun = (i, args) => {
      h.diskChecks.push(h.store.load(args.card.id));
      h.files.set('src/skin.js', i === 1 ? 'export const skin = "v1";' : 'export const skin = "v2";');
      return { report: i === 1 ? 'REPORT-ROUND-1' : 'REPORT-ROUND-2', edits: ['src/skin.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'done');
    assert.equal(h.runs.length, 2);
    assert.ok(h.runs[1].text.includes('expected red'));
    assert.ok(!h.runs[1].text.includes('REPORT-ROUND-1'));
    assert.ok(phases(h).includes('card-returned'));
    assert.equal(h.diskChecks[0].status, 'running');
    assert.equal(h.diskChecks[0].round, 1);
    assert.equal(h.diskChecks[1].round, 2);
    assert.equal(h.store.load(r.cards[0].id).status, 'accepted');
  } finally {
    cleanup(h);
  }
});

test('three failures: failed, rollback of the own files, new file removed', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = testedHarness({ 'src/skin.js': 'orig' });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])];
    h.onTest = greenThenRed({ ok: false, output: 'not ok 1 - skin renders\n  expected red' });
    h.onRun = (i) => {
      h.files.set('src/skin.js', `try${i}`);
      h.files.set('src/new.js', `x${i}`);
      return { report: 'try', edits: ['src/skin.js', 'src/new.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'nothing');
    assert.equal(h.runs.length, 3);
    assert.ok(h.runs[2].text.includes('previous approach did not work, change it'));
    assert.equal(h.files.get('src/skin.js'), 'orig');
    assert.equal(h.files.has('src/new.js'), false);
    assert.equal(r.cards[0].status, 'failed');
    assert.equal(h.store.load(r.cards[0].id).status, 'failed');
    assert.equal(phases(h).filter((p) => p === 'card-returned').length, 2);
    assert.ok(phases(h).includes('card-failed'));
    assert.ok(phases(h).includes('rollback'));
    assert.ok(r.lines.some((l) => l.startsWith('Откатил: ')));
  } finally {
    cleanup(h);
  }
});

test('executor says done, checks are red: status is not done, its words only in quotes', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: {} });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])];
    h.onTest = () => ({ ok: false, output: 'not ok 1 - skin renders' });
    h.onRun = () => ({ report: 'всё готово, ура', edits: [], steps: 1 });
    const r = await go(h, { text });
    assert.notEqual(r.status, 'done');
    assert.ok(r.quotes.some((q) => q.includes('всё готово, ура')));
    assert.ok(!r.lines.some((l) => l.includes('всё готово')));
  } finally {
    cleanup(h);
  }
});

test('rollback does not touch a file the owner changed; the own file goes back', async () => {
  const text = msgOf(['Прогони тесты', 'Поправь файл номер 2']);
  const h = harness({ files: { 'src/a.js': 'a0', 'src/b.js': 'b0' }, settings: { swarmChecker: false }, info: { testCommand: 'npm test' } });
  try {
    h.replies.brief = [briefJson([
      { text: 'тесты', quote: 'Прогони тесты', check: { type: 'test', value: 't1' } },
      { text: 'файл', quote: 'Поправь файл номер 2', check: { type: 'judge', value: 'src/never.js' } },
    ])];
    // The owner edits a.js while the checks run, after the executor left it. No item passes, so there is no best state.
    let calls = 0;
    h.onTest = () => {
      calls += 1;
      if (calls === 1) return { ok: true, output: 'ok' };
      h.files.set('src/a.js', 'OWNER');
      return { ok: false, output: 'not ok 1 - t1' };
    };
    h.onRun = (i) => {
      if (i === 1) h.files.set('src/a.js', 'exec1');
      h.files.set('src/b.js', `exec${i}`);
      return { report: 'r', edits: i === 1 ? ['src/a.js', 'src/b.js'] : ['src/b.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'nothing');
    assert.equal(h.files.get('src/a.js'), 'OWNER');
    assert.equal(h.files.get('src/b.js'), 'b0');
    assert.ok(r.lines.some((l) => l === 'Не откатывал (после записи исполнителя файл изменили): src/a.js'));
  } finally {
    cleanup(h);
  }
});

test('a failed card does not undo the changes of an accepted card', async () => {
  const quotes = ['Правка 1', 'Правка 2', 'Правка 3', 'Правка 4', 'Правка 5', 'Правка 6', 'Правка 7'];
  const text = msgOf(quotes);
  const h = harness({ files: { 'src/shared.js': 'base' } });
  h.replies.checker = [passOf([[1, 'src/shared.js', 'A-change'], [2, 'src/shared.js', 'A-change'], [3, 'src/shared.js', 'A-change'], [4, 'src/shared.js', 'A-change']])];
  try {
    h.replies.brief = [briefJson(quotes.map((q, i) => ({
      text: q,
      quote: q,
      check: i < 4 ? { type: 'judge', value: 'src/shared.js' } : { type: 'judge', value: 'src/never.js' },
    })))];
    h.onRun = (i, args) => {
      const first = args.card.items[0].n === 1;
      h.files.set('src/shared.js', first ? 'A-change' : 'B-change');
      return { report: 'r', edits: ['src/shared.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.cards.length, 2);
    assert.equal(r.cards[0].status, 'accepted');
    // judge items 5..7 have no proof of failure (no quote from the code): the card is unverified, not failed
    assert.equal(r.cards[1].status, 'blocked');
    assert.equal(r.cards[1].reason, 'unverified');
    // no rollback without a red test: the failed card keeps its own edit (the owner decides)
    assert.equal(h.files.get('src/shared.js'), 'B-change');
    assert.equal(r.status, 'partial');
  } finally {
    cleanup(h);
  }
});

test('best state: rollback goes back to the round with most passed checks', async () => {
  const text = msgOf(['Прогони тест a', 'Прогони тест b']);
  // round 1: the checker passes item a (a line new in a.js) and fails item b (a line of b.js); all tests are green
  const checker = JSON.stringify({
    items: [
      { n: 1, status: 'pass', file: 'src/a.js', quote: 'export const a = "r1";' },
      { n: 2, status: 'fail', file: 'src/b.js', quote: 'export const b = "r1";', note: 'b не готов' },
    ],
    broken: [],
  });
  const h = harness({ files: {}, settings: { swarmChecker: true }, info: { testCommand: 'npm test' }, replies: { checker: [checker] } });
  try {
    h.replies.brief = [briefJson([
      { text: 'a', quote: 'Прогони тест a', check: { type: 'judge', value: 'a готов' } },
      { text: 'b', quote: 'Прогони тест b', check: { type: 'test', value: 'b-spec' } },
    ])];
    // b-spec is red from round 2 on: the card's best state is round 1 (item a done), the files go back to it
    h.onTest = (v) => ({ ok: !(v === 'b-spec' && h.runs.length >= 2), output: v === 'b-spec' && h.runs.length >= 2 ? 'not ok 1 - b' : 'ok' });
    h.onRun = (i) => {
      if (i === 1) {
        h.files.set('src/a.js', 'export const a = "r1";\n');
        h.files.set('src/b.js', 'export const b = "r1";\n');
        return { report: 'r1', edits: ['src/a.js', 'src/b.js'], steps: 1 };
      }
      h.files.set('src/a.js', 'export const a = "r2";\n');
      h.files.set('src/c.js', `r${i}-c`);
      return { report: `r${i}`, edits: ['src/a.js', 'src/c.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.cards[0].status, 'failed');
    assert.equal(h.files.get('src/a.js'), 'export const a = "r1";\n');
    assert.equal(h.files.get('src/b.js'), 'export const b = "r1";\n');
    assert.equal(h.files.has('src/c.js'), false);
  } finally {
    cleanup(h);
  }
});

test('owner question: the other items run, resume with the answer runs the question card', async () => {
  const text = msgOf(['Поправь скин в профиле', 'Удали старый конфиг']);
  const h = harness({ files: {}, info: { agentOn: true } });
  try {
    h.replies.checker = [passOf([[1, 'src/skin.js', LONG], [2, 'src/config.js', LONG]])];
    h.replies.brief = [briefJson([
      { text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'judge', value: 'src/skin.js' } },
      { text: 'конфиг', quote: 'Удали старый конфиг', check: { type: 'judge', value: 'src/config.js' } },
    ], {
      unclear: [{ item: 2, why: 'удалять ли конфиг', reason: 'missing', options: ['да', 'нет'], default: 'да' }],
    })];
    h.onRun = (i, args) => {
      for (const it of args.card.items) h.files.set(it.check.value, LONG);
      return { report: 'r', edits: args.card.items.map((it) => it.check.value), steps: 1 };
    };
    const r1 = await go(h, { text });
    assert.equal(r1.status, 'waiting');
    assert.equal(r1.questions.length, 1);
    assert.ok(r1.questions[0].includes('удалять ли конфиг'));
    assert.ok(phases(h).includes('question'));
    assert.equal(h.runs.length, 1);
    const r2 = await go(h, { text, resume: r1.parent, answers: 'да' });
    assert.equal(r2.status, 'done');
    assert.equal(h.runs.length, 2);
    assert.equal(h.calls.filter((c) => c.role === 'brief').length, 1);
    const cfg = r2.cards.find((c) => c.reason === undefined && c.items[0].n === 2);
    assert.ok(cfg.assumptions.includes('owner answered: да'));
  } finally {
    cleanup(h);
  }
});

test('16 items: three cards, an unverified item does not stop the independent card; a dependency on a proven item runs', async () => {
  const quotes = Array.from({ length: 16 }, (_, i) => `Поправь файл номер ${i + 1}`);
  const text = msgOf(quotes);
  const h = harness({ files: {} });
  h.replies.checker = [passOf(quotes.map((q, i) => [i + 1, `src/f${i + 1}.js`, LONG]))];
  try {
    h.replies.brief = [briefJson(quotes.map((q, i) => ({
      text: q,
      quote: q,
      check: { type: 'judge', value: i === 1 ? 'src/never.js' : `src/f${i + 1}.js` },
      after: i === 11 ? 3 : 0,
    })))];
    h.onRun = (i, args) => {
      const edits = [];
      for (const it of args.card.items) {
        if (it.check.value === 'src/never.js') continue;
        h.files.set(it.check.value, LONG);
        edits.push(it.check.value);
      }
      return { report: 'r', edits, steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.cards.length, 3);
    // item 2 has no proof (judge, file never written): unchecked, not failed; the card is accepted by its proven items
    assert.equal(r.cards[0].status, 'accepted');
    assert.equal(r.cards[0].verdict.items.find((v) => v.n === 2).status, 'unchecked');
    assert.equal(r.cards[1].status, 'accepted');
    // item 12 waits for item 3, which is proven done: its card runs
    assert.equal(r.cards[2].status, 'accepted');
    // Card 1 had one passed item in round 1: rollback goes back to that round (best state), not to the start.
    assert.equal(h.files.get('src/f1.js'), LONG);
    assert.equal(r.status, 'partial');
  } finally {
    cleanup(h);
  }
});

test('time of the request: the next card is not started', async () => {
  const quotes = ['Правка 1', 'Правка 2', 'Правка 3', 'Правка 4', 'Правка 5', 'Правка 6', 'Правка 7'];
  const h = harness({ files: {}, settings: { swarmMaxMinutes: 1 } });
  h.replies.checker = [() => {
    h.clock += 61000;
    return passOf([1, 2, 3, 4, 5, 6, 7].map((n) => [n, `src/t${n}.js`, LONG]));
  }];
  try {
    h.replies.brief = [briefJson(quotes.map((q, i) => ({ text: q, quote: q, check: { type: 'judge', value: `src/t${i + 1}.js` } })))];
    h.onRun = (i, args) => {
      for (const it of args.card.items) h.files.set(it.check.value, LONG);
      return { report: 'r', edits: args.card.items.map((it) => it.check.value), steps: 1 };
    };
    const r = await go(h, { text: msgOf(quotes) });
    assert.equal(r.cards[0].status, 'accepted');
    assert.equal(r.cards[1].status, 'new');
    assert.equal(r.cards[1].reason, 'time');
    assert.equal(h.runs.length, 1);
    assert.equal(r.status, 'partial');
    assert.ok(r.lines.some((l) => l === 'Не начинал (кончилось время): п. 5, 6, 7'));
  } finally {
    cleanup(h);
  }
});

test('time of the card: no returns after the limit; judge items without proof are unverified, not returned', async () => {
  const text = msgOf(['Поправь файл a', 'Поправь файл b']);
  const h = harness({ files: {}, settings: { swarmChecker: false, swarmCardMaxMinutes: 1 } });
  try {
    h.replies.brief = [briefJson([
      { text: 'a', quote: 'Поправь файл a', check: { type: 'judge', value: 'src/a.js' } },
      { text: 'b', quote: 'Поправь файл b', check: { type: 'judge', value: 'src/b.js' } },
    ])];
    h.onRun = () => {
      h.files.set('src/a.js', 'x');
      h.clock += 61000;
      return { report: 'r', edits: ['src/a.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(h.runs.length, 1);
    // no proof of failure for judge items: unverified (blocked), and the time limit means no return
    assert.equal(r.cards[0].status, 'blocked');
    assert.equal(r.cards[0].reason, 'unverified');
    assert.ok(!phases(h).includes('card-returned'));
    assert.ok(phases(h).includes('card-unverified'));
  } finally {
    cleanup(h);
  }
});

test('owner stop during run keeps the card running with its edits; resume finishes it', async () => {
  const text = msgOf(['Поправь файл x']);
  const h = harness({ files: {} });
  h.replies.checker = [passOf([[1, 'src/x.js', LONG]])];
  const ac = new AbortController();
  try {
    h.replies.brief = [briefJson([{ text: 'x', quote: 'Поправь файл x', check: { type: 'judge', value: 'src/x.js' } }])];
    h.onRun = (i) => {
      if (i === 1) {
        h.files.set('src/x.js', 'partial');
        ac.abort();
        throw Object.assign(new Error('aborted'), { edits: ['src/x.js'] });
      }
      h.files.set('src/x.js', LONG);
      return { report: 'r2', edits: ['src/x.js'], steps: 1 };
    };
    const r1 = await go(h, { text, signal: ac.signal });
    assert.equal(r1.path, 'swarm');
    assert.equal(r1.status, 'stopped');
    assert.equal(h.runs.length, 1);
    const saved = h.store.load(r1.cards[0].id);
    assert.equal(saved.status, 'running');
    assert.equal(saved.round, 1);
    assert.equal(h.files.get('src/x.js'), 'partial');
    assert.ok(saved.roll.files['src/x.js']);
    assert.equal(saved.roll.files['src/x.js'].orig, null);

    const r2 = await go(h, { text, resume: r1.parent, deps: h.deps });
    assert.equal(r2.status, 'done');
    assert.equal(h.calls.filter((c) => c.role === 'brief').length, 1);
    assert.equal(h.files.get('src/x.js'), LONG);
  } finally {
    cleanup(h);
  }
});

test('brief that does not parse twice: legacy with a fallback event, nothing on disk', async () => {
  const h = harness({ files: {} });
  try {
    h.replies.brief = ['нет', 'опять нет'];
    const r = await go(h, { text: msgOf(['Поправь скин в профиле']) });
    assert.equal(r.path, 'legacy');
    assert.ok(r.reason);
    assert.ok(phases(h).includes('fallback'));
    assert.equal(h.calls.length, 2);
    assert.deepEqual(fs.readdirSync(h.dir), []);
  } finally {
    cleanup(h);
  }
});

test('answer without project: legacy; project question: scout summary', async () => {
  const text = msgOf(['Что такое шард']);
  const h1 = harness({ info: { hasProject: false } });
  try {
    h1.replies.brief = [briefJson([{ text: 'шард', quote: 'Что такое шард', check: { type: 'owner', value: '' } }], { kind: 'answer' })];
    const r = await go(h1, { text });
    assert.equal(r.path, 'legacy');
    assert.equal(h1.runs.length, 0);
  } finally {
    cleanup(h1);
  }
  const h2 = harness({ scout: { summary: 'см. src/map.js:1' } });
  try {
    h2.replies.brief = [briefJson([{ text: 'карта', quote: 'Что такое шард', check: { type: 'owner', value: '' } }], { kind: 'answer' })];
    h2.files.set('src/map.js', 'first line');
    const r = await go(h2, { text });
    assert.equal(r.path, 'project-question');
    assert.equal(r.scout.summary, 'см. src/map.js:1');
    assert.equal(h2.scoutCalls, 1);
  } finally {
    cleanup(h2);
  }
});

test('judge item unclear: partial, the item is shown as not verified', async () => {
  const text = msgOf(['Поправь файл a', 'Поправь файл b', 'Добавь таймер']);
  const h = harness({ files: {} });
  try {
    h.replies.brief = [briefJson([
      { text: 'a', quote: 'Поправь файл a', check: { type: 'judge', value: 'src/a.js' } },
      { text: 'b', quote: 'Поправь файл b', check: { type: 'judge', value: 'src/b.js' } },
      { text: 'таймер', quote: 'Добавь таймер', check: { type: 'judge', value: 'есть таймер' } },
    ])];
    h.replies.checker = [JSON.stringify({ items: [{ n: 1, status: 'pass', file: 'src/a.js', line: 0, quote: LONG, output: '', missing: false, note: '' }, { n: 2, status: 'pass', file: 'src/b.js', line: 0, quote: LONG, output: '', missing: false, note: '' }, { n: 3, status: 'unclear', note: 'no data' }], broken: [] })];
    h.onRun = () => {
      h.files.set('src/a.js', LONG);
      h.files.set('src/b.js', LONG);
      return { report: 'r', edits: ['src/a.js', 'src/b.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'partial');
    assert.ok(r.lines.some((l) => l.startsWith('Сделано 2 из 3.')));
    assert.ok(r.lines.some((l) => l.includes('не проверено')));
  } finally {
    cleanup(h);
  }
});

// ---------- ----------

test('resume: a do_not_touch file the card changed before the stop is still seen; not accepted', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/skin.js': 'orig', 'docs/keep.md': 'orig' } });
  const ac = new AbortController();
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }], {
      do_not_touch: [{ text: 'docs/keep.md нельзя менять', quote: '' }],
    })];
    h.onRun = (i) => {
      if (i === 1) {
        h.files.set('docs/keep.md', 'mine');
        h.files.set('src/skin.js', 'partial');
        ac.abort();
        throw Object.assign(new Error('aborted'), { edits: ['docs/keep.md', 'src/skin.js'] });
      }
      return { report: 'r', edits: [], steps: 1 };
    };
    const r1 = await go(h, { text, signal: ac.signal });
    assert.equal(r1.status, 'stopped');
    const r2 = await go(h, { text, resume: r1.parent });
    assert.notEqual(r2.status, 'done');
    assert.notEqual(r2.cards[0].status, 'accepted');
    assert.equal(h.files.get('docs/keep.md'), 'orig');
  } finally {
    cleanup(h);
  }
});

test('checker unreadable in a round: the proven fail of the previous round still holds, card not done', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/skin.js': 'orig' } });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])];
    h.replies.checker = [
      '{"items":[{"n":1,"status":"fail","file":"src/skin.js","line":1,"quote":"skin = v1 broken","output":"","missing":false,"note":"нет скина"}],"broken":[]}',
      'не JSON и не пункты',
    ];
    h.onRun = (i) => {
      if (i === 1) h.files.set('src/skin.js', 'skin = v1 broken');
      return { report: 'r', edits: i === 1 ? ['src/skin.js'] : [], steps: 1 };
    };
    const r = await go(h, { text });
    assert.notEqual(r.status, 'done');
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.equal(h.store.load(r.cards[0].id).roll.checker[0].status, 'fail');
  } finally {
    cleanup(h);
  }
});

test('checker unreadable after resume: the proven fail from the disk still holds, card not done', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/skin.js': 'orig' } });
  const ac = new AbortController();
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])];
    h.replies.checker = [
      '{"items":[{"n":1,"status":"fail","file":"src/skin.js","line":1,"quote":"skin = v1 broken","output":"","missing":false,"note":"нет скина"}],"broken":[]}',
      'не JSON и не пункты',
    ];
    h.onRun = (i) => {
      if (i === 1) h.files.set('src/skin.js', 'skin = v1 broken');
      if (i === 2) {
        ac.abort();
        throw Object.assign(new Error('aborted'), { edits: [] });
      }
      return { report: 'r', edits: [], steps: 1 };
    };
    const r1 = await go(h, { text, signal: ac.signal });
    assert.equal(r1.status, 'stopped');
    const r2 = await go(h, { text, resume: r1.parent });
    assert.notEqual(r2.status, 'done');
    assert.notEqual(r2.cards[0].status, 'accepted');
  } finally {
    cleanup(h);
  }
});

test('rollback to the original cannot restore a file (write throws): no crash, file kept, honest evidence', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = testedHarness({ 'src/bad.js': 'orig', 'src/good.js': 'orig' });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])];
    h.onTest = greenThenRed({ ok: false, output: 'not ok 1 - skin' });
    h.onRun = (i) => {
      h.files.set('src/bad.js', `try${i}`);
      h.files.set('src/good.js', `try${i}`);
      return { report: 'try', edits: ['src/bad.js', 'src/good.js'], steps: 1 };
    };
    const w = h.deps.write;
    h.deps.write = (p, t) => {
      if (p === 'src/bad.js') throw new Error('disk full');
      w(p, t);
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'nothing');
    assert.equal(h.files.get('src/good.js'), 'orig');
    assert.equal(h.files.get('src/bad.js'), 'try3');
    assert.deepEqual(r.cards[0].roll.kept, ['src/bad.js']);
    assert.equal(r.cards[0].items[0].evidence, 'откатил часть');
  } finally {
    cleanup(h);
  }
});

test('rollback to the original with a file the owner changed: evidence says part of the edits stayed', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/a.js': 'a0' }, info: { testCommand: 'npm test' } });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])];
    let calls = 0;
    h.onTest = () => {
      calls += 1;
      if (calls === 1) return { ok: true, output: 'ok' };
      h.files.set('src/a.js', 'OWNER');
      return { ok: false, output: 'not ok 1 - skin' };
    };
    h.onRun = (i) => {
      h.files.set('src/a.js', `exec${i}`);
      return { report: 'r', edits: ['src/a.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'nothing');
    assert.equal(h.files.get('src/a.js'), 'OWNER');
    assert.equal(r.cards[0].items[0].evidence, 'откатил часть');
    assert.ok(!r.lines.some((l) => l.includes('правки откачены')));
  } finally {
    cleanup(h);
  }
});

test('rollback to the best round with a foreign file: done items become unchecked, not done', async () => {
  const text = msgOf(['Прогони тест один', 'Прогони тест два']);
  // round 1: the checker passes item 1 (a line of a.js it wrote) and fails item 2; the owner changes a.js in round 2
  const checker = JSON.stringify({
    items: [
      { n: 1, status: 'pass', file: 'src/a.js', quote: 'export const a = "exec1";' },
      { n: 2, status: 'fail', file: 'src/a.js', quote: 'export const a = "exec1";', note: 'второй не сделан' },
    ],
    broken: [],
  });
  const h = harness({ files: { 'src/a.js': 'a0' }, settings: { swarmChecker: true }, info: { testCommand: 'npm test' }, replies: { checker: [checker] } });
  try {
    h.replies.brief = [briefJson([
      { text: 'первый', quote: 'Прогони тест один', check: { type: 'judge', value: 'первый готов' } },
      { text: 'второй', quote: 'Прогони тест два', check: { type: 'test', value: 'bad2' } },
    ])];
    // the owner changes a.js in the second round only; bad2 is red from round 2 on
    h.onTest = (v) => {
      if (v === 'bad2' && h.runs.length >= 2) h.files.set('src/a.js', 'OWNER');
      return { ok: !(v === 'bad2' && h.runs.length >= 2), output: v === 'bad2' && h.runs.length >= 2 ? 'not ok 1 - bad2' : 'ok' };
    };
    h.onRun = (i) => {
      if (i === 1) {
        h.files.set('src/a.js', 'export const a = "exec1";');
        return { report: 'r', edits: ['src/a.js'], steps: 1 };
      }
      return { report: 'r', edits: [], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'nothing');
    const first = r.cards[0].verdict.items.find((x) => x.n === 1);
    assert.equal(first.status, 'unchecked');
    assert.equal(first.evidence, 'откатил часть');
    assert.equal(h.files.get('src/a.js'), 'OWNER');
  } finally {
    cleanup(h);
  }
});

test('readings question with no scout: the item is asked, not held without a question', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: {} });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }], {
      unclear: [{ item: 1, why: 'какой скин', reason: 'readings', options: ['A', 'B'], default: 'A' }],
    })];
    const r = await go(h, { text });
    assert.equal(r.status, 'waiting');
    assert.equal(r.questions.length, 1);
    assert.equal(h.runs.length, 0);
  } finally {
    cleanup(h);
  }
});

test('deferred questions (over three) are shown as question lines too', async () => {
  const text = msgOf(['Поправь а', 'Поправь б', 'Поправь в', 'Поправь г']);
  const h = harness({ files: {} });
  try {
    const unclear = [1, 2, 3, 4].map((n) => ({ item: n, why: `вопрос ${n}`, reason: 'missing', options: ['да', 'нет'], default: 'да' }));
    h.replies.brief = [briefJson(['а', 'б', 'в', 'г'].map((t, i) => ({ text: t, quote: `Поправь ${t}`, check: { type: 'test', value: '' } })), { unclear })];
    const r = await go(h, { text });
    assert.equal(r.status, 'waiting');
    assert.equal(r.questions.length, 4);
    assert.ok(r.questions.some((q) => q.includes('вопрос 4')));
    assert.equal(h.runs.length, 0);
  } finally {
    cleanup(h);
  }
});

test('irreversible question with item 0 holds every item', async () => {
  const text = msgOf(['Поправь скин в профиле', 'Удали старый конфиг']);
  const h = harness({ files: {} });
  try {
    h.replies.brief = [briefJson([
      { text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } },
      { text: 'конфиг', quote: 'Удали старый конфиг', check: { type: 'test', value: '' } },
    ], {
      unclear: [{ item: 0, why: 'удалять ли конфиг', reason: 'irreversible', options: ['да', 'нет'], default: 'да' }],
    })];
    const r = await go(h, { text });
    assert.equal(r.status, 'waiting');
    assert.equal(h.runs.length, 0);
    assert.equal(r.questions.length, 1);
  } finally {
    cleanup(h);
  }
});

test('resume with answers writes the answer into every card, accepted ones keep their status', async () => {
  const text = msgOf(['Поправь скин в профиле', 'Удали старый конфиг']);
  const h = harness({ files: {}, info: { agentOn: true } });
  try {
    h.replies.checker = [passOf([[1, 'src/skin.js', LONG]])];
    h.replies.brief = [briefJson([
      { text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'judge', value: 'src/skin.js' } },
      { text: 'конфиг', quote: 'Удали старый конфиг', check: { type: 'judge', value: 'src/config.js' } },
    ], {
      unclear: [{ item: 2, why: 'удалять ли конфиг', reason: 'missing', options: ['да', 'нет'], default: 'да' }],
    })];
    h.onRun = () => {
      h.files.set('src/skin.js', LONG);
      return { report: 'r', edits: ['src/skin.js'], steps: 1 };
    };
    const r1 = await go(h, { text });
    assert.equal(r1.status, 'waiting');
    const r2 = await go(h, { text, resume: r1.parent, answers: 'да' });
    const c1 = r2.cards.find((c) => c.items[0].n === 1);
    assert.equal(c1.status, 'accepted');
    assert.ok(c1.assumptions.includes('owner answered: да'));
  } finally {
    cleanup(h);
  }
});

// An irreversible question on item 2; the item 1 runs at once.
function irrHarness() {
  const text = msgOf(['Поправь скин в профиле', 'Удали старый конфиг']);
  const h = harness({ files: {}, info: { agentOn: true } });
  h.replies.checker = [passOf([[1, 'src/skin.js', LONG], [2, 'src/config.js', LONG]])];
  h.replies.brief = [briefJson([
    { text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'judge', value: 'src/skin.js' } },
    { text: 'конфиг', quote: 'Удали старый конфиг', check: { type: 'judge', value: 'src/config.js' } },
  ], {
    unclear: [{ item: 2, why: 'удалять ли конфиг', reason: 'irreversible', options: ['да', 'нет'], default: 'да' }],
  })];
  h.onRun = (i, args) => {
    for (const it of args.card.items) h.files.set(it.check.value, LONG);
    return { report: 'r', edits: args.card.items.map((it) => it.check.value), steps: 1 };
  };
  return { h, text };
}

test('consentOf: yes only for a clear consent, no for a refusal, unclear for the rest', () => {
  const cases = [
    ['да', 'yes'], ['Да!', 'yes'], ['ок', 'yes'], ['давай, делай', 'yes'], ['Yes, please', 'yes'],
    ['нет', 'no'], ['не надо', 'no'], ['ні', 'no'], ["don't", 'no'], ['отмена', 'no'],
    ['да, но потом', 'unclear'], ['да нет', 'unclear'], ['хз', 'unclear'], ['не знаю', 'unclear'], ['не уверен', 'unclear'],
    ['', 'unclear'], ['?', 'unclear'], ['ну посмотрим', 'unclear'], ['а зачем', 'unclear'], ['ладно посмотрим', 'unclear'],
  ];
  for (const [a, want] of cases) assert.equal(consentOf(a), want, JSON.stringify(a));
});

test('consentOf: a question is unclear; "так" alone with other words is unclear unless a consent verb is there', () => {
  const cases = [
    ['так', 'yes'], ['так, роби', 'yes'], ['так роби', 'yes'], ['так дозволяю', 'yes'], ['так, підтверджую', 'yes'],
    ['так згоден', 'yes'], ['так давай', 'unclear'], ['так, давай', 'unclear'], ['так, так', 'unclear'], ['так ок', 'yes'],
    ['да?', 'unclear'], ['да, делай?', 'unclear'], ['так?', 'unclear'],
    ['не уверена', 'unclear'], ['не уверена, посмотрим', 'unclear'],
  ];
  for (const [a, want] of cases) assert.equal(consentOf(a), want, JSON.stringify(a));
});

test('gate: cards without the gate name the held item in do_not_touch; the gate card does not', async () => {
  const { h, text } = irrHarness();
  try {
    const r1 = await go(h, { text });
    const line = 'Не делать без согласия владельца: конфиг';
    const plain = r1.cards.find((c) => !c.gate);
    const gate = r1.cards.find((c) => c.gate === 'irreversible');
    assert.ok(plain.do_not_touch.includes(line), JSON.stringify(plain.do_not_touch));
    assert.equal(gate.do_not_touch.some((d) => d.startsWith('Не делать без согласия')), false);
    assert.equal(plain.paths.includes('src/config.js'), false);
  } finally {
    cleanup(h);
  }
});

test('gate: the held-item line is in English for an English owner message', async () => {
  const text = 'Fix the skin in the profile. Delete the old config.';
  const h = harness({ files: {}, info: { agentOn: true } });
  h.replies.brief = [briefJson([
    { text: 'skin', quote: 'Fix the skin in the profile', check: { type: 'judge', value: 'src/skin.js' } },
    { text: 'config', quote: 'Delete the old config', check: { type: 'judge', value: 'src/config.js' } },
  ], {
    unclear: [{ item: 2, why: 'delete the config?', reason: 'irreversible', options: ['yes', 'no'], default: 'yes' }],
  })];
  h.onRun = (i, args) => {
    for (const it of args.card.items) h.files.set(it.check.value, 'x');
    return { report: 'r', edits: args.card.items.map((it) => it.check.value), steps: 1 };
  };
  try {
    const r1 = await go(h, { text });
    const plain = r1.cards.find((c) => !c.gate);
    assert.ok(plain.do_not_touch.some((d) => d.startsWith("Do not do without the owner's consent: ")), JSON.stringify(plain.do_not_touch));
  } finally {
    cleanup(h);
  }
});

test('outside change: a file the owner changed is not shown to the checker as a diff', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/skin.js': 'orig', 'docs/keep.md': 'orig' }, info: { agentOn: false } });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'judge', value: 'скин поправлен' } }], {
      do_not_touch: [{ text: 'docs/keep.md нельзя менять', quote: '' }],
    })];
    h.onRun = () => {
      h.files.set('src/skin.js', 'new');
      h.files.set('docs/keep.md', 'owner');
      return { report: 'done', edits: ['src/skin.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.ok(r.lines.some((l) => l.includes('Изменено не исполнителем') && l.includes('docs/keep.md')));
    const checker = h.calls.filter((c) => c.role === 'checker');
    assert.ok(checker.length >= 1, 'checker is called');
    for (const c of checker) {
      const user = c.messages.map((m) => m.content).join('\n');
      assert.ok(user.includes('Diff src/skin.js:'));
      assert.equal(user.includes('Diff docs/keep.md:'), false);
    }
  } finally {
    cleanup(h);
  }
});

test('irreversible: the item waits in its own card; no and unclear do not run it, null keeps it waiting', async () => {
  const { h, text } = irrHarness();
  try {
    const r1 = await go(h, { text });
    assert.equal(r1.status, 'waiting');
    assert.equal(h.runs.length, 1);
    const gate = r1.cards.find((c) => c.gate === 'irreversible');
    assert.equal(gate.reason, 'question');
    assert.equal(gate.items[0].n, 2);
    assert.ok(r1.lines.some((l) => l.includes('Без явного «да» не делаю: п. 2')));
    const r2 = await go(h, { text, resume: r1.parent, answers: null });
    assert.equal(r2.status, 'waiting');
    assert.equal(h.runs.length, 1);
  } finally {
    cleanup(h);
  }
});

for (const answers of ['нет', 'не надо']) {
  test(`irreversible: answer "${answers}" declines the item, it is not run`, async () => {
    const { h, text } = irrHarness();
    try {
      const r1 = await go(h, { text });
      const r2 = await go(h, { text, resume: r1.parent, answers });
      assert.equal(h.runs.length, 1);
      assert.equal(r2.status, 'partial');
      assert.ok(r2.lines.some((l) => l.includes('Отменено, нет согласия: п. 2')));
      assert.equal(h.files.has('src/config.js'), false);
    } finally {
      cleanup(h);
    }
  });
}

for (const answers of ['хз', '', 'ну посмотрим']) {
  test(`irreversible: answer "${answers}" is not a consent, the item keeps waiting`, async () => {
    const { h, text } = irrHarness();
    try {
      const r1 = await go(h, { text });
      const r2 = await go(h, { text, resume: r1.parent, answers });
      assert.equal(h.runs.length, 1);
      assert.equal(r2.status, 'waiting');
      assert.equal(r2.cards.find((c) => c.gate === 'irreversible').reason, 'question');
      assert.ok(r2.lines.some((l) => l.includes('Без явного «да» не делаю: п. 2')));
      assert.equal(r2.questions.length, 1);
    } finally {
      cleanup(h);
    }
  });
}

test('irreversible: answer "да" runs the item and keeps the owner words of the consent', async () => {
  const { h, text } = irrHarness();
  try {
    const r1 = await go(h, { text });
    const r2 = await go(h, { text, resume: r1.parent, answers: 'да' });
    assert.equal(r2.status, 'done');
    assert.equal(h.runs.length, 2);
    const gate = r2.cards.find((c) => c.gate === 'irreversible');
    assert.equal(gate.status, 'accepted');
    assert.equal(gate.consent, 'да');
  } finally {
    cleanup(h);
  }
});

test('owner edits a do_not_touch file during the run: not a violation, the card is accepted, the line says so', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/skin.js': 'orig', 'docs/keep.md': 'orig' }, info: { agentOn: true } });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'judge', value: 'src/skin.js' } }], {
      do_not_touch: [{ text: 'docs/keep.md нельзя менять', quote: '' }],
    })];
    h.replies.checker = [passOf([[1, 'src/skin.js', LONG]])];
    h.onRun = () => {
      h.files.set('src/skin.js', LONG);
      h.files.set('docs/keep.md', 'owner');
      return { report: 'done', edits: ['src/skin.js'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.status, 'done');
    assert.equal(r.cards[0].status, 'accepted');
    assert.ok(r.lines.some((l) => l.includes('Изменено не исполнителем') && l.includes('docs/keep.md')));
    assert.equal(h.files.get('docs/keep.md'), 'owner');
  } finally {
    cleanup(h);
  }
});

test('the executor changes a do_not_touch file itself: still a violation, not accepted, rolled back', async () => {
  const text = msgOf(['Поправь скин в профиле']);
  const h = harness({ files: { 'src/skin.js': 'orig', 'docs/keep.md': 'orig' }, info: { agentOn: true } });
  try {
    h.replies.brief = [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'judge', value: 'src/skin.js' } }], {
      do_not_touch: [{ text: 'docs/keep.md нельзя менять', quote: '' }],
    })];
    h.onRun = () => {
      h.files.set('src/skin.js', 'new');
      h.files.set('docs/keep.md', 'mine');
      return { report: 'done', edits: ['src/skin.js', 'docs/keep.md'], steps: 1 };
    };
    const r = await go(h, { text });
    assert.notEqual(r.status, 'done');
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.equal(r.lines.some((l) => l.includes('Изменено не исполнителем')), false);
    assert.equal(h.files.get('docs/keep.md'), 'orig');
  } finally {
    cleanup(h);
  }
});

// A run cut off by a dead process: the card is on disk as running with its manifest, the file was changed after it.
async function cutOff(h, text) {
  const ac = new AbortController();
  h.replies.brief = [briefJson([{ text: 'x', quote: 'Поправь файл x', check: { type: 'judge', value: 'src/x.js' } }])];
  h.onRun = () => {
    ac.abort();
    throw Object.assign(new Error('aborted'), { edits: [] });
  };
  const r1 = await go(h, { text, signal: ac.signal });
  assert.equal(r1.status, 'stopped');
  const saved = h.store.load(r1.cards[0].id);
  saved.roll.running = { manifest: { 'src/x.js': 'orig' } };
  h.store.save(saved);
  h.files.set('src/x.js', 'partial');
  h.writes.length = 0;
  h.onRun = () => {
    throw new Error('boom');
  };
  return r1;
}

test('a run cut off by a dead process: its file is not touched or rolled back, the line says so, not accepted', async () => {
  const text = msgOf(['Поправь файл x']);
  const h = harness({ files: { 'src/x.js': 'orig' } });
  try {
    const r1 = await cutOff(h, text);
    const r2 = await go(h, { text, resume: r1.parent });
    assert.deepEqual(h.writes, []);
    assert.equal(h.files.get('src/x.js'), 'partial');
    assert.notEqual(r2.cards[0].status, 'accepted');
    assert.ok(r2.lines.some((l) => l.includes('Прогон был прерван') && l.includes('src/x.js')));
    assert.equal(r2.lines.some((l) => l.includes('откачен')), false);
  } finally {
    cleanup(h);
  }
});

test('a run cut off and no manifest: the line says the changed files are unknown', async () => {
  const text = msgOf(['Поправь файл x']);
  const h = harness({ files: { 'src/x.js': 'orig' } });
  try {
    const r1 = await cutOff(h, text);
    const snapWithManifest = h.deps.snapshot;
    h.deps.snapshot = () => {
      const s = snapWithManifest();
      delete s.manifest;
      return s;
    };
    const r2 = await go(h, { text, resume: r1.parent });
    assert.deepEqual(h.writes, []);
    assert.equal(h.files.get('src/x.js'), 'partial');
    assert.notEqual(r2.cards[0].status, 'accepted');
    assert.ok(r2.lines.some((l) => l.includes('какие файлы изменились, неизвестно')));
  } finally {
    cleanup(h);
  }
});

// ---------- the owner's edits and the executor's writes ----------

const H = (t) => textHash(t);
const noRounds = { swarmChecker: false, swarmMaxRounds: 0 };
const fileItem = (quote) => briefJson([{ text: 'файл', quote, check: { type: 'judge', value: 'src/never.js' } }]);

test('writes: the owner changed the file after the executor wrote it; it stays, the line says so', async () => {
  const h = testedHarness({ 'src/a.js': 'a0' }, { settings: noRounds });
  try {
    h.replies.brief = [fileItem('Поправь файл')];
    h.onRun = () => {
      h.files.set('src/a.js', 'OWNER');
      return { report: 'r', edits: ['src/a.js'], writes: [{ path: 'src/a.js', before: H('a0'), after: H('exec') }], steps: 1 };
    };
    const r = await go(h, { text: msgOf(['Поправь файл']) });
    assert.equal(h.files.get('src/a.js'), 'OWNER');
    assert.ok(r.lines.includes('Не откатывал (после записи исполнителя файл изменили): src/a.js'), JSON.stringify(r.lines));
  } finally {
    cleanup(h);
  }
});

test('writes: the owner changed the file between two executor writes; the second write does not start where the first ended', async () => {
  const h = testedHarness({ 'src/a.js': 'a0' }, { settings: noRounds });
  try {
    h.replies.brief = [fileItem('Поправь файл')];
    h.onRun = () => {
      h.files.set('src/a.js', 'e2');
      return {
        report: 'r',
        edits: ['src/a.js'],
        writes: [
          { path: 'src/a.js', before: H('a0'), after: H('e1') },
          { path: 'src/a.js', before: H('OWNER'), after: H('e2') },
        ],
        steps: 1,
      };
    };
    const r = await go(h, { text: msgOf(['Поправь файл']) });
    assert.equal(h.files.get('src/a.js'), 'e2');
    assert.ok(r.lines.includes('Не откатывал (после записи исполнителя файл изменили): src/a.js'), JSON.stringify(r.lines));
  } finally {
    cleanup(h);
  }
});

test('writes: a file the executor created and the owner changed later is not deleted', async () => {
  const h = testedHarness({}, { settings: noRounds });
  try {
    h.replies.brief = [fileItem('Поправь файл')];
    h.onRun = () => {
      h.files.set('src/new.js', 'OWNER');
      return { report: 'r', edits: ['src/new.js'], writes: [{ path: 'src/new.js', before: null, after: H('exec') }], steps: 1 };
    };
    const r = await go(h, { text: msgOf(['Поправь файл']) });
    assert.equal(h.files.get('src/new.js'), 'OWNER');
    assert.ok(r.lines.includes('Не откатывал (после записи исполнителя файл изменили): src/new.js'), JSON.stringify(r.lines));
  } finally {
    cleanup(h);
  }
});

test('writes: no owner change, the failed card goes back: the edited file is restored, the new file removed', async () => {
  const h = testedHarness({ 'src/a.js': 'a0' }, { settings: noRounds });
  try {
    h.replies.brief = [fileItem('Поправь файл')];
    h.onRun = () => {
      h.files.set('src/a.js', 'exec');
      h.files.set('src/new.js', 'n');
      return {
        report: 'r',
        edits: ['src/a.js', 'src/new.js'],
        writes: [
          { path: 'src/a.js', before: H('a0'), after: H('exec') },
          { path: 'src/new.js', before: null, after: H('n') },
        ],
        steps: 1,
      };
    };
    const r = await go(h, { text: msgOf(['Поправь файл']) });
    assert.equal(h.files.get('src/a.js'), 'a0');
    assert.equal(h.files.has('src/new.js'), false);
    assert.ok(r.lines.includes('Откатил: src/a.js, src/new.js') || r.lines.some((l) => l.startsWith('Откатил')), JSON.stringify(r.lines));
    assert.equal(r.lines.some((l) => l.includes('Не откатывал')), false);
  } finally {
    cleanup(h);
  }
});

test('writes: a scratch file the executor created and deleted itself is not in the kept line', async () => {
  const h = testedHarness({ 'src/a.js': 'a0' }, { settings: noRounds });
  try {
    h.replies.brief = [fileItem('Поправь файл')];
    h.onRun = () => {
      h.files.set('src/s.js', 'x');
      h.files.delete('src/s.js');
      return {
        report: 'r',
        edits: ['src/s.js'],
        writes: [
          { path: 'src/s.js', before: null, after: H('x') },
          { path: 'src/s.js', before: H('x'), after: null },
        ],
        steps: 1,
      };
    };
    const r = await go(h, { text: msgOf(['Поправь файл']) });
    assert.equal(h.files.has('src/s.js'), false);
    assert.equal(r.lines.some((l) => l.includes('src/s.js')), false, JSON.stringify(r.lines));
  } finally {
    cleanup(h);
  }
});

test('held item: a card without the gate does not see the held quote; its owner words are reference only', async () => {
  const { h, text } = irrHarness();
  try {
    const r1 = await go(h, { text });
    const plain = r1.cards.find((c) => !c.gate);
    const gate = r1.cards.find((c) => c.gate === 'irreversible');
    assert.equal(plain.context_only, true);
    assert.equal(plain.owner_words.includes('Удали старый конфиг'), false, plain.owner_words);
    const out = cardLib.render(plain, 'executor');
    assert.equal(out.includes('Удали старый конфиг'), false);
    const held = out.split('\n').filter((l) => l.includes('конфиг'));
    assert.ok(held.length > 0 && held.every((l) => l.startsWith('- Не делать без согласия владельца:')), held.join(' | '));
    assert.ok(out.includes('owner_words (reference only, not your task; do only the items below):'));
    assert.equal(gate.owner_words, text);
    assert.equal(gate.context_only, true);
  } finally {
    cleanup(h);
  }
});

test('held item in one sentence with a run item: the run card keeps its own words, the held words are cut out', async () => {
  const h = harness({ files: {}, info: { agentOn: true } });
  try {
    h.replies.brief = [briefJson([
      { text: 'скин', quote: 'Поправь скин', check: { type: 'judge', value: 'src/skin.js' } },
      { text: 'конфиг', quote: 'удали старый конфиг', check: { type: 'judge', value: 'src/config.js' } },
    ], { unclear: [{ item: 2, why: 'удалять ли конфиг', reason: 'irreversible', options: ['да', 'нет'], default: 'да' }] })];
    h.onRun = (i, args) => {
      for (const it of args.card.items) h.files.set(it.check.value, 'x');
      return { report: 'r', edits: args.card.items.map((it) => it.check.value), steps: 1 };
    };
    const r1 = await go(h, { text: 'Поправь скин и удали старый конфиг.' });
    const plain = r1.cards.find((c) => !c.gate);
    assert.ok(plain.owner_words.includes('Поправь скин'), plain.owner_words);
    assert.equal(/конфиг/i.test(plain.owner_words), false, plain.owner_words);
    assert.equal(cardLib.validateCard(plain).ok, true);
  } finally {
    cleanup(h);
  }
});

// ---------- time limit on every model call (swarmMaxMinutes, swarmCardMaxMinutes) ----------

// A call that waits until its signal is aborted, then fails; sigs keeps the signals it got.
const hangs = (sigs) => ({ signal }) => {
  sigs.push(signal);
  return new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
};

test('time limit on the brief: the request is not run; one time line, status nothing, no legacy, no cards', async () => {
  const h = harness({ files: {}, settings: { swarmMaxMinutes: 0.0005 } });
  try {
    const sigs = [];
    const base = h.deps.chat;
    h.deps.chat = (req) => (req.role === 'brief' ? hangs(sigs)(req) : base(req));
    const r = await go(h, { text: 'Поправь скин.' });
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0].aborted, true);
    assert.equal(r.path, 'swarm');
    assert.equal(r.status, 'nothing');
    assert.deepEqual(r.lines, ['кончилось время']);
    assert.deepEqual(r.cards, []);
    assert.equal(h.runs.length, 0);
    assert.ok(!phases(h).includes('fallback'));
    const fin = h.events.find((e) => e.phase === 'final');
    assert.equal(fin.origNotRun, 0);
    assert.equal(fin.origNotRunDeps, 0);
  } finally {
    cleanup(h);
  }
});

test('time limit on the scout: an empty scout, the cards still run', async () => {
  const h = harness({ files: {}, settings: { swarmMaxMinutes: 0.0005, swarmScout: true } });
  try {
    const sigs = [];
    h.deps.scout = hangs(sigs);
    h.replies.brief = [briefJson([{ text: 'Правка', quote: 'Правка один', check: { type: 'judge', value: 'src/x.js' } }], { size: 'big' })];
    h.onRun = () => {
      h.files.set('src/x.js', 'x');
      return { report: 'r', edits: ['src/x.js'], steps: 1 };
    };
    const r = await go(h, { text: 'Правка один.' });
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0].aborted, true);
    assert.equal(r.path, 'swarm');
    assert.equal(h.runs.length, 1);
  } finally {
    cleanup(h);
  }
});

test('time limit on the checker: a checker that hangs is cut off; no Stop, the checker is unreadable for this round', async () => {
  const h = harness({ files: {}, settings: { swarmCardMaxMinutes: 0.0005, swarmMaxMinutes: 5 } });
  try {
    h.replies.brief = [briefJson([{ text: 'Правка', quote: 'Правка один', check: { type: 'judge', value: 'src/x.js' } }])];
    h.onRun = () => {
      h.files.set('src/x.js', 'x');
      return { report: 'r', edits: ['src/x.js'], steps: 1 };
    };
    const sigs = [];
    const base = h.deps.chat;
    h.deps.chat = (req) => (req.role === 'checker' ? hangs(sigs)(req) : base(req));
    const r = await go(h, { text: 'Правка один.' });
    assert.ok(sigs.length >= 1);
    assert.equal(sigs[0].aborted, true);
    assert.ok(phases(h).includes('checker-unreadable'));
    assert.equal(r.path, 'swarm');
    assert.equal(r.cards[0].status, 'blocked'); // a file check needs the checker's proof: unreadable, not done
  } finally {
    cleanup(h);
  }
});

// ---------- final event: test runs on the original copy that did not run ----------

const testRunsHarness = (reason) => {
  const h = harness({ files: {}, settings: { swarmChecker: false } });
  h.replies.brief = [briefJson([{ text: 'Правка', quote: 'Правка один', check: { type: 'judge', value: 'src/x.js' } }])];
  h.onRun = () => {
    h.files.set('src/x.js', 'x');
    h.files.set('tests/x.test.js', "require('node:test');\n");
    return { report: 'r', edits: ['src/x.js', 'tests/x.test.js'], steps: 1 };
  };
  h.deps.runTestFile = async () => ({ ok: true, output: 'ok' });
  h.deps.runTestOnOrig = async () => (reason === null ? { ok: true, output: 'ok' } : { ran: false, output: '', reason });
  return h;
};

test('final event counts the test runs on the original that did not run, and those for skipped folders', async () => {
  const h = testRunsHarness('deps');
  try {
    await go(h, { text: 'Правка один.' });
    const fin = h.events.find((e) => e.phase === 'final');
    assert.equal(fin.origNotRun, 1);
    assert.equal(fin.origNotRunDeps, 1);
  } finally {
    cleanup(h);
  }
});

test('final event: a run on the original that did not run for another reason counts without deps', async () => {
  const h = testRunsHarness('other');
  try {
    await go(h, { text: 'Правка один.' });
    const fin = h.events.find((e) => e.phase === 'final');
    assert.equal(fin.origNotRun, 1);
    assert.equal(fin.origNotRunDeps, 0);
  } finally {
    cleanup(h);
  }
});

test('final event: a test run on the original that works is not counted', async () => {
  const h = testRunsHarness(null);
  try {
    await go(h, { text: 'Правка один.' });
    const fin = h.events.find((e) => e.phase === 'final');
    assert.equal(fin.origNotRun, 0);
    assert.equal(fin.origNotRunDeps, 0);
  } finally {
    cleanup(h);
  }
});

// ---------- joining words left after a held quote is cut ----------

test('ownWordsWithout: a joining word left at the end or the start of a cut piece is dropped', () => {
  assert.equal(ownWordsWithout('Поправь скин и фикс рецептов.', ['фикс рецептов'], ['Поправь скин']), 'Поправь скин.');
  assert.equal(ownWordsWithout('Поправь скин, и фикс рецептов.', ['фикс рецептов'], ['Поправь скин']), 'Поправь скин.');
  assert.equal(ownWordsWithout('Поправь скин и, фикс рецептов.', ['фикс рецептов'], ['Поправь скин']), 'Поправь скин.');
  assert.equal(ownWordsWithout('Поправь скин а также фикс рецептов.', ['фикс рецептов'], ['Поправь скин']), 'Поправь скин.');
  assert.equal(ownWordsWithout('Fix skin and fix recipes.', ['fix recipes'], ['Fix skin']), 'Fix skin.');
  assert.equal(ownWordsWithout('Поправ шкіру і фікс рецептів.', ['фікс рецептів'], ['Поправ шкіру']), 'Поправ шкіру.');
  assert.equal(ownWordsWithout('Поправ шкіру та фікс рецептів.', ['фікс рецептів'], ['Поправ шкіру']), 'Поправ шкіру.');
  assert.equal(ownWordsWithout('фикс рецептов и поправь скин.', ['фикс рецептов'], ['поправь скин']), 'поправь скин.');
});

test('ownWordsWithout: a joining word inside normal text stays; a piece without words is dropped', () => {
  assert.equal(ownWordsWithout('Поправь скин и кнопки. Фикс рецептов.', ['Фикс рецептов'], ['Поправь скин и кнопки']), 'Поправь скин и кнопки.');
  assert.equal(ownWordsWithout('и фикс рецептов.', ['фикс рецептов'], ['фикс рецептов']), null);
});

// A request part the brief did not take: all items are done, but the status is partial and the owner is told what was not taken.
test('lost request: every item done, a part of the message not taken: status partial, the owner line names it, a resume keeps it', async () => {
  const text = `${msgOf(['Поправь кнопку входа'])} Ещё почини футер на сайте.`;
  const h = harness({ files: {} });
  h.replies.checker = [passOf([[1, 'src/btn.js', LONG]])];
  try {
    h.replies.brief = [briefJson([{ text: 'кнопка', quote: 'Поправь кнопку входа', check: { type: 'judge', value: 'src/btn.js' } }])];
    h.onRun = (i, args) => {
      for (const it of args.card.items) h.files.set(it.check.value, LONG);
      return { report: 'r', edits: args.card.items.map((it) => it.check.value), steps: 1 };
    };
    const r = await go(h, { text });
    assert.equal(r.cards[0].status, 'accepted');
    assert.equal(r.status, 'partial', 'a request with a lost part is never done');
    const lostLine = r.lines.find((l) => l.includes('футер'));
    assert.ok(lostLine, r.lines.join(' | '));
    assert.ok(lostLine.startsWith('Не взял в работу:'), lostLine);
    assert.ok(!r.lines.some((l) => l.startsWith('Сделано')), 'the total line does not say all is done');
    assert.equal(r.cards[0].lost_line, lostLine);
    // a resume reads the cards from disk: the line is still there and the status is still partial
    const r2 = await go(h, { text, resume: r.parent });
    assert.equal(r2.status, 'partial');
    assert.ok(r2.lines.some((l) => l === lostLine), r2.lines.join(' | '));
  } finally {
    cleanup(h);
  }
});
