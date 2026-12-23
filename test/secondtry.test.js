// The second attempt of the agent on a red signal (src/main/secondtry.js) over a real workspace; the attempts are fakes
// that change files through the workspace tools.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { signalOf, runWithSecondTry, choose } = require('../src/main/secondtry');

const runNode = (cmd, cwd) => new Promise((resolve) => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  execFile(process.execPath, ['--test'], { cwd, env, timeout: 60000 }, (err, out, errOut) => resolve({ ok: !err, output: `${out}${errOut}` }));
});

const CALC = 'exports.add = (a, b) => a - b;\nexports.mul = (a, b) => a * b;\n';
const GOOD = 'exports.add = (a, b) => a + b;\nexports.mul = (a, b) => a * b;\n';
const testOf = (body, mod = '../src/calc') => `const test = require('node:test');\nconst assert = require('assert');\nconst c = require('${mod}');\ntest('t', () => { ${body} });\n`;
const MUL_TEST = testOf('assert.strictEqual(c.mul(2, 3), 6);');
const ADD_TEST = testOf('assert.strictEqual(c.add(2, 3), 5);');

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' });
/** Files only, path -> text: a copy has no empty folders. */
const filesOf = (snap) => Object.fromEntries(Object.entries(snap).filter(([k]) => !k.endsWith('/')));

function setup({ settings: extra = {}, files, useGit = false, run = runNode } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'second-')));
  const dir = path.join(top, 'project');
  const cpDir = path.join(top, 'checkpoints');
  const data = path.join(top, 'data');
  fs.mkdirSync(dir);
  const settings = {
    ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false,
    agentDeleteTool: true, allowWorkspaceCommand: true, workspaceTestCommand: 'node --test', ...extra,
  };
  const ws = createWorkspace({ getSettings: () => settings, deps: { confirmEdit: async () => true, runCommand: run }, checkpointDir: cpDir });
  const put = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  };
  for (const [rel, content] of Object.entries(files || { 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST })) put(rel, content);
  if (useGit) {
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'start');
  }
  /** The files and folders of [base] (the project by default); .git and linked folders are left out. */
  const snapshot = (base = dir) => {
    const out = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        const rel = path.relative(base, full).split(path.sep).join('/');
        if (e.name === '.git') continue;
        if (e.isDirectory()) { out[`${rel}/`] = true; walk(full); } else out[rel] = fs.readFileSync(full, 'utf8');
      }
    };
    walk(base);
    return out;
  };
  const ids = () => ws.listCheckpoints().map((c) => c.id).sort();
  return { ws, dir, top, data, put, snapshot, ids };
}

/**
 * plans[i](t) is attempt i+1: t.write(path, content), t.del(path), t.out (the fields of att.out to fill in).
 * The attempt ends with a 'done' event unless the plan throws.
 */
function harness(env, plans, { aborted = () => false, workspace = env.ws, dataDir = env.data, onBeforeWrite } = {}) {
  const events = [];
  const seeds = [];
  const saved = [];
  const made = [];
  const runAttempt = async (att, emit) => {
    const n = seeds.push(att.seed);
    env.ws.resetRun();
    Object.assign(att.out, {
      previous: `prev${n}`, auditItems: [`item${n}`], injected: [`inj${n}`], edits: [], actions: [], stop: 'report',
      testsReturned: false, testsOk: null, violations: 0, denied: 0, save: () => saved.push(n),
    });
    made[n] = [];
    const use = async (name, args) => {
      const r = await env.ws.execute(name, args);
      assert.strictEqual(r.ok, true, r.result);
      att.out.edits.push({ id: r.edit.id, path: r.edit.path, created: r.edit.created, deleted: r.edit.deleted === true });
      made[n].push(r.edit.id);
    };
    const t = { out: att.out, write: (p, content) => use('ws_write', { path: p, content, overwrite: true }), del: (p) => use('ws_delete', { path: p }), emit };
    await plans[n - 1](t);
    emit({ type: 'done', content: `report ${n}`, attempts: n * 10, edits: att.out.edits.map((e) => e.path), verified: true });
  };
  const emit = (e) => { events.push(e); return e; };
  const run = () => runWithSecondTry({ runAttempt, workspace, emit, aborted, dataDir, onBeforeWrite });
  return { run, events, seeds, saved, made };
}
const red = (t) => { t.out.testsReturned = true; t.out.testsOk = false; };
const limit = (t) => { t.out.stop = 'steps'; };
/** The first attempt raises the step-limit signal and then runs [plan]; the second runs [second]. */
async function two(env, plan, second, opts) {
  const h = harness(env, [async (t) => { limit(t); await plan(t); }, second], opts);
  const done = await h.run();
  const { attempts, ...s } = done.secondTry;
  return { ...h, done, s, attempts };
}
const writes = (...pairs) => async (t) => { for (const [p, c] of pairs) await t.write(p, c); };
const nothing = async () => {};

