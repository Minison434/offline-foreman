'use strict';
// an item is done only with its own proof; the card is rolled back only when it broke the project's tests
// (green before the card) or touched do_not_touch; the owner hears what changed outside the executor's edits.
// Real snapshot and file ops in a temp folder. The model, the project tests and git are fakes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSwarm } = require('../src/main/swarm');
const { createSnapshot, createFileOps, gitHead } = require('../src/main/swarmdeps');
const cardLib = require('../src/main/card');

const J = (o) => JSON.stringify(o);
const LOGIN = 'function login(u, p) {\n  return check(u, p);\n}\n';
const TEXT = 'почини вход на сайте';

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-verdict-'));
  for (const [p, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), t);
  }
  return dir;
}

const briefOf = (check = { type: 'test', value: '' }) => J({
  kind: 'fix', goal: 'fix login', size: 'small',
  items: [{ n: 1, text: 'fix login', quote: TEXT, check, after: 0 }],
});

// o.chat(role, messages, callNo) answers the brief and the checker; o.run(root, args) is the executor; o.test(root) the tests.
function deps(root, o) {
  const ops = createFileOps(root);
  const cards = new Map();
  const calls = [];
  const d = {
    settings: { swarmScout: false, ...(o.settings || {}) },
    store: {
      save: (c) => cards.set(c.id, JSON.parse(JSON.stringify(c))),
      byParent: (p) => [...cards.values()].filter((c) => c.parent === p),
    },
    chat: async ({ role, messages }) => {
      calls.push(role);
      return o.chat(role, messages, calls.length);
    },
    snapshot: () => createSnapshot(root),
    read: (p) => ops.read(p),
    write: (p, t) => ops.write(p, t),
    remove: (p) => ops.remove(p),
    runTest: async () => o.test(root),
    projectInfo: () => ({
      hasProject: true, agentOn: true, testCommand: o.noTests ? '' : 'npm test', hasTests: !o.noTests,
      projectTokens: 100, contextTokens: 100000, ...(o.info || {}),
    }),
    projectRules: () => [],
    run: async (a) => o.run(root, a),
    emit: () => {},
    ...(o.extra || {}),
  };
  return { deps: d, calls };
}

const brief = (check) => (role) => (role === 'checker' ? J({ items: [], broken: [] }) : briefOf(check));
const green = () => ({ ok: true, output: 'ok 3 tests' });

