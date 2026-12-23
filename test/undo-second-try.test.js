'use strict';
// «откати» after a run with a second attempt (secondtry.js: the second attempt works in a copy of the project, a winning one
// is carried into it): the project is byte for byte as before the request. Real engine, journal and workspace over a fake
// chat; no checkpoint is removed by hand.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { createJournal } = require('../src/main/journal');
const { defaults } = require('../src/main/settings');

const call = (name, args = {}) => ({ function: { name, arguments: args } });
const C = (...toolCalls) => ({ toolCalls });
const W = (p, content) => call('ws_write', { path: p, content, overwrite: true });
const TEST = call('ws_test');
const say = (content) => ({ content });
/** One step with all the writes and a test run, then the report. */
const writer = (...writes) => (n) => (n === 1 ? C(...writes.map(([p, c]) => W(p, c)), TEST) : say('report'));

const ORIG = 'module.exports = {};\n';
const PREV = 'module.exports = 0;\n';
const RED = 'module.exports = 1; // RED\n';
const RED_BIG = `${RED}// more\n// more\n// more\n`;
const GOOD = 'module.exports = 2;\n';
const CP1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0d, 0x0a]); // not UTF-8

const put = (root, rel, data) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), data); };

/** Every file of the project: {path: bytes in hex}. */
function snap(root, dir = '', out = {}) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) snap(root, rel, out);
    else out[rel] = fs.readFileSync(path.join(root, rel)).toString('hex');
  }
  return out;
}