test('signalOf: the three reasons, empty without them', () => {
  assert.deepStrictEqual(signalOf({ testsReturned: true, testsOk: false, stop: 'steps', violations: 2 }), ['tests-red', 'step-limit', 'violations']);
  assert.deepStrictEqual(signalOf({ testsReturned: false, testsOk: false, stop: 'report', violations: 0 }), []);
  assert.deepStrictEqual(signalOf({ testsReturned: true, testsOk: null, stop: 'time' }), []);
  assert.deepStrictEqual(signalOf({}), []);
});

test('originalOf gives the bytes before the change, dropCheckpoint keeps the file', async () => {
  const env = setup();
  const bin = Buffer.from([0xff, 0xfe, 0x41]);
  fs.writeFileSync(path.join(env.dir, 'b.bin'), bin);
  const a = await env.ws.execute('ws_write', { path: 'b.bin', content: 'text' });
  const o = env.ws.originalOf(a.edit.id);
  assert.strictEqual(o.path, 'b.bin');
  assert.strictEqual(o.full, path.join(env.dir, 'b.bin'));
  assert.deepStrictEqual(o.bytes, bin);
  const b = await env.ws.execute('ws_write', { path: 'new.js', content: '1\n' });
  assert.strictEqual(env.ws.originalOf(b.edit.id).bytes, null);
  assert.strictEqual(env.ws.originalOf('nope-0000'), null);
  assert.strictEqual(env.ws.originalOf('../x'), null);
  env.ws.dropCheckpoint(b.edit.id);
  assert.strictEqual(env.ws.originalOf(b.edit.id), null);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'new.js'), 'utf8'), '1\n');
  env.ws.setRootOverride(env.top + '/state');
  fs.mkdirSync(env.top + '/state', { recursive: true });
  assert.strictEqual(env.ws.originalOf(a.edit.id), null);
});

test('no signal: one attempt, done carries ran:false', async () => {
  const env = setup();
  const h = harness(env, [writes(['src/calc.js', GOOD])]);
  const done = await h.run();
  assert.strictEqual(h.seeds.length, 1);
  assert.strictEqual(h.seeds[0], null);
  const [a] = done.secondTry.attempts;
  assert.deepStrictEqual(done.secondTry, { signal: [], ran: false, attempts: [{ steps: 10, ms: a.ms, edits: ['src/calc.js'] }] });
  assert.ok(a.ms >= 0);
  assert.strictEqual(done.content, 'report 1');
  assert.deepStrictEqual(h.saved, [1]);
  assert.strictEqual(h.events.filter((e) => e.type === 'done').length, 1);
});

test('first attempt throws: saved, the error goes on, no second attempt', async () => {
  const env = setup();
  const h = harness(env, [async (t) => { red(t); throw new Error('boom'); }]);
  await assert.rejects(h.run(), /boom/);
  assert.strictEqual(h.seeds.length, 1);
  assert.deepStrictEqual(h.saved, [1]);
});

test('skipped: any ws_run (also a failed one), a denied change, edits that cannot be restored', async () => {
  const cases = [
    ['shell', async (t) => { t.out.actions.push({ name: 'ws_run', ok: true }); }, {}],
    ['shell', async (t) => { t.out.actions.push({ name: 'ws_run', ok: false }); }, {}],
    ['denied', async (t) => { t.out.denied = 1; }, {}],
    ['cannot-restore', async (t) => { t.out.edits.push({ id: '', path: 'x.js' }); }, {}],
    ['cannot-restore', async (t) => { t.out.edits.push({ id: 'gone-0000', path: 'x.js' }); }, {}],
    ['cannot-restore', nothing, { noOriginalOf: true }],
  ];
  for (const [why, plan, { noOriginalOf }] of cases) {
    const env = setup();
    const workspace = noOriginalOf ? { ...env.ws, originalOf: undefined } : env.ws;
    const r = await two(env, async (t) => { await t.write('src/calc.js', GOOD); await plan(t); }, nothing, { workspace });
    assert.strictEqual(r.seeds.length, 1, why);
    assert.deepStrictEqual(r.s, { signal: ['step-limit'], ran: false, skipped: why });
    assert.strictEqual(r.attempts.length, 1);
    assert.deepStrictEqual(r.saved, [1]);
    assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), GOOD);
  }
});

