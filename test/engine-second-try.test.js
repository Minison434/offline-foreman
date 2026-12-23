// the second attempt wired into the agent loop (setting agentSecondTry), over a real workspace and a fake chat.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const audit = require('../src/main/audit');
const { createLessons } = require('../src/main/lessons');

const call = (name, args = {}) => ({ function: { name, arguments: args } });
const C = (...toolCalls) => ({ toolCalls });
const WRITE = (p, content) => call('ws_write', { path: p, content, overwrite: true });
const TEST = call('ws_test');
const ORIG = 'module.exports = {};\n';
const RED = 'module.exports = 1; // RED\n';
const GOOD = 'module.exports = 2;\n';
const RULE = 'lastOf returns the last item of the list.';
const say = (content) => ({ content });
/** Writes [text] to src/list.js on the first step of the attempt, then reports. */
const writer = (text, report) => (n) => (n === 1 ? C(WRITE('src/list.js', text), TEST) : say(report));

const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

/** plans[i](n, req, env) answers agent step n of attempt i+1. The test command is red while src/list.js holds RED. */
function setup({ settings = {}, reviewStatus = () => 'holds', engineOpts = {}, serverFault = null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'second-proj-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'second-data-'));
  put(root, 'docs/rules.md', `# Lists\n${RULE}\n`);
  put(root, 'src/list.js', ORIG);
  const cfg = {
    ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentFallbackModel: '', agentAcceptance: false, agentGate: false,
    agentSelfReview: false, agentStrictReview: false, agentSkillChecklists: false, llamaContextTokens: 32768,
    workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowWorkspaceCommand: true, workspaceTestCommand: 'node --test',
    agentSecondTry: true, agentStopTests: true,
    ...settings,
  };
  const read = () => fs.readFileSync(path.join(root, 'src/list.js'), 'utf8');
  const env = { root, data, cfg, read, confirm: true };
  const workspace = createWorkspace({
    getSettings: () => cfg,
    checkpointDir: path.join(data, 'checkpoints'),
    deps: {
      confirmEdit: async () => env.confirm,
      // the tests run where the attempt works: the second one is in a copy
      runCommand: async (cmd, cwd) => { if (env.delay) await new Promise((r) => setTimeout(r, env.delay)); const bad = fs.readFileSync(path.join(cwd, 'src/list.js'), 'utf8').includes('RED'); return { ok: !bad, output: bad ? env.redOutput || '# fail 1' : '# pass 1' }; },
    },
  });
  let plans = [];
  let events = [];
  let steps = [];
  const eng = createEngine({
    workspace,
    getSettings: () => cfg,
    dataDir: data,
    ...engineOpts,
    chat: async (req) => {
      const sys = String((req.messages && req.messages[0] && req.messages[0].content) || '');
      if (sys.startsWith(audit.REVIEW_SYSTEM)) {
        env.reviews += 1;
        return { content: JSON.stringify({ items: [{ n: 1, status: reviewStatus(env.attempt(), env.reviews), note: 'n' }] }) };
      }
      if (sys.startsWith(audit.AUDIT_SYSTEM)) {
        env.audits += 1;
        return { content: JSON.stringify({ items: [{ rule: RULE, doc_file: 'docs/rules.md', doc_line: 2, quote: RULE, code_file: 'src/list.js', code_line: 1, status: 'violated', note: 'none yet' }] }) };
      }
      const i = env.attempt() - 1;
      steps[i] = (steps[i] || 0) + 1;
      env.requests[i] = env.requests[i] || [];
      env.requests[i].push({ messages: JSON.parse(JSON.stringify(req.messages)), disk: fs.readFileSync(path.join(workspace.root(), 'src/list.js'), 'utf8'), real: read(), dir: workspace.root() });
      if (serverFault && serverFault(env.attempt(), steps[i])) throw new Error('fetch failed'); // the server dies for this step
      const r = await plans[Math.min(i, plans.length - 1)](steps[i], req, env);
      return { content: r.content || '', toolCalls: r.toolCalls || [] };
    },
  });
  env.eng = eng;
  env.ws = workspace;
  env.attempt = () => (events.some((e) => e.type === 'second-try' && e.phase === 'start') ? 2 : 1);
  env.run = async (attemptPlans, { signal, readOnly = false } = {}) => {
    plans = attemptPlans;
    events = [];
    steps = [];
    Object.assign(env, { audits: 0, reviews: 0, requests: [], events });
    const goal = 'Add lastOf to src/list.js.';
    const task = { title: 'Add lastOf', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
    await eng.run(task, (e) => events.push(e), signal, { readOnly });
    env.done = events.find((e) => e.type === 'done');
    env.dones = events.filter((e) => e.type === 'done').length;
    return env;
  };
  return env;
}

const text = (req) => req.messages.map((m) => `${m.role}: ${m.content}`).join('\n');
const phases = (env) => env.events.filter((e) => e.type === 'second-try').map((e) => e.phase);
const stateFiles = (env) => { try { return fs.readdirSync(path.join(env.data, 'runs')).filter((f) => f.startsWith('second-try-')); } catch { return []; } };
/** done.secondTry without the measured attempts. */
const brief = (env) => { const { attempts, ...rest } = env.done.secondTry; return rest; };

test('setting off: one run, no secondTry in done', async () => {
  const env = await setup({ settings: { agentSecondTry: false } }).run([writer(RED, 'R1')]);
  assert.strictEqual(env.done.secondTry, undefined);
  assert.deepStrictEqual(phases(env), []);
  assert.strictEqual(env.read(), RED);
});

// [messages] with the folder [from] written as [to]. In JSON a Windows path has its backslashes doubled, and doubled
// again inside the arguments of a tool call.
function moved(messages, from, to) {
  const once = (p) => JSON.stringify(p).slice(1, -1);
  let json = JSON.stringify(messages);
  for (const form of [(p) => once(once(p)), once]) json = json.split(form(from)).join(form(to));
  return JSON.parse(json);
}

test('read-only run: no second attempt', async () => {
  const env = await setup().run([() => say('R1')], { readOnly: true });
  assert.strictEqual(env.done.secondTry, undefined);
});

test('no signal: one attempt, ran:false', async () => {
  const env = await setup().run([writer(GOOD, 'R1')]);
  assert.deepStrictEqual(brief(env), { signal: [], ran: false });
  assert.strictEqual(env.dones, 1);
  assert.deepStrictEqual(phases(env), []);
});

test('red tests after the return: second attempt from a clean window and the original files, one audit call', async () => {
  const env = await setup({ settings: { agentAudit: true } }).run([writer(RED, 'FIRST-REPORT'), writer(GOOD, 'SECOND-REPORT')]);
  assert.strictEqual(env.audits, 1);
  const [first, second] = [env.requests[0][0], env.requests[1][0]];
  assert.strictEqual(second.disk, ORIG);
  assert.strictEqual(second.real, RED); // the project keeps attempt 1 until a winner is chosen
  assert.notStrictEqual(second.dir, env.root);
  assert.deepStrictEqual(moved(second.messages, second.dir, env.root), first.messages);
  assert.ok(text(second).includes(RULE));
  assert.deepStrictEqual([env.done.secondTry.ran, env.done.secondTry.chosen, env.done.secondTry.why, env.done.secondTry.signal], [true, 2, 'visible', ['tests-red']]);
  assert.strictEqual(env.dones, 1);
  assert.deepStrictEqual(phases(env), ['start', 'chosen']);
  assert.strictEqual(env.read(), GOOD);
  assert.ok(env.done.content.startsWith('SECOND-REPORT'), env.done.content);
  assert.deepStrictEqual(stateFiles(env), []);
});

test('a failed audit is carried over too, without a second call', async () => {
  const env = setup({ settings: { agentAudit: true } });
  put(env.root, 'docs/rules.md', '# Lists\nanother line\n'); // the quote of the audit answer is in no file or task
  await env.run([writer(RED, 'R1'), writer(GOOD, 'R2')]);
  assert.strictEqual(env.audits, 1);
  assert.deepStrictEqual(moved(env.requests[1][0].messages, env.requests[1][0].dir, env.root), env.requests[0][0].messages);
  assert.ok(env.done.problems.some((p) => p.startsWith('audit: ')), JSON.stringify(env.done.problems));
});

test('the step limit is a signal', async () => {
  const notes = (n) => C(call('ws_note', { text: `note ${n}` }));
  const env = await setup({ settings: { agentMaxSteps: 5, agentStopTests: false } }).run([notes, writer(GOOD, 'R2')]);
  assert.deepStrictEqual(env.done.secondTry.signal, ['step-limit']);
  assert.strictEqual(env.done.secondTry.chosen, 2);
});

test('violations left after the last review round are a signal', async () => {
  const env = await setup({ settings: { agentAudit: true, agentAuditRounds: 1 }, reviewStatus: (attempt) => (attempt === 1 ? 'violated' : 'holds') })
    .run([writer(GOOD, 'R1'), writer(GOOD, 'R2')]);
  assert.deepStrictEqual(env.done.secondTry.signal, ['violations']);
  assert.strictEqual(env.done.secondTry.ran, true);
});

test('violations fixed in a later round are no signal', async () => {
  const env = await setup({ settings: { agentAudit: true }, reviewStatus: (attempt, round) => (round === 1 ? 'violated' : 'holds') })
    .run([(n) => (n === 1 ? C(WRITE('src/list.js', GOOD), TEST) : n === 3 ? C(WRITE('src/list.js', `${GOOD}// fix\n`), TEST) : say('R'))]);
  assert.strictEqual(env.reviews, 2);
  assert.deepStrictEqual(brief(env), { signal: [], ran: false });
});

test('ungrounded violations (agentAuditNeedsEvidence) are no signal', async () => {
  const env = await setup({ settings: { agentAudit: true, agentAuditNeedsEvidence: true }, reviewStatus: () => 'violated' })
    .run([writer(GOOD, 'R1')]);
  assert.deepStrictEqual(brief(env), { signal: [], ran: false });
});

test('a change refused by the person: no second attempt', async () => {
  const env = setup({ settings: { confirmWorkspaceEdits: true, agentStopTests: false, agentMaxSteps: 5 } });
  env.confirm = false;
  await env.run([(n) => C(WRITE('src/list.js', `${n}\n`))]);
  // two refusals end the run without a signal
  assert.deepStrictEqual(brief(env), { signal: [], ran: false });
});

test('the owner stops during the second attempt: the better one stays, the run ends as stopped', async () => {
  const stop = new AbortController();
  const env = await setup().run([writer(RED, 'R1'), (n) => {
    if (n === 1) return C(WRITE('src/list.js', GOOD), TEST);
    stop.abort();
    throw new Error('aborted');
  }], { signal: stop.signal });
  assert.strictEqual(env.read(), GOOD);
  assert.strictEqual(env.done, undefined);
  assert.deepStrictEqual(env.events.filter((e) => e.type === 'error').map((e) => e.message), ['cancelled']);
  assert.deepStrictEqual(phases(env), ['start', 'chosen']);
});

for (const [winner, plans, kept, lost] of [
  [2, [writer(RED, 'LOOK-FIRST'), writer(GOOD, 'LOOK-SECOND')], 'LOOK-SECOND', 'LOOK-FIRST'],
  [1, [writer(RED, 'LOOK-FIRST'), (n) => say('LOOK-SECOND')], 'LOOK-FIRST', 'LOOK-SECOND'],
]) {
  test(`the chat session afterwards is the one of the winner (attempt ${winner})`, async () => {
    const env = await setup().run(plans);
    assert.strictEqual(env.done.secondTry.chosen, winner);
    await env.run([() => say('FOLLOW')], { readOnly: true });
    const window = text(env.requests[0][0]);
    assert.ok(window.includes(kept), window);
    assert.ok(!window.includes(lost), window);
  });
}

test('the second attempt gets the earlier session and the lines the owner added, not the first attempt', async () => {
  const env = setup();
  await env.run([writer(GOOD, 'EARLIER-REPORT')]);
  put(env.root, 'src/list.js', ORIG);
  await env.run([(n, req, e) => {
    if (n === 1) { e.eng.inject('OWNER-LINE'); return C(WRITE('src/list.js', RED), TEST); }
    return say('R1');
  }, writer(GOOD, 'R2')]);
  const first = env.requests[0][0].messages;
  const second = env.requests[1][0].messages;
  assert.ok(text(env.requests[1][0]).includes('EARLIER-REPORT'));
  assert.deepStrictEqual(moved(second, env.requests[1][0].dir, env.root).slice(0, first.length), first);
  assert.deepStrictEqual(second.slice(first.length), [{ role: 'user', content: '[Пользователь дописал во время работы]: OWNER-LINE' }]);
});

test('a last run stopped at the time limit is no tests-red signal: no second attempt', async () => {
  const env = await setup({ settings: { testTimeoutSec: 0.05 } }).run([(n, req, e) => {
    e.delay = 0;
    if (n === 1) return C(WRITE('src/list.js', RED), TEST);
    if (n === 2) return say('R1'); // the stop tests are red: sent back
    e.delay = 80; // the next run does not finish in time
    return n === 3 ? C(WRITE('src/list.js', `${RED}// more\n`)) : say('R2');
  }]);
  assert.deepStrictEqual(env.events.filter((x) => x.type === 'stop-tests').map((x) => [x.returned, Boolean(x.timedOut)]), [[true, false], [false, true]]);
  assert.deepStrictEqual(phases(env), []);
  assert.deepStrictEqual(env.done.secondTry.signal, []);
});

// lessons (agentProjectMemory): only the kept attempt writes and removes them
const MEMORY_ON = { agentProjectMemory: true, agentMaxSteps: 5, agentStopTests: false };
/** Writes [code], runs the tests, then notes until the step budget ends. */
const stopsWith = (code) => (n) => (n === 1 ? C(WRITE('src/list.js', code), TEST) : C(call('ws_note', { text: `note ${n}` })));
const lessonsOf = (env) => createLessons({ dataDir: env.data, root: env.root });
const lessonEvents = (env) => env.events.filter((e) => e.type === 'lessons');

test('lessons: the first attempt lost, its lesson is not in the file', async () => {
  const env = setup({ settings: MEMORY_ON });
  env.redOutput = 'TypeError: x is not a function';
  await env.run([stopsWith(RED), writer(GOOD, 'R2')]);
  assert.strictEqual(env.done.secondTry.chosen, 2);
  assert.deepStrictEqual(lessonsOf(env).list(), []);
  assert.deepStrictEqual(lessonEvents(env), []);
});

const READ = call('ws_read', { path: 'src/list.js' });
for (const [loser, plans] of [
  [1, [(n) => (n === 1 ? C(READ, WRITE('src/list.js', RED), TEST) : say('R1')), writer(GOOD, 'R2')]],
  [2, [writer(RED, 'R1'), (n) => (n === 1 ? C(READ) : say('R2'))]],
]) {
  test(`lessons: the losing attempt ${loser} does not remove an earlier lesson`, async () => {
    const env = setup({ settings: { agentProjectMemory: true } });
    const old = { key: 'fail:ws_read:src/list.js', text: 'ws_read kept failing on src/list.js' };
    lessonsOf(env).add([old]);
    await env.run(plans);
    assert.strictEqual(env.done.secondTry.chosen, 3 - loser);
    assert.deepStrictEqual(lessonsOf(env).list().map((l) => l.key), [old.key]);
    assert.deepStrictEqual(lessonEvents(env), []);
  });
}

test('lessons: the first attempt is kept, its lessons are written once, the event before done', async () => {
  const env = setup({ settings: MEMORY_ON });
  env.redOutput = 'TypeError: x is not a function';
  await env.run([stopsWith(RED), () => say('R2')]);
  assert.strictEqual(env.done.secondTry.chosen, 1);
  assert.deepStrictEqual(lessonsOf(env).list().map((l) => l.count), [1]);
  assert.strictEqual(lessonEvents(env).length, 1);
  assert.ok(env.events.indexOf(lessonEvents(env)[0]) < env.events.indexOf(env.done));
});

test('lessons: no signal, the single attempt writes its lesson drop before done', async () => {
  const env = setup({ settings: { agentProjectMemory: true } });
  lessonsOf(env).add([{ key: 'fail:ws_read:src/list.js', text: 'ws_read kept failing on src/list.js' }]);
  await env.run([(n) => (n === 1 ? C(READ, WRITE('src/list.js', GOOD), TEST) : say('R1'))]);
  assert.deepStrictEqual(lessonsOf(env).list(), []);
  assert.strictEqual(lessonEvents(env).length, 1);
  assert.ok(env.events.indexOf(lessonEvents(env)[0]) < env.events.indexOf(env.done));
});

// .localhub/rules.md: ws_remember writes past the checkpoints
const REMEMBER = (fact) => call('ws_remember', { text: fact });
const RULES = '.localhub/rules.md';
const rulesOf = (env, root = env.root) => { try { return fs.readFileSync(path.join(root, RULES), 'utf8'); } catch { return null; } };
const OWNER_RULES = '# Project rules\n\n- OWNER-RULE\n';
/** Remembers [fact], writes [code] and reports; [seen] gets the rules as they are on the first step. */
const remembers = (fact, code, seen = []) => (n, req, env) => {
  if (n === 1) {
    seen.push(rulesOf(env, env.ws.root()));
    return C(REMEMBER(fact), ...(code ? [WRITE('src/list.js', code), TEST] : []));
  }
  return say('R');
};

for (const before of [null, OWNER_RULES]) {
  test(`rules.md (${before ? 'existing' : 'none'} before): the second attempt does not see the first fact, the winner's stays`, async () => {
    const env = setup();
    if (before) put(env.root, RULES, before);
    const seen = [];
    await env.run([remembers('FIRST-FACT', RED), remembers('SECOND-FACT', GOOD, seen)]);
    assert.strictEqual(env.done.secondTry.chosen, 2);
    assert.deepStrictEqual(seen, [before]);
    assert.ok(rulesOf(env).includes('SECOND-FACT'));
    assert.ok(!rulesOf(env).includes('FIRST-FACT'), rulesOf(env));
    assert.strictEqual(rulesOf(env).includes('OWNER-RULE'), Boolean(before));
  });
}

test('rules.md: the first attempt wins, the second fact is gone and does not count as a change', async () => {
  const env = setup();
  await env.run([remembers('FIRST-FACT', RED), remembers('SECOND-FACT')]);
  assert.strictEqual(env.done.secondTry.chosen, 1);
  assert.strictEqual(env.done.secondTry.why, 'no-changes');
  assert.ok(rulesOf(env).includes('FIRST-FACT'));
  assert.ok(!rulesOf(env).includes('SECOND-FACT'), rulesOf(env));
});

test('rules.md: only the loser remembered, the folder it made is removed', async () => {
  const env = setup();
  await env.run([remembers('FIRST-FACT', RED), writer(GOOD, 'R2')]);
  assert.strictEqual(env.done.secondTry.chosen, 2);
  assert.strictEqual(fs.existsSync(path.join(env.root, '.localhub')), false);
});

test('rules.md: an empty .localhub from before the task stays', async () => {
  const env = setup();
  fs.mkdirSync(path.join(env.root, '.localhub'));
  await env.run([remembers('FIRST-FACT', RED), writer(GOOD, 'R2')]);
  assert.strictEqual(rulesOf(env), null);
  assert.strictEqual(fs.existsSync(path.join(env.root, '.localhub')), true);
});

test('rules.md: the second attempt broke off with an error of choosing, the first bytes come back', async () => {
  const env = setup();
  const lost = (n, req, e) => {
    if (n === 1) return C(REMEMBER('SECOND-FACT'), WRITE('src/other.js', GOOD));
    // the project grew past the limit of a copy: there is no fresh one to choose in
    fs.writeFileSync(path.join(e.root, 'big.bin'), '');
    fs.truncateSync(path.join(e.root, 'big.bin'), 301 * 1024 * 1024);
    return say('R2');
  };
  await env.run([remembers('FIRST-FACT', RED), lost]);
  assert.deepStrictEqual([env.done.secondTry.chosen, env.done.secondTry.why], [1, 'error']);
  assert.ok(rulesOf(env).includes('FIRST-FACT'));
  assert.ok(!rulesOf(env).includes('SECOND-FACT'), rulesOf(env));
});

// ws_write on rules.md has a checkpoint: the common mechanism, with ws_remember of either attempt on top
const EDIT_RULES = WRITE(RULES, '# Project rules\n\n- BY-WRITE\n');
for (const [name, first, second, chosen, has, hasNot] of [
  ['first writes it, second wins', [REMEMBER('FIRST-FACT'), EDIT_RULES], [REMEMBER('SECOND-FACT')], 2, ['OWNER-RULE', 'SECOND-FACT'], ['BY-WRITE', 'FIRST-FACT']],
  ['second writes it, first wins', [REMEMBER('FIRST-FACT')], [EDIT_RULES], 1, ['OWNER-RULE', 'FIRST-FACT'], ['BY-WRITE']],
  ['remember then write, the writer wins', [], [REMEMBER('SECOND-FACT'), EDIT_RULES], 2, ['BY-WRITE'], ['SECOND-FACT']],
  ['remember then write, the writer loses', [], [REMEMBER('SECOND-FACT'), EDIT_RULES], 1, ['OWNER-RULE'], ['SECOND-FACT', 'BY-WRITE']],
]) {
  test(`rules.md: ${name}`, async () => {
    const env = setup();
    put(env.root, RULES, OWNER_RULES);
    const seen = [];
    const firstWins = chosen === 1;
    await env.run([
      (n) => (n === 1 ? C(...first, WRITE('src/list.js', RED), TEST) : say('R1')),
      (n, req, e) => {
        if (n !== 1) return say('R2');
        seen.push(rulesOf(e, e.ws.root()));
        // as red as the first and a bigger diff: the first is kept
        return C(...second, WRITE('src/list.js', firstWins ? `${RED}// more\n// more\n` : GOOD), TEST);
      },
    ]);
    assert.strictEqual(env.done.secondTry.chosen, chosen);
    assert.deepStrictEqual(seen, [OWNER_RULES]);
    for (const x of has) assert.ok(rulesOf(env).includes(x), rulesOf(env));
    for (const x of hasNot) assert.ok(!rulesOf(env).includes(x), rulesOf(env));
  });
}

test('nothing of the copy in the session and the report; the next turn continues the session', async () => {
  const env = setup();
  await env.run([writer(RED, 'R1'), (n, req, e) => (n === 1 ? C(WRITE('src/list.js', GOOD), TEST) : say(`SECOND in ${e.requests[1][0].dir}`))]);
  const copy = env.requests[1][0].dir;
  assert.strictEqual(env.done.secondTry.chosen, 2);
  assert.ok(env.done.content.includes(`SECOND in ${env.root}`), env.done.content);
  assert.ok(!JSON.stringify(env.events.filter((x) => x.type !== 'second-try')).includes(copy));
  assert.deepStrictEqual(env.done.secondTry.attempts.map((a) => [a.steps, a.edits]), [[3, ['src/list.js']], [2, ['src/list.js']]]);
  assert.deepStrictEqual(env.done.edits, ['src/list.js']);
  await env.run([() => say('FOLLOW')], { readOnly: true });
  const window = text(env.requests[0][0]);
  assert.ok(window.includes('SECOND in'), window);
  assert.ok(!window.includes(copy), window);
});

test('lessons of a kept second attempt go to the real project', async () => {
  const env = setup({ settings: MEMORY_ON });
  env.redOutput = 'TypeError: x is not a function';
  await env.run([stopsWith(`${RED}// a\n// b\n`), stopsWith(RED)]);
  assert.strictEqual(env.done.secondTry.chosen, 2);
  assert.deepStrictEqual(lessonsOf(env).list().map((l) => l.count), [1]);
  assert.strictEqual(fs.readdirSync(path.join(env.data, 'lessons')).length, 1);
});

for (const second of [true, false]) {
  test(`a carry a dead process left is put back before an agent task and named (second try ${second ? 'on' : 'off'})`, async () => {
    const env = setup({ settings: { agentSecondTry: second } });
    // the journal of a carry that was cut off: src/left.js holds what was carried
    const key = require('crypto').createHash('sha1').update(env.root).digest('hex').slice(0, 16);
    const dir = path.join(env.data, 'backup', key, 'dead-1');
    fs.mkdirSync(path.join(dir, 'f'), { recursive: true });
    put(env.root, 'src/left.js', 'carried\n');
    fs.writeFileSync(path.join(dir, 'f', '0'), 'before\n');
    const sha = (x) => require('crypto').createHash('sha256').update(x).digest('hex');
    fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ root: env.root, applyId: 'dead-1', pid: 999999999, createdAt: 1, state: 'applying', dirs: [], ops: [{ rel: 'src/left.js', before: sha('before\n'), after: sha('carried\n'), file: 0, mode: 0o644 }] }));
    await env.run([writer(GOOD, 'R1')]);
    assert.strictEqual(fs.readFileSync(path.join(env.root, 'src/left.js'), 'utf8'), 'before\n');
    const event = env.events.find((e) => e.type === 'carry-recovered');
    assert.ok(event && event.text.includes('src/left.js'), JSON.stringify(event));
    assert.ok(env.done.content.includes(event.text), env.done.content);
  });
}

