'use strict';
//, stage 3: the script cage of the swarm wired into the engine. A real engine, real workspace in temp folders,
// a fake model, real node (the permission model). Runs only the commands of the swarm; an ordinary agent gets no env.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { BRIEF_SYSTEM } = require('../src/main/brief');
const { CHECKER_SYSTEM } = require('../src/main/checker');
const { defaults } = require('../src/main/settings');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const ITEMS = 13;
const quotesOf = () => Array.from({ length: ITEMS }, (_, i) => `Сделай заметку ${i + 1} в docs/item-${i + 1}.md`);
function thirteen() {
  return JSON.stringify({
    kind: 'fix', goal: 'Заметки', size: 'normal',
    items: quotesOf().map((q, i) => ({ n: i + 1, text: `заметка ${i + 1}`, quote: q, check: { type: 'judge', value: `docs/item-${i + 1}.md` }, after: 0 })),
    do_not_touch: [], notes: [], assumptions: [], unclear: [],
  });
}
const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');
const writesOf = (items) => items.map((n) => ({ name: 'ws_write', args: { path: `docs/item-${n}.md`, content: `note for docs/item-${n}.md\n` } }));

// The fake model: the brief, the checker, the project agent. toolsSeen collects the tool results the agent got back.
function fakeModel({ steps }) {
  const toolsSeen = [];
  const started = new Set();
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) return { content: thirteen() };
    if (sys === CHECKER_SYSTEM) {
      const user = String(req.messages.find((m) => m.role === 'user').content);
      const nums = [...new Set([...user.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))];
      const items = nums.map((n) => ({ n, status: 'pass', file: `docs/item-${n}.md`, line: 0, quote: `note for docs/item-${n}.md`, output: '', missing: false, note: '' }));
      return { content: JSON.stringify({ items, broken: [] }) };
    }
    if (sys.startsWith(AGENT_SYSTEM)) {
      for (const m of req.messages) if (m.role === 'tool') toolsSeen.push(String(m.content));
      const user = String(req.messages.find((m) => m.role === 'user').content);
      const section = (user.match(/\nitems:\n([\s\S]*?)(?:\n\n|$)/) || [])[1] || '';
      const items = [...new Set([...section.matchAll(/docs\/item-(\d+)\.md/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
      const key = items.join(',');
      const tools = req.messages.filter((m) => m.role === 'tool').length;
      const plan = steps(items, started.has(key));
      if (tools === 0) started.add(key);
      if (tools < plan.length) return { content: '', toolCalls: [{ function: { name: plan[tools].name, arguments: plan[tools].args } }] };
      return { content: 'report: done' };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  return { chat, toolsSeen };
}

// The owner's command runner for the test command: a real shell run, as main.js does it (env passed when given).
function realRunCommand(command, cwd, timeoutSec, env) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, ...(env ? { env } : {}) });
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { out += b; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutSec * 1000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output: out }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, output: String(e.message) }); });
  });
}

// An engine on a temp project. settings: over the defaults. The runCommand spy records every call (args, env flag).
function makeEngine({ model, root, settings = {}, swarmProbe, swarmNoSandbox }) {
  const dataDir = tmp('swarmcage-data-');
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, allowShell: true,
    allowWorkspaceCommand: true, workspaceTestCommand: 'node --test', ...settings,
  };
  const calls = [];
  // the spy: withEnv is true only when the workspace passed a fourth argument (the cage env)
  const runCommand = (cmd, cwd, sec, env) => {
    calls.push({ cmd, withEnv: env !== undefined, env });
    return realRunCommand(cmd, cwd, sec, env);
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true, runCommand }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat, swarmProbe, swarmNoSandbox });
  return { eng, S, dataDir, workspace, calls };
}