test('the second attempt starts from the original files with the seed; keeping 1 brings all of it back', async () => {
  const env = setup({ files: { 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST, 'old.txt': 'old\n' } });
  const before = env.snapshot();
  let first;
  let seen;
  const r = await two(env, async (t) => {
    await t.write('src/calc.js', GOOD);
    await t.write('new/deep/a.js', 'a\n');
    await t.del('old.txt');
    first = env.snapshot();
  }, async (t) => {
    seen = env.snapshot(env.ws.root());
    assert.notStrictEqual(env.ws.root(), env.dir);
    assert.deepStrictEqual(env.snapshot(), first); // the project itself is not touched
    await t.write('other/b.js', 'b\n');
    await t.write('src/calc.js', 'exports.mul = () => 0;\n');
    t.emit({ type: 'step', n: 1 });
  });
  assert.deepStrictEqual(filesOf(seen), filesOf(before));
  assert.deepStrictEqual(r.seeds[1], { auditItems: ['item1'], previous: 'prev1', injected: ['inj1'], mapText: undefined, realRoot: env.dir });
  assert.strictEqual(env.ws.root(), env.dir);
  assert.deepStrictEqual(fs.readdirSync(path.join(env.data, 'w')), []);
  assert.deepStrictEqual(r.attempts.map((a) => [a.steps, a.edits]), [[10, ['src/calc.js', 'new/deep/a.js', 'old.txt']], [20, ['other/b.js', 'src/calc.js']]]);
  assert.strictEqual(r.s.chosen, 1);
  assert.strictEqual(r.s.why, 'visible');
  assert.deepStrictEqual(env.snapshot(), first);
  assert.deepStrictEqual(env.ids(), [...r.made[1]].sort());
  assert.deepStrictEqual(r.saved, [1]);
  assert.strictEqual(r.done.content, `report 1\n\nSecond attempt ran (step-limit); kept attempt 1 (${r.s.why}).`);
  assert.deepStrictEqual(r.events.map((e) => [e.type, e.phase]), [['second-try', 'start'], ['step', undefined], ['second-try', 'chosen'], ['done', undefined]]);
  assert.strictEqual(r.events[2].chosen, 1);
  assert.deepStrictEqual(r.events[2].scores, r.s.scores);
  for (const id of [...r.made[1]].reverse()) assert.strictEqual(env.ws.undo(id).ok, true);
  assert.deepStrictEqual(Object.fromEntries(Object.entries(env.snapshot()).filter(([k]) => !k.endsWith('/'))), Object.fromEntries(Object.entries(before).filter(([k]) => !k.endsWith('/'))));
});

test('keeping 2: no files or folders of attempt 1 are left, undo gives the originals', async () => {
  const env = setup();
  const before = env.snapshot();
  const r = await two(env, writes(['junk/deep/a.js', 'a\n']), writes(['src/calc.js', GOOD], ['src/calc.js', `${GOOD}// x\n`], ['test/add.test.js', ADD_TEST]));
  assert.strictEqual(r.s.chosen, 2);
  assert.strictEqual(r.done.content, `report 2\n\nSecond attempt ran (step-limit); kept attempt 2 (${r.s.why}).`);
  assert.strictEqual(fs.existsSync(path.join(env.dir, 'junk')), false);
  // the checkpoints of attempt 2 stay with their ids (its cards undo them), those of attempt 1 are gone
  assert.deepStrictEqual(env.ids(), [...r.made[2]].sort());
  assert.deepStrictEqual(r.events.find((e) => e.phase === 'chosen').dropped, r.made[1]);
  assert.deepStrictEqual(r.saved, [2]);
  for (const c of env.ws.listCheckpoints()) assert.strictEqual(env.ws.undo(c.id).ok, true);
  assert.deepStrictEqual(env.snapshot(), before);
});

test('changes within one millisecond keep their order: undo from the newest gives the original', async () => {
  const env = setup();
  const before = env.snapshot();
  for (let i = 0; i < 40; i += 1) env.ws.keepCheckpoint('src/calc.js', Buffer.from(`${CALC}// ${i}\n`));
  const at = env.ws.listCheckpoints().map((c) => c.at);
  assert.strictEqual(new Set(at).size, 40);
  assert.deepStrictEqual(env.snapshot(), before);
});

test('no-changes: the attempt with no difference loses, either way round', async () => {
  let env = setup();
  let r = await two(env, writes(['src/calc.js', GOOD]), nothing);
  assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'no-changes']);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), GOOD);
  env = setup();
  r = await two(env, nothing, writes(['src/calc.js', GOOD]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [2, 'no-changes']);
  // writing the same text back is no difference
  env = setup();
  r = await two(env, writes(['src/calc.js', CALC]), writes(['src/calc.js', GOOD]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [2, 'no-changes']);
});