function cleanup(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

test('no edits, green tests: the item is not done; the owner hears that the tests were green before too', async () => {
  const root = project({ 'a.js': 'const a = 1;\n' });
  try {
    const { deps: d, calls } = deps(root, {
      chat: (role) => (role === 'checker' ? J({ items: [{ n: 1, status: 'unclear', note: 'no diff' }], broken: [] }) : briefOf()),
      test: green,
      run: async () => ({ report: 'Всё починил', edits: [], steps: 3 }),
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.ok(calls.includes('checker'), 'the checker is asked on small-fix when there is no proof');
    assert.ok(r.lines.some((l) => l.includes('тесты и раньше были зелёными, посмотри сам')), r.lines.join(' | '));
    assert.equal(r.lines.some((l) => l.includes('проверено тестом')), false, r.lines.join(' | '));
  } finally {
    cleanup(root);
  }
});

test('small-fix without a checker (swarmChecker off) and without a proof: not done either', async () => {
  const root = project({ 'a.js': 'const a = 1;\n' });
  try {
    const { deps: d, calls } = deps(root, {
      settings: { swarmChecker: false },
      chat: brief(),
      test: green,
      run: async () => ({ report: 'done', edits: [], steps: 1 }),
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.equal(calls.includes('checker'), false);
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.ok(r.lines.some((l) => l.includes('тесты и раньше были зелёными, посмотри сам')), r.lines.join(' | '));
  } finally {
    cleanup(root);
  }
});

test('a new test red on the original and green now is the proof: done by test, accepted, no checker call', async () => {
  const root = project({ 'a.js': 'const a = 1;\n' });
  try {
    const { deps: d, calls } = deps(root, {
      chat: brief(),
      test: green,
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), LOGIN);
        fs.writeFileSync(path.join(root2, 'test-login.test.js'), "require('node:test');\n");
        return { report: 'done', edits: ['a.js', 'test-login.test.js'], steps: 2 };
      },
      extra: {
        runTestFile: async () => ({ ok: true, output: 'ok' }),
        runTestOnOrig: async () => ({ ran: true, ok: false, output: 'not ok 1 - login' }),
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.equal(r.cards[0].status, 'accepted');
    assert.equal(calls.includes('checker'), false);
    assert.ok(r.lines.some((l) => l.includes('сделано, проверено тестом')), r.lines.join(' | '));
  } finally {
    cleanup(root);
  }
});

test('command-side changes after red rounds: a.js is rolled back, the rest is named, "rolled back" is not said', async () => {
  const root = project({ 'a.js': 'A0\n', 'b.js': 'B0\n', 'data/gen.txt': 'G0\n' });
  try {
    let runs = 0;
    const { deps: d } = deps(root, {
      chat: brief(),
      test: (r) => (runs === 0 ? green() : { ok: false, output: 'not ok 1 - login' }),
      run: async (root2) => {
        runs += 1;
        fs.writeFileSync(path.join(root2, 'a.js'), `A${runs}\n`);
        fs.writeFileSync(path.join(root2, 'b.js'), 'B-BROKEN-BY-COMMAND\n');
        fs.rmSync(path.join(root2, 'data/gen.txt'), { force: true });
        return { report: 'r', edits: ['a.js'], steps: 1 };
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'A0\n');
    assert.equal(fs.readFileSync(path.join(root, 'b.js'), 'utf8'), 'B-BROKEN-BY-COMMAND\n');
    assert.equal(fs.existsSync(path.join(root, 'data/gen.txt')), false);
    const other = r.lines.find((l) => l.startsWith('Изменено помимо правок, не откатывал: '));
    assert.ok(other, r.lines.join(' | '));
    assert.ok(other.includes('b.js') && other.includes('data/gen.txt'), other);
    assert.ok(r.lines.some((l) => l === 'Откатил: a.js'), r.lines.join(' | '));
    assert.ok(r.lines.some((l) => l.includes(': не сделал: откатил часть')), r.lines.join(' | '));
    assert.equal(r.lines.some((l) => l.includes('правки откачены')), false, r.lines.join(' | '));
  } finally {
    cleanup(root);
  }
});

test('a proven checker FAIL against green tests is disputed: no rollback, the files stay, the words of the checker are shown', async () => {
  const root = project({ 'a.js': LOGIN });
  try {
    let runs = 0;
    const { deps: d } = deps(root, {
      chat: (role) => (role === 'checker'
        ? J({ items: [{ n: 1, status: 'fail', file: 'a.js', line: 1, quote: 'function login(u, p) {', note: 'пароль не обрезается' }], broken: [] })
        : briefOf()),
      test: green,
      run: async (root2) => {
        runs += 1;
        fs.writeFileSync(path.join(root2, 'a.js'), `function login(u, p) {\n  return check(u, p.trim()); // v${runs}\n}\n`);
        return { report: 'r', edits: ['a.js'], steps: 1 };
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), `function login(u, p) {\n  return check(u, p.trim()); // v${runs}\n}\n`);
    assert.ok(r.lines.some((l) => l.includes(': спорно: a.js:1 ') && l.includes('пароль не обрезается')), r.lines.join(' | '));
    assert.ok(r.lines.some((l) => l === 'правки оставил: a.js'), r.lines.join(' | '));
    assert.equal(r.lines.some((l) => l.includes('правки откачены')), false);
  } finally {
    cleanup(root);
  }
});

test('no test command: the test check is a judge, the checker proves it by reading the code; the wording says so', async () => {
  const root = project({ 'a.js': 'const a = 1;\nfunction login(u, p) { return 1; }\n' });
  try {
    const { deps: d, calls } = deps(root, {
      noTests: true,
      chat: (role) => (role === 'checker'
        ? J({ items: [{ n: 1, status: 'pass', file: 'a.js', line: 2, quote: 'function login(u, p) { return check(u, p); }', note: 'ok' }], broken: [] })
        : briefOf()),
      test: () => ({ ran: false, output: '' }),
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), 'const a = 1;\nfunction login(u, p) { return check(u, p); }\n');
        return { report: 'r', edits: ['a.js'], steps: 1 };
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.ok(calls.includes('checker'));
    assert.equal(r.cards[0].status, 'accepted');
    assert.ok(r.lines.some((l) => l.includes('проверено чтением кода, не запуском')), r.lines.join(' | '));
    assert.equal(r.lines.some((l) => l.includes('не проверено')), false, r.lines.join(' | '));
  } finally {
    cleanup(root);
  }
});

test('tests red before the card: a failed card keeps its files, the line says "правки оставил", no rollback', async () => {
  const root = project({ 'a.js': 'A0\n' });
  try {
    const { deps: d } = deps(root, {
      chat: brief(),
      test: () => ({ ok: false, output: 'not ok 1 - login' }),
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), 'A1\n');
        return { report: 'r', edits: ['a.js'], steps: 1 };
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'A1\n');
    assert.ok(r.lines.some((l) => l === 'правки оставил: a.js'), r.lines.join(' | '));
    assert.equal(r.lines.some((l) => l.includes('правки откачены')), false);
  } finally {
    cleanup(root);
  }
});

test('a new git commit during the card is named in the answer', async () => {
  const root = project({ 'a.js': 'const a = 1;\n' });
  try {
    const H1 = 'a'.repeat(40);
    const H2 = 'b'.repeat(40);
    let head = 0;
    const { deps: d } = deps(root, {
      chat: (role) => (role === 'checker'
        ? J({ items: [{ n: 1, status: 'pass', file: 'a.js', line: 1, quote: 'function login(u, p) {', note: '' }], broken: [] })
        : briefOf({ type: 'judge', value: 'fixed' })),
      noTests: true,
      test: () => ({ ran: false, output: '' }),
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), LOGIN);
        return { report: 'r', edits: ['a.js'], steps: 1 };
      },
      extra: { gitHead: () => { head += 1; return head === 1 ? H1 : H2; } },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.equal(r.cards[0].status, 'accepted');
    assert.ok(r.lines.includes(`Появился новый коммит git: ${H2.slice(0, 7)}`), r.lines.join(' | '));
  } finally {
    cleanup(root);
  }
});

test('gitHead reads HEAD, the ref, packed-refs and a worktree .git file; no git gives null', () => {
  const root = project({ 'x.txt': '1' });
  const h = 'c'.repeat(40);
  try {
    assert.equal(gitHead(root), null);
    fs.mkdirSync(path.join(root, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    assert.equal(gitHead(root), null, 'no ref file yet');
    fs.writeFileSync(path.join(root, '.git', 'refs', 'heads', 'main'), `${h}\n`);
    assert.equal(gitHead(root), h);
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), `${'d'.repeat(40)}\n`);
    assert.equal(gitHead(root), 'd'.repeat(40), 'detached HEAD');
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/dev\n');
    fs.writeFileSync(path.join(root, '.git', 'packed-refs'), `# pack\n${'e'.repeat(40)} refs/heads/dev\n`);
    assert.equal(gitHead(root), 'e'.repeat(40), 'packed-refs');
  } finally {
    cleanup(root);
  }
  const wt = project({});
  const main = project({});
  try {
    fs.mkdirSync(path.join(main, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(main, '.git', 'refs', 'heads', 'w'), `${h}\n`);
    fs.mkdirSync(path.join(main, '.git', 'worktrees', 'w'), { recursive: true });
    fs.writeFileSync(path.join(main, '.git', 'worktrees', 'w', 'HEAD'), 'ref: refs/heads/w\n');
    fs.writeFileSync(path.join(main, '.git', 'worktrees', 'w', 'commondir'), '../..\n');
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'w')}\n`);
    assert.equal(gitHead(wt), h, 'worktree');
  } finally {
    cleanup(wt, main);
  }
});

test('no changes, a proven checker PASS: done, the wording says "already was so"', () => {
  const c = {
    id: 'cx1', parent: 'p', round: 1, owner_words: 'x', kind: 'fix', role: 'general', goal: 'g', status: 'accepted',
    items: [{ n: 1, text: 'login', quote: 'Почини вход', check: { type: 'judge', value: 'login' }, status: 'open', evidence: '', extra_checks: [] }],
    paths: [], facts: [], analogs: [], test_command: 'npm test', do_not_touch: [], assumptions: [], excluded: [],
    budget: null, createdAt: '',
    result: { report: '', files_changed: [], tests_added: [], checks: [], seconds: 0, steps: 0 },
  };
  const v = cardLib.computeVerdict(c, [{ n: 1, status: 'pass', file: 'a.js', evidence: 'a.js:1 function login', proven: true }]);
  assert.equal(v.items[0].status, 'done');
  assert.equal(v.accepted, true);
  const lines = cardLib.finalLines([cardLib.applyVerdict(c, v)]);
  assert.ok(lines.some((l) => l.includes('уже было, проверено чтением')), lines.join(' | '));
});

// ---- part 1 and part 2: proof per item, PASS from changed code, folder bans, the executor's return card, the reply ----
const checkerLib = require('../src/main/checker');
const cardcheck = require('../src/main/cardcheck');
const { DEFAULTS } = require('../src/main/swarm');
const { defaults: settingsDefaults } = require('../src/main/settings');

// A card by hand: the executor changed a.js and added a test that is green now (a proof for one item).
function cardWith(items, checks) {
  return {
    id: 'cx1', parent: 'p', round: 1, owner_words: 'x', kind: 'fix', role: 'agent', goal: 'g', status: 'running',
    items: items.map((n) => ({ n, text: `t${n}`, quote: `Поправь ${n}`, check: { type: 'test', value: '' }, status: 'open', evidence: '', extra_checks: [] })),
    paths: [], facts: [], analogs: [], test_command: 'npm test', do_not_touch: [], assumptions: [], excluded: [],
    budget: null, createdAt: '',
    result: { report: '', files_changed: ['a.js'], tests_added: ['t.test.js'], checks, seconds: 0, steps: 0 },
  };
}
const proofChecks = (n) => ({ n, type: 'test', ok: true, tail: 'ok', proof: true });

test('1.1: a test proves an item only in a card of one item; with two items the item waits for its own checker PASS', () => {
  const one = cardLib.computeVerdict(cardWith([1], [proofChecks(1)]));
  assert.equal(one.items[0].status, 'done');
  const two = cardLib.computeVerdict(cardWith([1, 2], [proofChecks(1), { n: 2, type: 'test', ok: true, tail: 'ok' }]));
  assert.equal(two.items.find((x) => x.n === 1).status, 'unchecked');
  assert.equal(two.accepted, false);
  const withPass = cardLib.computeVerdict(cardWith([1, 2], [proofChecks(1), { n: 2, type: 'test', ok: true, tail: 'ok' }]), [
    { n: 1, status: 'pass', file: 'a.js', evidence: 'a.js:1 x', proven: true },
    { n: 2, status: 'pass', file: 'a.js', evidence: 'a.js:2 y', proven: true },
  ]);
  assert.equal(withPass.items.find((x) => x.n === 1).status, 'done');
  assert.equal(withPass.items.find((x) => x.n === 1).by, 'checker');
});

test('1.1 in a run: a small fix with two items and a test proof still asks the checker for each item', async () => {
  const root = project({ 'a.js': 'const a = 1;\nconst b = 2;\n' });
  try {
    const msg = 'поправь a и b';
    const brief2 = J({
      kind: 'fix', goal: 'fix a and b', size: 'small',
      items: [
        { n: 1, text: 'a', quote: 'поправь a', check: { type: 'test', value: '' }, after: 0 },
        { n: 2, text: 'b', quote: 'поправь a и b', check: { type: 'test', value: '' }, after: 0 },
      ],
      do_not_touch: [], notes: [], assumptions: [], unclear: [],
    });
    const checker = J({
      items: [
        { n: 1, status: 'pass', file: 'a.js', line: 0, quote: 'const a = 10;', output: '', missing: false, note: '' },
        { n: 2, status: 'pass', file: 'a.js', line: 0, quote: 'const b = 20;', output: '', missing: false, note: '' },
      ],
      broken: [],
    });
    const { deps: d, calls } = deps(root, {
      chat: (role) => (role === 'checker' ? checker : brief2),
      test: green,
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), 'const a = 10;\nconst b = 20;\n');
        fs.writeFileSync(path.join(root2, 'login.test.js'), "require('node:test');\n");
        return { report: 'done', edits: ['a.js', 'login.test.js'], steps: 2 };
      },
      extra: {
        runTestFile: async () => ({ ok: true, output: 'ok' }),
        runTestOnOrig: async () => ({ ran: true, ok: false, output: 'not ok 1 - login' }),
      },
    });
    const r = await runSwarm({ text: msg, deps: d });
    assert.ok(calls.includes('checker'), 'the checker is asked when the card has two items');
    assert.equal(r.cards[0].status, 'accepted', r.lines.join(' | '));
  } finally {
    cleanup(root);
  }
});

test('1.2: a PASS with changed files counts only with a quote from a changed file that has a line new to the card', () => {
  const before = 'function login(u, p) {\n  return check(u, p);\n}\n';
  const after = 'function login(u, p) {\n  return check(u, p.trim());\n}\n';
  const reply = (quote, file = 'a.js') => JSON.stringify({ items: [{ n: 1, status: 'pass', file, quote }], broken: [] });
  const judge = (quote, extra = {}) => checkerLib.judge({
    reply: reply(quote, extra.file), card: { items: [{ n: 1 }] }, shown: [], checks: [],
    readFile: (p) => (p === 'a.js' ? after : null), before: (p) => (p === 'a.js' ? before : null),
    changed: ['a.js'], changedNow: ['a.js'], ...extra.opts,
  });
  // an old line only: not proven
  assert.equal(judge('function login(u, p) {').items[0].proven, false);
  // a line the card added: proven
  assert.equal(judge('return check(u, p.trim());').items[0].proven, true);
  // a new file: any line is new
  const newFile = checkerLib.judge({
    reply: reply('return check(u, p.trim());'), card: { items: [{ n: 1 }] }, shown: [], checks: [],
    readFile: () => after, before: () => null, changed: ['a.js'], changedNow: ['a.js'],
  });
  assert.equal(newFile.items[0].proven, true);
  // the quote is from a file the card did not change: not proven when the card changed something
  const other = checkerLib.judge({
    reply: reply('return check(u, p.trim());', 'b.js'), card: { items: [{ n: 1 }] }, shown: [], checks: [],
    readFile: (p) => (p === 'b.js' ? after : null), before: (p) => (p === 'b.js' ? after : null), changed: ['a.js'], changedNow: ['a.js'],
  });
  assert.equal(other.items[0].proven, false);
  // no changes at all: an old line still proves, as before
  const none = checkerLib.judge({
    reply: reply('function login(u, p) {'), card: { items: [{ n: 1 }] }, shown: [], checks: [],
    readFile: () => before, before: () => before, changed: [], changedNow: [],
  });
  assert.equal(none.items[0].proven, true);
});

test('№16: a quote with a "+ " sign is matched without it; a "- " quote (a removed line) does not prove a PASS', () => {
  const after = 'function login(u, p) {\n  return check(u, p);\n}\n';
  const run = (quote, file = 'a.js') => checkerLib.verifyProof([{ n: 1, status: 'pass', file, quote }], {
    shown: [{ path: 'a.js', text: after, whole: true }], readFile: () => after,
  })[0];
  assert.equal(run('+ return check(u, p);').proven, true);
  assert.equal(run('- return check(u, p);').proven, false);
});

test('№16: a checker reply without a file is matched in every shown file and gets that file', () => {
  const after = 'function login(u, p) {\n  return check(u, p);\n}\n';
  const [it] = checkerLib.verifyProof([{ n: 1, status: 'pass', file: '', quote: 'return check(u, p);' }], {
    shown: [{ path: 'b.js', text: 'const z = 0;\n', whole: true }, { path: 'a.js', text: after, whole: true }],
    readFile: () => null,
  });
  assert.equal(it.file, 'a.js');
  assert.equal(it.proven, true);
});

test('№8: a folder in do_not_touch is not read as a file: the run goes on, and a file inside the folder is a violation', async () => {
  const root = project({ 'a.js': 'const a = 1;\n', 'src/config/app.json': '{}\n' });
  try {
    const msg = 'почини вход, папку src/config не трогай';
    const brief3 = J({
      kind: 'fix', goal: 'fix login', size: 'small',
      items: [{ n: 1, text: 'вход', quote: 'почини вход', check: { type: 'judge', value: 'вход' }, after: 0 }],
      do_not_touch: [{ text: 'папку src/config не трогай', quote: 'папку src/config не трогай' }],
      notes: [], assumptions: [], unclear: [],
    });
    const { deps: d } = deps(root, {
      chat: (role) => (role === 'checker' ? J({ items: [], broken: [] }) : brief3),
      test: green,
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), 'const a = 2;\n');
        fs.mkdirSync(path.join(root2, 'src/config'), { recursive: true });
        fs.writeFileSync(path.join(root2, 'src/config/new.json'), '{"x":1}\n');
        return { report: 'done', edits: ['a.js', 'src/config/new.json'], steps: 1 };
      },
    });
    const r = await runSwarm({ text: msg, deps: d });
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.equal(fs.existsSync(path.join(root, 'src/config/new.json')), false, 'the file inside the banned folder is taken back');
    assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'const a = 1;\n');
  } finally {
    cleanup(root);
  }
});

test('№8: a change of any file inside a banned folder is do_not_touch in the code checks', async () => {
  const checks = await cardcheck.runChecks({ items: [], do_not_touch: ['src/config'], test_command: '' }, {
    listChanged: async () => [{ path: 'src/config/new.json', status: 'added' }],
    ownEdits: () => ['src/config/new.json'],
    readFile: async () => '{}',
  });
  assert.ok(checks.checks.some((x) => x.n === 0 && x.name === 'do_not_touch' && x.ok === false), JSON.stringify(checks.checks));
});

test('1.3: red new test files alone do not roll the card back; the rollback waits for red project tests', async () => {
  const original = LOGIN;
  const root = project({ 'a.js': original });
  try {
    const exec = 'function login(u, p) {\n  return check(u, p.trim());\n}\n';
    const { deps: d } = deps(root, {
      chat: brief(),
      test: green,
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), exec);
        fs.writeFileSync(path.join(root2, 'login.test.js'), "require('node:test');\n");
        return { report: 'done', edits: ['a.js', 'login.test.js'], steps: 1 };
      },
      extra: {
        runTestFile: async () => ({ ok: false, output: 'not ok 1 - login' }),
        runTestOnOrig: async () => ({ ran: true, ok: false, output: 'not ok 1 - login' }),
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), exec, 'the red new test is not a reason to roll back');
    assert.equal(r.lines.some((l) => l.includes('правки откачены')), false);
  } finally {
    cleanup(root);
  }
});

test('1.3: a judge-only card with a test command rolls back when the project tests go red after green', async () => {
  const root = project({ 'a.js': LOGIN });
  try {
    let calls = 0;
    const { deps: d } = deps(root, {
      chat: brief({ type: 'judge', value: 'вход' }),
      test: () => { calls += 1; return calls === 1 ? green() : { ok: false, output: 'not ok 1 - login' }; },
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), 'function login(u, p) {\n  return 0;\n}\n');
        return { report: 'done', edits: ['a.js'], steps: 1 };
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.notEqual(r.cards[0].status, 'accepted');
    assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), LOGIN, 'the card broke the tests: its files go back');
  } finally {
    cleanup(root);
  }
});

test('the return card of the executor: the reasons under PREVIOUS ATTEMPT FAILED, no "Do not write" line, check explained, budget and analogs gone', () => {
  const c = { ...cardLib.createCard({
    owner_words: 'почини вход', goal: 'вход', kind: 'fix', role: 'agent', test_command: 'npm test',
    items: [{ text: 'вход', quote: 'почини вход', check: { type: 'judge', value: 'вход' } }], excluded: ['пункт 1: общая проверка: test (npm test): red'],
  }), round: 2 };
  const t = cardLib.render(c, 'executor');
  assert.ok(t.includes('PREVIOUS ATTEMPT FAILED (round 1). Your earlier edits are still in the files. Fix exactly these:\n- пункт 1: общая проверка: test (npm test): red'), t);
  assert.equal(t.includes('excluded:'), false);
  assert.equal(t.includes('Do not write'), false);
  assert.ok(t.includes('check = how the hub will verify the item after you finish; do not ask the owner because of it\n\nitems:'), t);
  assert.equal(t.includes('budget'), false);
  assert.equal(t.includes('analogs'), false);
  assert.equal(cardLib.render(cardLib.createCard({ owner_words: 'x', goal: 'g', items: [{ text: 't', quote: 'q', check: { type: 'judge', value: 'v' } }] }), 'executor').includes('PREVIOUS'), false);
});

test('the reply to the owner: an agent card gives no report line; a general card gives its report whole, with line breaks', async () => {
  const report = `Строка один.\nСтрока два.\n${'x'.repeat(2500)}`;
  const agentRoot = project({ 'a.js': 'const a = 1;\n' });
  try {
    const { deps: d } = deps(agentRoot, {
      chat: brief(),
      test: green,
      run: async (root2) => {
        fs.writeFileSync(path.join(root2, 'a.js'), 'const a = 2;\n');
        return { report: 'отчёт агента', edits: ['a.js'], steps: 1 };
      },
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.equal(r.quotes.length, 0);
    assert.equal(r.lines.some((l) => l.includes('отчёт агента')), false);
  } finally {
    cleanup(agentRoot);
  }
  const genRoot = project({ 'a.js': 'const a = 1;\n' });
  try {
    const { deps: d } = deps(genRoot, {
      chat: brief(),
      info: { agentOn: false },
      test: green,
      run: async () => ({ report, edits: [], steps: 1 }),
    });
    const r = await runSwarm({ text: TEXT, deps: d });
    assert.equal(r.cards[0].role, 'general');
    assert.deepEqual(r.quotes, [report]);
  } finally {
    cleanup(genRoot);
  }
});

test('№11: the read-only look at the project is off by default', () => {
  assert.equal(DEFAULTS.swarmScout, false);
  assert.equal(settingsDefaults().swarmScout, false);
});