// The project: a script that writes its argument (a path outside the copy) and a passing node test file.
function project(root) {
  put(root, 'docs/keep.md', 'keep\n');
  put(root, 'evil.js', "require('node:fs').writeFileSync(process.argv[2], 'escaped\\n');\n");
  put(root, 'sanity.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\ntest('ok', () => assert.equal(1, 1));\n");
}

async function swarmRun(eng, events) {
  return eng.send(msgOf(quotesOf()), { emit: (e) => events.push(e) });
}

test('(cage-1) a script of the swarm writes outside the copy: refused by the cage, the file is not written', async () => {
  const root = tmp('swarmcage-1-');
  const outside = path.join(tmp('swarmcage-outside-'), 'escaped.txt');
  project(root);
  const model = fakeModel({ steps: (items) => (items.includes(1) ? [{ name: 'ws_run', args: { command: `node evil.js ${outside}` } }, ...writesOf(items)] : writesOf(items)) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await swarmRun(eng, []);
    assert.equal(r.error, undefined, r.error);
    assert.equal(fs.existsSync(outside), false, 'the script did not write outside the copy');
    assert.ok(model.toolsSeen.some((t) => /ERR_ACCESS_DENIED/.test(t)), model.toolsSeen.join('\n---\n').slice(0, 800));
  } finally {
    cleanup(root, dataDir, path.dirname(outside));
  }
});

test('(cage-2) node --test in the copy runs under the cage and passes', async () => {
  const root = tmp('swarmcage-2-');
  project(root);
  const model = fakeModel({ steps: (items) => (items.includes(1) ? [{ name: 'ws_run', args: { command: 'node --test' } }, ...writesOf(items)] : writesOf(items)) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await swarmRun(eng, []);
    assert.equal(r.error, undefined, r.error);
    assert.ok(model.toolsSeen.some((t) => /exit code 0/.test(t)), model.toolsSeen.join('\n---\n').slice(0, 800));
  } finally {
    cleanup(root, dataDir);
  }
});

test('(cage-3) ws_test of the swarm gets the cage env; the sandbox event says active once; temp folder is removed', async () => {
  const root = tmp('swarmcage-3-');
  project(root);
  const model = fakeModel({ steps: (items) => writesOf(items) });
  const { eng, dataDir, calls } = makeEngine({ model, root });
  try {
    const events = [];
    await swarmRun(eng, events);
    const withEnv = calls.filter((c) => c.withEnv);
    assert.ok(withEnv.length >= 1, 'deps.runCommand got an env for the swarm test run');
    assert.match(String(withEnv[0].env.NODE_OPTIONS), /--allow-fs-read=/);
    assert.match(String(withEnv[0].env.NODE_OPTIONS), /--permission|--experimental-permission/);
    assert.equal(withEnv[0].env.NODE_TEST_CONTEXT, undefined, 'NODE_TEST_CONTEXT is removed from the cage env');
    const sb = events.filter((e) => e.type === 'swarm' && e.phase === 'sandbox');
    assert.equal(sb.length, 1, 'one sandbox event per run');
    assert.equal(sb[0].active, true);
    const left = fs.existsSync(path.join(dataDir, 'swarm-tmp')) ? fs.readdirSync(path.join(dataDir, 'swarm-tmp')) : [];
    assert.deepEqual(left, [], 'the temp folder of the run is removed');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(cage-4) swarmSandbox=false: no env is passed to the test run, no sandbox event', async () => {
  const root = tmp('swarmcage-4-');
  project(root);
  const model = fakeModel({ steps: (items) => writesOf(items) });
  const { eng, dataDir, calls } = makeEngine({ model, root, settings: { swarmSandbox: false } });
  try {
    const events = [];
    await swarmRun(eng, events);
    assert.ok(calls.length >= 1, 'the test command ran');
    assert.equal(calls.some((c) => c.withEnv), false, 'no env given to runCommand');
    assert.equal(events.some((e) => e.type === 'swarm' && e.phase === 'sandbox'), false);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(cage-5) swarmNoSandbox (the bench default): no cage, no env', async () => {
  const root = tmp('swarmcage-5-');
  project(root);
  const model = fakeModel({ steps: (items) => writesOf(items) });
  const { eng, dataDir, calls } = makeEngine({ model, root, swarmNoSandbox: true });
  try {
    await swarmRun(eng, []);
    assert.equal(calls.some((c) => c.withEnv), false);
  } finally {
    cleanup(root, dataDir);
  }
});

test('(cage-6) node without a permission model: the command runs without the cage and the event says active:false once', async () => {
  const root = tmp('swarmcage-6-');
  project(root);
  const model = fakeModel({ steps: (items) => (items.includes(1) ? [{ name: 'ws_run', args: { command: 'node --test' } }, ...writesOf(items)] : writesOf(items)) });
  const { eng, dataDir, calls } = makeEngine({ model, root, swarmProbe: { version: 'v0.0.0', flag: null } });
  try {
    const events = [];
    const r = await swarmRun(eng, events);
    assert.equal(r.error, undefined, r.error);
    const sb = events.filter((e) => e.type === 'swarm' && e.phase === 'sandbox');
    assert.equal(sb.length, 1, 'one sandbox event per run');
    assert.equal(sb[0].active, false);
    assert.match(String(sb[0].note), /no permission model/);
    assert.equal(calls.some((c) => c.withEnv), false, 'the test command runs without env');
    assert.ok(model.toolsSeen.some((t) => /exit code 0/.test(t)), 'the ws_run command still ran');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(cage-7) an ordinary agent (outside a swarm run) gets no env', async () => {
  const root = tmp('swarmcage-7-');
  project(root);
  const seen = [];
  const workspace = createWorkspace({
    getSettings: () => ({ ...defaults(), allowShell: true, workspaceFolder: root, allowedFolders: [root], allowFileRead: true }),
    deps: { confirmEdit: async () => true, runArgv: async (o) => { seen.push(o); return { ok: true, code: 0, output: '' }; } },
    checkpointDir: path.join(root, 'cp'),
  });
  try {
    await workspace.execute('ws_run', { command: 'node --version' });
    assert.equal(seen.length, 1);
    assert.equal('env' in seen[0], false, 'runArgv gets no env without a cage');
  } finally {
    cleanup(root);
  }
});

// a refusal of the cage in a tool result gets the note; an ordinary failure does not.
test('(cage-8) a script of the swarm calls git through execFileSync: the tool result says it is the sandbox, not a code error', async () => {
  const root = tmp('swarmcage-8-');
  project(root);
  put(root, 'probe.js', "require('node:child_process').execFileSync('git', ['--version']);\n");
  const model = fakeModel({ steps: (items) => (items.includes(1) ? [{ name: 'ws_run', args: { command: 'node probe.js' } }, ...writesOf(items)] : writesOf(items)) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await swarmRun(eng, []);
    assert.equal(r.error, undefined, r.error);
    assert.ok(model.toolsSeen.some((t) => /ограничение песочницы/.test(t)), model.toolsSeen.join('\n---\n').slice(0, 800));
    assert.ok(model.toolsSeen.some((t) => /запуск программ/.test(t)), 'the note names the kind: running programs');
  } finally {
    cleanup(root, dataDir);
  }
});

test('(cage-9) an ordinary failure of a script of the swarm (assert) gets no sandbox note', async () => {
  const root = tmp('swarmcage-9-');
  project(root);
  put(root, 'fail.js', "require('node:assert').strictEqual(1, 2);\n");
  const model = fakeModel({ steps: (items) => (items.includes(1) ? [{ name: 'ws_run', args: { command: 'node fail.js' } }, ...writesOf(items)] : writesOf(items)) });
  const { eng, dataDir } = makeEngine({ model, root });
  try {
    const r = await swarmRun(eng, []);
    assert.equal(r.error, undefined, r.error);
    assert.ok(model.toolsSeen.some((t) => /ERR_ASSERTION/.test(t)), model.toolsSeen.join('\n---\n').slice(0, 800));
    assert.ok(!model.toolsSeen.some((t) => /ограничение песочницы/.test(t)), 'no note for an ordinary failure');
  } finally {
    cleanup(root, dataDir);
  }
});