test('visible: green beats red, with the old tests in their original version and new tests hidden', async () => {
  const BROKEN = 'exports.add = (a, b) => a + b;\nexports.mul = () => 0;\n';
  let env = setup();
  let r = await two(env, writes(['src/calc.js', BROKEN], ['test/mul.test.js', testOf('')]), writes(['src/calc.js', GOOD], ['test/bad.test.js', testOf('assert.fail()')]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [2, 'visible']);
  assert.deepStrictEqual([r.s.scores[1].visible, r.s.scores[2].visible], [false, true]);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'test/mul.test.js'), 'utf8'), MUL_TEST);
  assert.ok(fs.existsSync(path.join(env.dir, 'test/bad.test.js')));
  env = setup();
  r = await two(env, writes(['src/calc.js', GOOD]), writes(['src/calc.js', BROKEN]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'visible']);
});

test('own-tests: only a test that is red on the old code and green on its own counts', async () => {
  const env = setup();
  const r = await two(env,
    writes(['src/calc.js', GOOD], ['test/empty.test.js', testOf('')]),
    writes(['src/calc.js', GOOD], ['test/add.test.js', ADD_TEST]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [2, 'own-tests']);
  assert.deepStrictEqual([r.s.scores[1].own, r.s.scores[2].own], [0, 1]);
  assert.deepStrictEqual(Object.keys(env.snapshot()).filter((k) => k.includes('hub-off')), []);
});

test('cross: the code that passes more tests of the other attempt wins', async () => {
  const env = setup();
  const code1 = GOOD;
  const code2 = `${GOOD}exports.sub = (a, b) => a - b;\n`;
  const r = await two(env,
    writes(['src/calc.js', code1], ['test/a.test.js', ADD_TEST]),
    writes(['src/calc.js', code2], ['test/b.test.js', testOf('assert.strictEqual(c.sub(5, 3), 2);')]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [2, 'cross']);
  assert.deepStrictEqual([r.s.scores[1].cross, r.s.scores[2].cross], [0, 1]);
  assert.strictEqual(fs.existsSync(path.join(env.dir, 'test/a.test.js')), false);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), code2);
});

test('diff: fewer changed lines wins; temporary tests are not counted; equal -> attempt 1', async () => {
  let env = setup();
  let r = await two(env, writes(['src/calc.js', `${GOOD}// one\n// two\n`]), writes(['src/calc.js', GOOD]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [2, 'diff']);
  assert.deepStrictEqual([r.s.scores[1].diff, r.s.scores[2].diff], [4, 2]);
  env = setup();
  r = await two(env, writes(['src/calc.js', GOOD], ['a.tmp.test.js', testOf('')]), writes(['src/calc.js', GOOD]));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'same']);
});

test('without a test command the test criteria are skipped', async () => {
  const env = setup({ settings: { workspaceTestCommand: '' } });
  const r = await two(env, writes(['src/calc.js', `${CALC}// more\n`]), writes(['src/calc.js', GOOD], ['src/x.js', '1\n2\n3\n']));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'diff']);
  assert.deepStrictEqual(Object.keys(r.s.scores[1]).sort(), ['changed', 'diff']);
});

test('choose is exported: states go in, the choice comes out', async () => {
  const env = setup();
  const buf = (s) => Buffer.from(s);
  const originals = new Map([['src/calc.js', buf(CALC)]]);
  const c = await choose({ workspace: env.ws, originals, states: [new Map([['src/calc.js', buf(CALC)]]), new Map([['src/calc.js', buf(GOOD)]])] });
  assert.deepStrictEqual([c.chosen, c.why], [2, 'no-changes']);
});

test('stopped during the second attempt: the better one stays, the error goes on', async () => {
  const env = setup();
  let stopped = false;
  const h = harness(env, [
    async (t) => { red(t); await t.write('src/calc.js', GOOD); },
    async (t) => { await t.write('junk/a.js', 'a\n'); stopped = true; throw new Error('stopped by the owner'); },
  ], { aborted: () => stopped });
  await assert.rejects(h.run(), /stopped by the owner/);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), GOOD);
  assert.strictEqual(fs.existsSync(path.join(env.dir, 'junk')), false);
  assert.deepStrictEqual(env.ids(), [...h.made[1]].sort());
  assert.deepStrictEqual(h.saved, [1]);
  const chosen = h.events.find((e) => e.phase === 'chosen');
  assert.deepStrictEqual([chosen.chosen, chosen.interrupted], [1, true]);
  assert.strictEqual(h.events.some((e) => e.type === 'done'), false);
});