test('rules that git ignores are in the system message of the second attempt as in the first', async () => {
  const env = setup();
  const git = (...a) => require('child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: env.root, stdio: 'pipe' });
  put(env.root, '.gitignore', 'AGENTS.md\n');
  put(env.root, 'AGENTS.md', 'Always name the helper lastOf. IGNORED-RULE\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  await env.run([writer(RED, 'R1'), writer(GOOD, 'R2')]);
  const [first, second] = [env.requests[0][0], env.requests[1][0]];
  assert.ok(first.messages[0].content.includes('IGNORED-RULE'));
  assert.strictEqual(second.messages[0].content.split(second.dir).join(env.root), first.messages[0].content);
});

test('red tests, then the server dies: no second attempt, the report is the first attempt\'s', async () => {
  let ensures = 0;
  const env = await setup({
    engineOpts: { retryDelays: [5, 5, 5], ensureServer: async () => { ensures += 1; } },
    serverFault: (attempt, n) => attempt === 1 && n >= 3,
  }).run([writer(RED, 'FIRST-REPORT')]);
  assert.deepStrictEqual(brief(env), { signal: [], ran: false });
  assert.deepStrictEqual(phases(env), []);
  assert.strictEqual(env.dones, 1);
  assert.strictEqual(env.read(), RED);
  assert.strictEqual(env.requests[1], undefined, 'no request of a second attempt');
});