function setup(t, { restart = false, settings = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'us-root-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'us-data-'));
  t.after(() => { for (const d of [root, data]) fs.rmSync(d, { recursive: true, force: true }); });
  const cfg = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main-model', agentFallbackModel: '', agentAcceptance: false,
    agentGate: false, agentSelfReview: false, agentStrictReview: false, agentSkillChecklists: false, llamaContextTokens: 32768,
    workspaceFolder: root, allowedFolders: [root], allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false,
    allowWorkspaceCommand: true, workspaceTestCommand: 'node --test', agentSecondTry: true, agentStopTests: true,
    swarmEnabled: true, // «откати» is taken only with it (undo-order.test.js); the runs below go through the project agent, not the swarm
    ...settings,
  };
  put(root, 'src/list.js', ORIG);
  put(root, 'src/keep.js', 'const keep = 1;\r\n// no newline at the end');
  const env = { root, data };
  let plans = [];
  let events = [];
  let steps = [];
  const attempt = () => (events.some((e) => e.type === 'second-try' && e.phase === 'start') ? 2 : 1);
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys.startsWith(AGENT_SYSTEM)) {
      const i = attempt() - 1;
      steps[i] = (steps[i] || 0) + 1;
      const r = await plans[Math.min(i, plans.length - 1)](steps[i], env);
      if (i === 1) env.secondDir = env.workspace.root();
      return { content: r.content || '', toolCalls: r.toolCalls || [] };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  env.boot = () => {
    env.journal = createJournal(path.join(data, 'journal.json'));
    env.workspace = createWorkspace({
      getSettings: () => cfg,
      checkpointDir: path.join(data, 'checkpoints'),
      deps: {
        confirmEdit: async () => true,
        // the tests run where the attempt works: the second one is in a copy
        runCommand: async (cmd, cwd) => {
          const bad = fs.readFileSync(path.join(cwd, 'src/list.js'), 'utf8').includes('RED');
          return { ok: !bad, output: bad ? '# fail 1' : '# pass 1' };
        },
      },
    });
    env.eng = createEngine({ workspace: env.workspace, journal: env.journal, getSettings: () => cfg, dataDir: data, chat });
  };
  env.boot();
  /** A request of the person and the run of the project agent. */
  env.request = async (tag, attemptPlans, signal) => {
    const q = await env.eng.send(`что делает этот проект? ${tag}`);
    assert.equal(q.error, undefined, q.error);
    plans = attemptPlans;
    events = [];
    steps = [];
    const goal = `${tag}: change src/list.js.`;
    const task = { title: tag, role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
    env.secondDir = undefined;
    await env.eng.run(task, (e) => events.push(e), signal);
    if (env.secondDir) assert.notEqual(env.secondDir, root); // the real path: a copy of the project
    return events.find((e) => e.type === 'done');
  };
  env.undo = async () => {
    if (restart) env.boot();
    const r = await env.eng.send('откати');
    assert.equal(r.swarm && r.swarm.path, 'undo', r.reply || r.error);
    return r.reply;
  };
  env.events = () => events;
  return env;
}

/** broke: the second attempt writes and then the model call fails; stop: the owner stops the run there. */
const broke = (...writes) => (n) => {
  if (n === 1) return C(...writes.map(([p, c]) => W(p, c)), TEST);
  throw new Error('model is gone');
};

const L = 'src/list.js';
const EX = 'src/new/extra.js';
const LEG = 'docs/legacy.txt';

// [name, first attempt, second attempt, kept attempt]
const CASES = [
  ['the first attempt is kept, the second changed nothing', writer([L, RED]), () => say('nothing'), 1],
  ['both edit one file, the first is kept', writer([L, RED]), writer([L, RED_BIG]), 1],
  ['both edit one file, the second is kept', writer([L, RED_BIG]), writer([L, GOOD]), 2],
  ['the second passes through the text of the first and is dropped', writer([L, RED]), writer([L, RED], [L, RED_BIG]), 1],
  ['the first writes twice and is kept', writer([L, RED_BIG], [L, RED]), writer([L, `${RED_BIG}//\n`]), 1],
  ['the first writes twice and is dropped', writer([L, RED_BIG], [L, RED]), writer([L, GOOD]), 2],
  ['the second creates a new file and is kept', writer([L, RED]), writer([L, GOOD], [EX, 'x\n']), 2],
  ['the second creates a new file and is dropped', writer([L, RED]), writer([L, RED_BIG], [EX, 'x\n']), 1],
  ['the first creates a new file and is kept', writer([L, RED], [EX, 'x\n']), writer([L, RED_BIG], [EX, 'y\ny\ny\n']), 1],
  ['both create the new file, the second is kept', writer([L, RED], [EX, 'x\n']), writer([L, GOOD], [EX, 'y\n']), 2],
  ['the first creates a new file and is dropped', writer([L, RED], [EX, 'x\n']), writer([L, GOOD]), 2],
  ['each attempt has a file of its own, the second is kept', writer([L, RED], [EX, 'x\n']), writer([L, GOOD], ['src/other.js', 'y\n']), 2],
  ['the second broke off and is dropped', writer([L, RED]), broke([L, RED_BIG], [EX, 'x\n']), 1],
  ['the second broke off and is kept', writer([L, RED]), broke([L, GOOD], [EX, 'x\n']), 2],
  ['not UTF-8 file: both edit, the first is kept', writer([L, RED], [LEG, 'one\n']), writer([L, RED_BIG], [LEG, 'two\ntwo\n']), 1],
  ['not UTF-8 file: both edit, the second is kept', writer([L, RED], [LEG, 'one\n']), writer([L, GOOD], [LEG, 'two\n']), 2],
  ['not UTF-8 file: only the dropped first attempt edits it', writer([L, RED], [LEG, 'one\n']), writer([L, GOOD]), 2],
  ['not UTF-8 file: only the dropped second attempt edits it', writer([L, RED]), writer([L, RED_BIG], [LEG, 'two\n']), 1],
];

/** The previous request, the request with two attempts, then «откати» twice: exactly the two earlier states. */
async function twoBack(env, run, expected = (s1) => s1) {
  put(env.root, LEG, CP1251);
  const s0 = snap(env.root);
  await env.request('первая', [writer([L, PREV], ['docs/prev.md', 'prev\n'])]);
  const s1 = snap(env.root);
  assert.notDeepEqual(s1, s0);
  await run();
  assert.notDeepEqual(snap(env.root), s1);
  let reply = await env.undo();
  assert.match(reply, /^Откатываю правки агента по запросу «[^»]*вторая/, reply);
  assert.doesNotMatch(reply, /перенос/, reply);
  assert.deepEqual(snap(env.root), expected(s1), reply);
  reply = await env.undo();
  assert.match(reply, /^Откатываю правки агента по запросу «[^»]*первая/, reply);
  assert.deepEqual(snap(env.root), expected(s0), reply);
  reply = await env.undo().catch(() => ''); // nothing is left: nothing moves
  assert.deepEqual(snap(env.root), expected(s0), reply);
}

for (const restart of [false, true]) {
  const mode = restart ? ' (restart before every «откати»)' : '';
  for (const [name, first, second, kept] of CASES) {
    test(`${name}${mode}`, async (t) => {
      const env = setup(t, { restart });
      await twoBack(env, async () => {
        const done = await env.request('вторая', [first, second]);
        assert.deepEqual([done.secondTry.ran, done.secondTry.chosen], [true, kept], JSON.stringify(done.secondTry));
      });
    });
  }

  test(`the owner stops during the second attempt${mode}`, async (t) => {
    const env = setup(t, { restart });
    await twoBack(env, async () => {
      const stop = new AbortController();
      await env.request('вторая', [writer([L, RED]), (n) => {
        if (n === 1) return C(W(L, GOOD), W(EX, 'x\n'), TEST);
        stop.abort();
        throw new Error('aborted');
      }], stop.signal);
      assert.deepEqual(env.events().filter((e) => e.type === 'second-try').map((e) => e.phase), ['start', 'chosen']);
    });
  });
}

for (const restart of [false, true]) {
  const mode = restart ? ' (restart before every «откати»)' : '';
  const run = call('ws_run', { command: 'node gen.js' });
  /** The second attempt writes gen.js and runs it for real, in its copy; then [after] and the tests. */
  const scripted = (code, ...after) => (n) => (n === 1 ? C(W('gen.js', `const fs = require('fs');\n${code}`), run, ...after, TEST) : say('report'));
  const js = (p, text) => `fs.mkdirSync(require('path').dirname('${p}'), { recursive: true }); fs.writeFileSync('${p}', ${JSON.stringify(text)});\n`;
  /** twoBack where the second attempt is kept; [check] looks at the project before the undo. */
  const keptSecond = (env, attempts, check = () => {}) => twoBack(env, async () => {
    const done = await env.request('вторая', attempts);
    assert.deepEqual([done.secondTry.ran, done.secondTry.chosen], [true, 2], JSON.stringify(done.secondTry));
    assert.equal(fs.readFileSync(path.join(env.root, L), 'utf8'), GOOD);
    check();
  });

  test(`files a command of the kept second attempt created, changed and deleted go back${mode}`, async (t) => {
    const env = setup(t, { restart, settings: { allowShell: true } });
    await keptSecond(env, [writer([L, RED]), scripted(`${js(L, GOOD)}${js(EX, 'x\n')}${js(LEG, 'two\n')}fs.rmSync('src/keep.js');\n`)], () => {
      assert.equal(fs.readFileSync(path.join(env.root, EX), 'utf8'), 'x\n');
      assert.equal(fs.existsSync(path.join(env.root, 'src/keep.js')), false);
      assert.equal(fs.readFileSync(path.join(env.root, LEG), 'utf8'), 'two\n');
    });
  });

  test(`a file a command changed and the edit tool wrote after it goes back whole${mode}`, async (t) => {
    const env = setup(t, { restart, settings: { allowShell: true } });
    await keptSecond(env, [writer([L, RED]), scripted(`${js(L, RED_BIG)}${js('src/keep.js', 'by the script\n')}`, W(L, GOOD), W('src/keep.js', 'by the tool\n'))]);
  });

  test(`rules.md remembered and then written by the losing first attempt goes back${mode}`, async (t) => {
    const env = setup(t, { restart });
    put(env.root, '.localhub/rules.md', '- OWNER-RULE\n');
    await keptSecond(env, [
      (n) => (n === 1 ? C(call('ws_remember', { text: 'FIRST-FACT' }), W('.localhub/rules.md', '- FIRST\n'), W(L, RED), TEST) : say('R1')),
      writer([L, GOOD]),
    ]);
  });
}

for (const restart of [false, true]) {
  const mode = restart ? ' (restart before every «откати»)' : '';

  test(`the first attempt changed nothing, the second is kept${mode}`, async (t) => {
    const env = setup(t, { restart, settings: { agentMaxSteps: 5, agentStopTests: false } });
    await twoBack(env, async () => {
      const notes = (n) => C(call('ws_note', { text: `note ${n}` })); // the step limit is the signal
      const done = await env.request('вторая', [notes, writer([L, GOOD], [EX, 'x\n'])]);
      assert.deepEqual([done.secondTry.signal, done.secondTry.chosen], [['step-limit'], 2], JSON.stringify(done.secondTry));
    });
  });

  test(`the second attempt is not carried over an owner's edit: the first one is undone, the edit stays${mode}`, async (t) => {
    const env = setup(t, { restart });
    const OWNER = 'owner\n';
    await twoBack(env, async () => {
      const done = await env.request('вторая', [writer([L, RED]), (n, e) => {
        if (n !== 1) return say('R2');
        put(e.root, EX, OWNER); // the owner makes the file the second attempt is about to add
        return C(W(L, GOOD), W(EX, 'x\n'), TEST);
      }]);
      assert.deepEqual([done.secondTry.chosen, done.secondTry.why], [1, 'owner-changed'], JSON.stringify(done.secondTry));
    }, (s) => ({ ...s, [EX]: Buffer.from(OWNER).toString('hex') }));
  });

  test(`rules.md remembered by the losing first attempt and written by the winner goes back too${mode}`, async (t) => {
    const env = setup(t, { restart });
    const RULES = '.localhub/rules.md';
    put(env.root, RULES, '- OWNER-RULE\n');
    await twoBack(env, async () => {
      const done = await env.request('вторая', [
        (n) => (n === 1 ? C(call('ws_remember', { text: 'FIRST-FACT' }), W(L, RED), TEST) : say('R1')),
        writer([RULES, '- BY-WRITE\n'], [L, GOOD]),
      ]);
      assert.equal(done.secondTry.chosen, 2, JSON.stringify(done.secondTry));
    });
  });
}