test('a broken second attempt cannot win by diff', async () => {
  const env = setup();
  const r = await two(env, writes(['src/calc.js', `${GOOD}// one\n`]), async (t) => { await t.write('src/calc.js', GOOD); throw new Error('net'); });
  assert.deepStrictEqual([r.s.chosen, r.s.why, r.s.interrupted], [1, 'diff', true]);
  assert.strictEqual(r.done.content.startsWith('report 1'), true);
});

test('a broken second attempt that wins: the done of the first with its own text and paths', async () => {
  const env = setup();
  const r = await two(env, nothing, async (t) => { await t.write('src/calc.js', GOOD); await t.write('src/calc.js', GOOD); throw new Error('net'); });
  assert.strictEqual(r.s.chosen, 2);
  assert.strictEqual(r.done.content, 'The second attempt broke off: net. Its files are kept.');
  assert.deepStrictEqual(r.done.edits, ['src/calc.js']);
  assert.strictEqual(r.done.verified, false);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), GOOD);
  assert.deepStrictEqual(r.saved, [2]);
});

test('a failure while choosing leaves attempt 1 on the disk', async () => {
  const env = setup();
  const workspace = { ...env.ws, run: async () => { throw new Error('tests crashed'); } };
  const r = await two(env, writes(['src/calc.js', GOOD]), writes(['src/calc.js', `${GOOD}// 2\n`], ['junk/a.js', 'a\n']), { workspace });
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), GOOD);
  assert.strictEqual(fs.existsSync(path.join(env.dir, 'junk')), false);
  assert.strictEqual(r.done.content, 'report 1');
  assert.deepStrictEqual(env.ids(), [...r.made[1]].sort());
  assert.deepStrictEqual(r.saved, [1]);
});

for (const useGit of [false, true]) {
  const mode = useGit ? 'git' : 'no git';

  test(`${mode}: the owner's work during the second attempt stays; the agent's version is kept aside and named`, async () => {
    const env = setup({ useGit, files: { 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST, 'own.txt': 'own\n' } });
    let first;
    const r = await two(env, async (t) => { await t.write('a.js', 'a\n'); first = env.snapshot(); }, async (t) => {
      await t.write('src/calc.js', GOOD);
      await t.write('new.js', 'agent\n');
      await t.write('test/add.test.js', ADD_TEST);
      env.put('src/calc.js', `${CALC}// OWNER\n`);
      env.put('new.js', 'OWNER\n');
      env.put('own.txt', 'OWNER\n');
    });
    assert.deepStrictEqual([r.s.chosen, r.s.why, r.s.ran], [1, 'owner-changed', true]);
    assert.deepStrictEqual(filesOf(env.snapshot()), { ...filesOf(first), 'src/calc.js': `${CALC}// OWNER\n`, 'new.js': 'OWNER\n', 'own.txt': 'OWNER\n' });
    const chosen = r.events.find((e) => e.phase === 'chosen');
    assert.ok(chosen.dir.startsWith(path.join(env.data, 'second-try') + path.sep), chosen.dir);
    assert.deepStrictEqual(chosen.files, ['new.js', 'src/calc.js']); // the ones the owner changed
    assert.strictEqual(fs.readFileSync(path.join(chosen.dir, 'src/calc.js'), 'utf8'), GOOD);
    assert.strictEqual(fs.readFileSync(path.join(chosen.dir, 'new.js'), 'utf8'), 'agent\n');
    for (const x of ['report 1', 'new.js', 'src/calc.js', chosen.dir]) assert.ok(r.done.content.includes(x), r.done.content);
    assert.deepStrictEqual(r.done.edits, ['a.js']);
    assert.deepStrictEqual(env.ids(), [...r.made[1]].sort());
    assert.deepStrictEqual(r.saved, [1]);
  });

  test(`${mode}: an owner change in the middle of the carry undoes the carry`, async () => {
    const env = setup({ useGit, files: { 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST } });
    const r = await two(env, nothing, writes(['src/calc.js', GOOD], ['z.js', 'agent\n']), {
      onBeforeWrite: (rel) => { if (rel === 'src/calc.js') env.put('src/calc.js', 'OWNER\n'); },
    });
    assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'owner-changed']);
    assert.deepStrictEqual(filesOf(env.snapshot()), { 'src/calc.js': 'OWNER\n', 'test/mul.test.js': MUL_TEST });
    assert.deepStrictEqual(env.ids(), []);
  });

  test(`${mode}: undo after attempt 2 was carried gives the files from before the task`, async () => {
    const env = setup({ useGit, files: { 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST, 'old.txt': 'old\n', 'keep.txt': 'keep\n' } });
    const before = env.snapshot();
    const r = await two(env, async (t) => { await t.write('src/calc.js', `${CALC}// 1\n// 2\n// 3\n`); await t.del('old.txt'); await t.write('one.js', '1\n'); },
      async (t) => { await t.write('src/calc.js', GOOD); await t.write('two.js', '2\n'); await t.del('keep.txt'); });
    assert.strictEqual(r.s.chosen, 2);
    assert.deepStrictEqual(filesOf(env.snapshot()), { 'src/calc.js': GOOD, 'test/mul.test.js': MUL_TEST, 'old.txt': 'old\n', 'two.js': '2\n' });
    for (const c of env.ws.listCheckpoints()) assert.strictEqual(env.ws.undo(c.id).ok, true);
    assert.deepStrictEqual(filesOf(env.snapshot()), filesOf(before));
    assert.deepStrictEqual(fs.readdirSync(env.data).filter((n) => n === 'second-try'), []);
  });

  test(`${mode}: attempt 1 wins: not one write into the project`, async () => {
    const env = setup({ useGit });
    let stat;
    const statOf = () => ['src/calc.js', 'test/mul.test.js'].map((f) => fs.statSync(path.join(env.dir, f)).mtimeMs);
    const r = await two(env, async (t) => { await t.write('src/calc.js', GOOD); stat = statOf(); }, writes(['src/calc.js', 'broken(\n'], ['test/mul.test.js', '1\n']));
    assert.strictEqual(r.s.chosen, 1);
    assert.deepStrictEqual(statOf(), stat);
  });
}

test('git: a change of the owner between the first attempt and the copy skips the second one and names the file', async () => {
  const env = setup({ useGit: true });
  const r = await two(env, async (t) => {
    await t.write('src/calc.js', GOOD);
    setImmediate(() => env.put('src/calc.js', 'OWNER\n'));
  }, nothing);
  assert.deepStrictEqual(r.s, { signal: ['step-limit'], ran: false, skipped: 'owner-changed' });
  assert.strictEqual(r.seeds.length, 1);
  assert.ok(r.done.content.includes('src/calc.js'), r.done.content);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), 'OWNER\n');
});

test('skipped: a touched file the copy does not hold, a project over the limit, a swarm copy in use', async () => {
  let env = setup({ useGit: true, files: { '.gitignore': '*.log\n', 'src/calc.js': CALC, 'a.log': 'old\n' } });
  let r = await two(env, writes(['a.log', 'new\n']), nothing);
  assert.strictEqual(r.s.skipped, 'not-copied');
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'a.log'), 'utf8'), 'new\n');
  env = setup();
  fs.writeFileSync(path.join(env.dir, 'big.bin'), '');
  fs.truncateSync(path.join(env.dir, 'big.bin'), 301 * 1024 * 1024);
  r = await two(env, writes(['src/calc.js', GOOD]), nothing);
  assert.deepStrictEqual(r.s, { signal: ['step-limit'], ran: false, skipped: 'too_big' });
  assert.strictEqual(r.seeds.length, 1);
  env = setup();
  r = await two(env, async (t) => { await t.write('src/calc.js', GOOD); env.ws.setRootOverride(env.dir); }, nothing);
  assert.strictEqual(r.s.skipped, 'swarm');
  assert.strictEqual(env.ws.rootOverride(), env.dir); // not ours to clear
});

test('git: a file of attempt 2 that the copy cannot carry (ignored) keeps the whole of it out', async () => {
  const env = setup({ useGit: true, files: { '.gitignore': '*.log\n', 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST } });
  const r = await two(env, nothing, writes(['src/calc.js', GOOD], ['run.log', 'x\n']));
  assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'not-carried']);
  assert.strictEqual(fs.readFileSync(path.join(env.dir, 'src/calc.js'), 'utf8'), CALC);
  assert.ok(r.done.content.includes('run.log'), r.done.content);
});

test('AGENTS.md and CLAUDE.md that git ignores are in the copy; missing ones do not matter', async () => {
  const env = setup({ useGit: true, files: { '.gitignore': 'AGENTS.md\nCLAUDE.md\n', 'src/calc.js': CALC, 'AGENTS.md': 'rule A\n', 'CLAUDE.md': 'rule C\n' } });
  let seen;
  await two(env, nothing, async () => { seen = env.snapshot(env.ws.root()); });
  assert.deepStrictEqual([seen['AGENTS.md'], seen['CLAUDE.md']], ['rule A\n', 'rule C\n']);
});

// ---- the second attempt changes files with commands (ws_run): the whole copy is compared with its start ----

const runShell = (cmd, cwd) => new Promise((resolve) => {
  const [head, ...args] = String(cmd).split(' ');
  if (head !== 'node') { resolve({ ok: false, output: `not run: ${cmd}` }); return; }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  execFile(process.execPath, args, { cwd, env, timeout: 60000 }, (err, out, errOut) => resolve({ ok: !err, output: `${out}${errOut}` }));
});

/** setup() with allowShell and real node commands. */
const shellSetup = (opts = {}) => setup({ ...opts, settings: { allowShell: true, ...(opts.settings || {}) }, run: runShell });
/** The second attempt writes [code] as a script outside the project's files (.hub-do.js) and runs it with ws_run. */
const script = async (env, code) => {
  fs.writeFileSync(path.join(env.ws.root(), '.hub-do.js'), `const fs = require('fs');\n${code}`);
  const r = await env.ws.execute('ws_run', { command: 'node .hub-do.js' });
  assert.strictEqual(r.ok, true, r.result);
};
const put = (p, c) => `fs.mkdirSync(require('path').dirname(${JSON.stringify(p)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(p)}, ${JSON.stringify(c)});\n`;

for (const useGit of [false, true]) {
  const mode = useGit ? 'git' : 'no git';
  const files = () => ({ 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST, 'old.txt': 'old\n', ...(useGit ? { '.gitignore': '*.log\ngen/\n' } : {}) });

  test(`${mode}: what the second attempt changed with a command is chosen and carried as a whole`, async () => {
    const env = shellSetup({ useGit, files: files() });
    const before = env.snapshot();
    const r = await two(env, nothing, async () => {
      await script(env, `${put('src/calc.js', GOOD)}${put('made/by/script.js', 'm\n')}fs.rmSync('old.txt');\n`);
    });
    assert.deepStrictEqual([r.s.chosen, r.s.why], [2, 'no-changes']);
    const want = { ...filesOf(before), 'src/calc.js': GOOD, 'made/by/script.js': 'm\n' };
    delete want['old.txt'];
    assert.deepStrictEqual(filesOf(env.snapshot()), want);
    for (const c of env.ws.listCheckpoints()) assert.strictEqual(env.ws.undo(c.id).ok, true);
    assert.deepStrictEqual(filesOf(env.snapshot()), filesOf(before));
  });

  test(`${mode}: caches and service files of a command are not carried and make no test green`, async () => {
    const needs = "const test = require('node:test');\nconst assert = require('assert');\nconst fs = require('fs');\ntest('t', () => assert.ok(fs.existsSync('target/flag') && fs.existsSync('.cache/flag')));\n";
    const env = shellSetup({ useGit, files: { ...files(), 'test/flag.test.js': needs } });
    const before = env.snapshot();
    const r = await two(env, writes(['src/calc.js', GOOD]), async () => {
      const code = ['target/flag', '.cache/flag', 'node_modules/x/i.js', '__pycache__/a.pyc', 'x.pyc', 'build/out.js', 'coverage/c.json']
        .map((p) => put(p, '1\n')).join('');
      await script(env, `${code}${put('src/calc.js', `${GOOD}// 2\n// 3\n`)}`);
    });
    assert.deepStrictEqual([r.s.chosen, r.s.why, r.s.scores[2].visible], [1, 'diff', false]);
    assert.deepStrictEqual(filesOf(env.snapshot()), { ...filesOf(before), 'src/calc.js': GOOD });
  });

  test(`${mode}: the owner's file at a path a command of the second attempt wrote is not overwritten`, async () => {
    const env = shellSetup({ useGit, files: files() });
    const r = await two(env, nothing, async () => {
      await script(env, `${put('src/calc.js', GOOD)}${put('new.js', 'agent\n')}`);
      env.put('src/calc.js', 'OWNER\n');
      env.put('new.js', 'OWNER NEW\n');
    });
    assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'owner-changed']);
    assert.strictEqual(env.snapshot()['src/calc.js'], 'OWNER\n');
    assert.strictEqual(env.snapshot()['new.js'], 'OWNER NEW\n');
    const chosen = r.events.find((e) => e.phase === 'chosen');
    assert.deepStrictEqual(chosen.files, ['new.js', 'src/calc.js']);
    assert.strictEqual(fs.readFileSync(path.join(chosen.dir, 'src/calc.js'), 'utf8'), GOOD);
  });

  test(`${mode}: a link made by a command cannot be carried: attempt 1 stays`, { skip: process.platform === 'win32' }, async () => {
    const env = shellSetup({ useGit, files: files() });
    const before = env.snapshot();
    const r = await two(env, nothing, async () => {
      await script(env, `${put('src/calc.js', GOOD)}fs.symlinkSync('src/calc.js', 'alias.js');\n`);
    });
    assert.deepStrictEqual([r.s.chosen, r.s.why], [1, 'not-carried']);
    assert.deepStrictEqual(filesOf(env.snapshot()), filesOf(before));
  });
}

test('git: what a command writes into an ignored folder is not carried and the rest is', async () => {
  const env = shellSetup({ useGit: true, files: { '.gitignore': '*.log\ngen/\n', 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST } });
  const r = await two(env, nothing, async () => { await script(env, `${put('src/calc.js', GOOD)}${put('gen/a.js', 'g\n')}${put('run.log', 'x\n')}`); });
  assert.strictEqual(r.s.chosen, 2);
  assert.deepStrictEqual([env.snapshot()['src/calc.js'], fs.existsSync(path.join(env.dir, 'gen')), fs.existsSync(path.join(env.dir, 'run.log'))], [GOOD, false, false]);
});

// ---- the undo buttons of the cards: the winner's work, the loser's are named in the event ----

const undoCards = (env, ids) => { for (const id of [...ids].reverse()) assert.strictEqual(env.ws.undo(id).ok, true, id); };
const droppedOf = (r) => r.events.find((e) => e.phase === 'chosen').dropped;

test('cards: after attempt 2 wins, undoing its cards gives the files from before the task', async () => {
  const env = setup({ files: { 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST, 'old.txt': 'old\n' } });
  const before = env.snapshot();
  const r = await two(env, writes(['src/calc.js', 'exports.mul = () => 0;\n']), async (t) => {
    await t.write('src/calc.js', `${CALC}// step\n`);
    await t.write('src/calc.js', GOOD);
    await t.write('two.js', '2\n');
    await t.del('old.txt');
  });
  assert.strictEqual(r.s.chosen, 2);
  assert.deepStrictEqual(droppedOf(r), r.made[1]);
  undoCards(env, r.made[2]);
  assert.deepStrictEqual(filesOf(env.snapshot()), filesOf(before));
});

test('cards: what only commands of the winner changed can still be taken back', async () => {
  const env = shellSetup({ files: { 'src/calc.js': CALC, 'test/mul.test.js': MUL_TEST, 'a.txt': 'a\n' } });
  const before = env.snapshot();
  // a.txt is edited by a tool in attempt 1 and by a command in attempt 2
  const r = await two(env, writes(['a.txt', 'one\n'], ['src/calc.js', 'exports.mul = () => 0;\n']), async () => { await script(env, `${put('src/calc.js', GOOD)}${put('a.txt', 'two\n')}`); });
  assert.strictEqual(r.s.chosen, 2);
  assert.strictEqual(env.ids().length, 2);
  for (const c of env.ws.listCheckpoints()) assert.strictEqual(env.ws.undo(c.id).ok, true);
  assert.deepStrictEqual(filesOf(env.snapshot()), filesOf(before));
});

test('cards: a loser, a version that is not carried and a failed choice drop the cards of attempt 2', async () => {
  let env = setup();
  let r = await two(env, writes(['src/calc.js', GOOD]), writes(['src/calc.js', 'broken(\n']));
  assert.deepStrictEqual([r.s.chosen, droppedOf(r)], [1, r.made[2]]);
  undoCards(env, r.made[1]);
  assert.strictEqual(env.snapshot()['src/calc.js'], CALC);

  env = setup();
  r = await two(env, nothing, async (t) => { await t.write('src/calc.js', GOOD); env.put('src/calc.js', 'OWNER\n'); });
  assert.deepStrictEqual([r.s.why, droppedOf(r)], ['owner-changed', r.made[2]]);

  env = setup();
  r = await two(env, writes(['src/calc.js', `${GOOD}// 1\n`]), writes(['src/calc.js', GOOD]), { workspace: { ...env.ws, run: async () => { throw new Error('tests crashed'); } } });
  assert.deepStrictEqual([r.s.why, droppedOf(r)], ['error', r.made[2]]);
});

test('signalOf: a run stopped by a dead server gives no signal, even with red tests', () => {
  assert.deepStrictEqual(signalOf({ testsReturned: true, testsOk: false, stop: 'server' }), []);
  assert.deepStrictEqual(signalOf({ testsReturned: true, testsOk: false, stop: 'server', violations: 1 }), []);
});

test('the second try setting is off by default', () => {
  assert.strictEqual(defaults().agentSecondTry, false);
});
