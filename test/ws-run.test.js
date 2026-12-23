const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createWorkspace } = require('../src/main/workspace');
const { defaults, normalize } = require('../src/main/settings');
const runcmd = require('../src/main/runcmd');
const { dirLink, FILE_LINKS } = require('./links');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-'));

function setup(over = {}, deps = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'src'));
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, allowShell: true, ...over };
  const ws = createWorkspace({ getSettings: () => settings, deps, checkpointDir: path.join(tmp(), 'cp') });
  return { ws, dir, settings };
}

/** Fake runner for deps.runArgv: records the call and answers ok. */
function fakeRun(calls, answer = { ok: true, code: 0, output: 'ok', timedOut: false }) {
  return async (args) => {
    calls.push(args);
    return answer;
  };
}

test('parseCommand splits words and removes quotes', () => {
  assert.deepStrictEqual(runcmd.parseCommand('npm test').argv, ['npm', 'test']);
  assert.deepStrictEqual(runcmd.parseCommand('node -e "console.log(1)"').argv, ['node', '-e', 'console.log(1)']);
  assert.deepStrictEqual(runcmd.parseCommand("echo 'a  b' c").argv, ['echo', 'a  b', 'c']);
  assert.deepStrictEqual(runcmd.parseCommand('git commit -m ""').argv, ['git', 'commit', '-m', '']);
  assert.deepStrictEqual(runcmd.parseCommand('node -e "a | b && c"').argv, ['node', '-e', 'a | b && c']);
});

test('parseCommand refuses shell operators outside quotes, and empty input', () => {
  for (const bad of ['npm test | cat', 'npm test && rm x', 'npm test; rm x', 'cat < a', 'cat a > b', 'echo `x`', 'echo $(x)', 'echo (x)', 'npm test\nrm x']) {
    assert.deepStrictEqual(runcmd.parseCommand(bad), { error: 'shell operators are not allowed' }, bad);
  }
  assert.ok(runcmd.parseCommand('').error);
  assert.ok(runcmd.parseCommand('   ').error);
  assert.ok(runcmd.parseCommand('node -e "open').error);
});

test('isAllowed matches whole leading words of the allowlist', () => {
  const list = runcmd.DEFAULT_ALLOWLIST;
  assert.strictEqual(runcmd.isAllowed(['git', 'status'], list), true);
  assert.strictEqual(runcmd.isAllowed(['git', 'add', '-A'], list), true);
  assert.strictEqual(runcmd.isAllowed(['GIT', 'status'], list), true);
  assert.strictEqual(runcmd.isAllowed(['npm', 'test', '--', 'x'], list), true);
  assert.strictEqual(runcmd.isAllowed(['git', 'push'], list), false);
  assert.strictEqual(runcmd.isAllowed(['git'], list), false);
  assert.strictEqual(runcmd.isAllowed(['npm', 'install'], list), false);
  assert.strictEqual(runcmd.isAllowed(['gitstatus'], list), false);
  assert.strictEqual(runcmd.isAllowed([], list), false);
});

test('cwdInside keeps the folder inside the root and refuses ".." and links out', () => {
  const root = tmp();
  const outside = tmp();
  fs.mkdirSync(path.join(root, 'sub'));
  dirLink(outside, path.join(root, 'link'));
  assert.strictEqual(runcmd.cwdInside(root, ''), fs.realpathSync(root));
  assert.strictEqual(runcmd.cwdInside(root, 'sub'), fs.realpathSync(path.join(root, 'sub')));
  fs.mkdirSync(root + '-sib');
  assert.strictEqual(runcmd.cwdInside(root, '../' + path.basename(root) + '-sib'), null);
  assert.strictEqual(runcmd.cwdInside(root, '..'), null);
  assert.strictEqual(runcmd.cwdInside(root, outside), null);
  assert.strictEqual(runcmd.cwdInside(root, 'link'), null);
  assert.strictEqual(runcmd.cwdInside(root, 'missing'), null);
});

test('ws_run is off when the shell switch is off, and is not offered to the model', async () => {
  const calls = [];
  const { ws } = setup({ allowShell: false }, { runArgv: fakeRun(calls) });
  const r = await ws.run('ws_run', { command: 'npm test' });
  assert.deepStrictEqual(r, { ok: false, result: 'running commands is off in the protection settings' });
  assert.strictEqual(calls.length, 0);
  assert.ok(!ws.tools().some((t) => t.function.name === 'ws_run'));
  const on = setup({ allowShell: true }).ws;
  assert.ok(on.tools().some((t) => t.function.name === 'ws_run'));
});

test('an allowlisted command runs without asking', async () => {
  const calls = [];
  let asked = 0;
  const { ws, dir } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async () => { asked++; return false; } });
  const r = await ws.run('ws_run', { command: 'npm test' });
  assert.strictEqual(asked, 0);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.result, 'exit code 0\nok');
  assert.deepStrictEqual(calls[0].argv, ['npm', 'test']);
  assert.strictEqual(calls[0].cwd, fs.realpathSync(dir));
});

test('a command that is not allowlisted asks first; a refusal stops it', async () => {
  const calls = [];
  const asked = [];
  const { ws } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async (title, detail) => { asked.push([title, detail]); return false; } });
  const r = await ws.run('ws_run', { command: 'git push origin main' });
  assert.deepStrictEqual(r, { ok: false, denied: true, result: 'the person did not allow this command' });
  assert.deepStrictEqual(asked, [['The agent wants to run a command. Allow?', 'git push origin main']]);
  assert.strictEqual(calls.length, 0);
});

test('a command that is not allowlisted runs after the person allows it', async () => {
  const calls = [];
  const { ws } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async () => true });
  const r = await ws.run('ws_run', { command: 'git push origin main' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(calls[0].argv, ['git', 'push', 'origin', 'main']);
});

test('without a confirmation window a command that is not allowlisted is refused', async () => {
  const calls = [];
  const { ws } = setup({}, { runArgv: fakeRun(calls) });
  const r = await ws.run('ws_run', { command: 'make build' });
  assert.strictEqual(r.denied, true);
  assert.strictEqual(calls.length, 0);
});

test('the allowlist comes from the settings when it is set', async () => {
  const calls = [];
  let asked = 0;
  const { ws } = setup({ wsRunAllowlist: 'make' }, { runArgv: fakeRun(calls), confirmEdit: async () => { asked++; return false; } });
  assert.strictEqual((await ws.run('ws_run', { command: 'make build' })).ok, true);
  assert.strictEqual(asked, 0);
  assert.strictEqual((await ws.run('ws_run', { command: 'npm test' })).denied, true);
});

test('a cwd outside the project folder is refused, and operators are refused before anything runs', async () => {
  const calls = [];
  const { ws } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async () => true });
  assert.deepStrictEqual(await ws.run('ws_run', { command: 'npm test', cwd: '../..' }), { ok: false, result: 'cwd is outside the project folder' });
  assert.deepStrictEqual(await ws.run('ws_run', { command: 'npm test; rm -rf src' }), { ok: false, result: 'shell operators are not allowed' });
  assert.strictEqual(calls.length, 0);
});

test('ws_run really runs node and returns the exit code and the output', async () => {
  const { ws } = setup({ wsRunAllowlist: 'node' });
  const r = await ws.run('ws_run', { command: 'node -e "console.log(1)"' });
  assert.strictEqual(r.ok, true);
  assert.match(r.result, /^exit code 0\n1/);
});

test('a command that runs too long is stopped and reported as timed out', async () => {
  const r = await runcmd.runArgv({ argv: [process.execPath, '-e', 'setTimeout(()=>{},60000)'], cwd: os.tmpdir(), timeoutSec: 1 });
  assert.strictEqual(r.timedOut, true);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(runcmd.formatOutput(r), 'timed out after 1 s');
});

test('the output of a command is kept as its tail and cut for the model', async () => {
  const r = await runcmd.runArgv({ argv: [process.execPath, '-e', 'process.stdout.write("a".repeat(30000)+"END")'], cwd: os.tmpdir(), timeoutSec: 20 });
  assert.strictEqual(r.ok, true);
  assert.ok(r.output.length <= 20000);
  assert.ok(r.output.endsWith('END'));
  const text = runcmd.formatOutput({ ok: true, code: 0, output: 'b'.repeat(10000) + 'END', timedOut: false });
  assert.ok(text.startsWith('exit code 0\n[...truncated, showing the last 6000 characters]\n'));
  assert.ok(text.endsWith('END'));
  assert.strictEqual(text.split('\n')[2].length, 6000);
});

/** Fake child for runArgv: closes at once with code 0 and records the spawn call. */
function recordingSpawn(calls) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => {};
    c.pid = 1;
    setImmediate(() => c.emit('close', 0));
    return c;
  };
}

test('on Windows dir and npm run through cmd.exe with /d /s /c', async () => {
  const calls = [];
  const spawnFn = recordingSpawn(calls);
  await runcmd.runArgv({ argv: ['dir'], cwd: os.tmpdir(), platform: 'win32', spawnFn });
  await runcmd.runArgv({ argv: ['npm', 'test'], cwd: os.tmpdir(), platform: 'win32', spawnFn });
  assert.strictEqual(calls[0].cmd, 'cmd.exe');
  assert.deepStrictEqual(calls[0].args, ['/d', '/s', '/c', 'dir']);
  assert.strictEqual(calls[1].cmd, 'cmd.exe');
  assert.deepStrictEqual(calls[1].args, ['/d', '/s', '/c', 'npm.cmd test']);
  assert.strictEqual(calls[1].opts.shell, false);
  assert.strictEqual(calls[1].opts.windowsVerbatimArguments, true);
});

test('buildWinCmd wraps arguments with spaces and refuses cmd.exe characters', () => {
  assert.deepStrictEqual(runcmd.buildWinCmd(['npm', 'run', 'build all']), { file: 'cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd run "build all"'] });
  assert.deepStrictEqual(runcmd.buildWinCmd(['dir', 'a b', '']), { file: 'cmd.exe', args: ['/d', '/s', '/c', 'dir "a b" ""'] });
  assert.deepStrictEqual(runcmd.buildWinCmd(['npx', 'x']), { file: 'cmd.exe', args: ['/d', '/s', '/c', 'npx.cmd x'] });
  for (const bad of ['a&b', 'a|b', 'a<b', 'a>b', 'a^b', 'a%b', 'a!b', 'a(b', 'a)b', 'a"b']) {
    assert.deepStrictEqual(runcmd.buildWinCmd(['npm', 'run', bad]), { error: 'argument has characters that are not allowed for .cmd commands' }, bad);
  }
});

test('on Windows a refused .cmd argument is an error and nothing is spawned', async () => {
  const calls = [];
  const r = await runcmd.runArgv({ argv: ['npm', 'run', 'a&calc'], cwd: os.tmpdir(), platform: 'win32', spawnFn: recordingSpawn(calls) });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.output, 'argument has characters that are not allowed for .cmd commands');
  assert.strictEqual(calls.length, 0);
});

test('on Windows a plain program is started directly, not through cmd.exe', async () => {
  const calls = [];
  await runcmd.runArgv({ argv: ['git', 'status'], cwd: os.tmpdir(), platform: 'win32', spawnFn: recordingSpawn(calls) });
  assert.strictEqual(calls[0].cmd, 'git');
  assert.deepStrictEqual(calls[0].args, ['status']);
});

test('a timed out command takes its child processes down too (Linux)', { skip: process.platform === 'win32' }, async () => {
  const script = `const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)']);console.log(c.pid);setTimeout(()=>{},60000);`;
  const r = await runcmd.runArgv({ argv: [process.execPath, '-e', script], cwd: os.tmpdir(), timeoutSec: 1 });
  assert.strictEqual(r.timedOut, true);
  const pid = Number(/(\d+)/.exec(r.output)[1]);
  let dead = false;
  for (let i = 0; i < 10 && !dead; i++) {
    await new Promise((res) => setTimeout(res, 50));
    try { process.kill(pid, 0); } catch (e) { dead = e.code === 'ESRCH'; }
  }
  assert.ok(dead, 'the grandchild is gone');
});

test('the run-all switch skips the question for commands not on the list, and only that', async () => {
  const calls = [];
  let asked = 0;
  const { ws } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async () => { asked++; return false; } });
  assert.strictEqual(ws.runAll(), false);
  assert.strictEqual(ws.setRunAll(true), true);
  assert.strictEqual(ws.runAll(), true);
  const r = await ws.run('ws_run', { command: 'git push origin main' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(asked, 0);
  assert.deepStrictEqual(calls[0].argv, ['git', 'push', 'origin', 'main']);
  // parsing, cwd check and the operator refusal still apply
  assert.deepStrictEqual(await ws.run('ws_run', { command: 'git push; rm -rf src' }), { ok: false, result: 'shell operators are not allowed' });
  assert.deepStrictEqual(await ws.run('ws_run', { command: 'git push', cwd: '../..' }), { ok: false, result: 'cwd is outside the project folder' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(ws.setRunAll(false), false);
  assert.strictEqual((await ws.run('ws_run', { command: 'git push origin main' })).denied, true);
  assert.strictEqual(asked, 1);
});

test('the new settings are accepted and keep their limits', () => {
  const v = normalize({ wsRunAllowlist: 'npm test,git status', wsRunTimeoutSec: 99999, allowShell: true }).values;
  assert.strictEqual(v.wsRunAllowlist, 'npm test,git status');
  assert.strictEqual(v.wsRunTimeoutSec, 1800);
  assert.strictEqual(v.allowShell, true);
  assert.strictEqual(defaults().wsRunTimeoutSec, 120);
  assert.strictEqual(defaults().wsRunAllowlist, runcmd.DEFAULT_ALLOWLIST.join(','));
});

test('isScriptRun: node/python file inside the project, first argument, existing regular file', () => {
  const root = fs.realpathSync(tmp());
  const outside = tmp();
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'a.js'), '');
  fs.writeFileSync(path.join(root, 'sub', 'run.py'), '');
  fs.writeFileSync(path.join(root, 'file.txt'), '');
  fs.writeFileSync(path.join(outside, 'x.js'), '');
  const yes = (argv, cwd = root) => runcmd.isScriptRun(argv, root, cwd);
  assert.strictEqual(yes(['node', 'a.js']), true);
  assert.strictEqual(yes(['NODE', 'a.js']), true);
  assert.strictEqual(yes(['node', 'a.js', '--flag', 'x']), true);
  assert.strictEqual(yes(['python', 'sub/run.py']), true);
  assert.strictEqual(yes(['python3', path.join(root, 'sub', 'run.py')]), true);
  assert.strictEqual(yes(['py', 'run.py'], path.join(root, 'sub')), true);
  assert.strictEqual(yes(['node', 'run.py']), false);
  assert.strictEqual(yes(['node', '-e', 'a.js']), false);
  assert.strictEqual(yes(['node', '--test', 'a.js']), false);
  assert.strictEqual(yes(['node', 'file.txt']), false);
  assert.strictEqual(yes(['node', 'missing.js']), false);
  assert.strictEqual(yes(['node', path.join(outside, 'x.js')]), false);
  assert.strictEqual(yes(['node', '../x.js']), false);
  assert.strictEqual(yes(['npm', 'a.js']), false);
  assert.strictEqual(yes(['node']), false);
  assert.strictEqual(yes(['node', 'a.js'], ''), false);
  assert.strictEqual(runcmd.isScriptRun(['node', 'a.js'], '', root), false);
});

test('isScriptRun: a file link out of the project is refused', { skip: FILE_LINKS }, () => {
  const root = fs.realpathSync(tmp());
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'x.js'), '');
  fs.symlinkSync(path.join(outside, 'x.js'), path.join(root, 'link.js'));
  assert.strictEqual(runcmd.isScriptRun(['node', 'link.js'], root, root), false);
});

test('ws_run runs node/python on a script inside the project without asking', async () => {
  const calls = [];
  let asked = 0;
  const { ws, dir } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async () => { asked++; return false; } });
  fs.writeFileSync(path.join(dir, 'x.js'), '');
  fs.mkdirSync(path.join(dir, 'tool'));
  fs.writeFileSync(path.join(dir, 'tool', 'x.py'), '');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'rel.js'), '');
  assert.strictEqual((await ws.run('ws_run', { command: 'node x.js' })).ok, true);
  assert.strictEqual((await ws.run('ws_run', { command: 'python tool/x.py' })).ok, true);
  const r = await ws.run('ws_run', { command: 'node rel.js', cwd: 'sub' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(asked, 0);
  assert.deepStrictEqual(calls[0].argv, ['node', 'x.js']);
  assert.deepStrictEqual(calls[1].argv, ['python', 'tool/x.py']);
  assert.strictEqual(calls[2].cwd, fs.realpathSync(path.join(dir, 'sub')));
  assert.strictEqual(calls.length, 3);
});

test('ws_run still asks for node -e, python -c, a file outside, a link out, a missing file, a non-script file and a flag before the file', async () => {
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'x.js'), '');
  const calls = [];
  let asked = 0;
  const { ws, dir } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async () => { asked++; return false; } });
  fs.writeFileSync(path.join(dir, 'file.txt'), '');
  fs.writeFileSync(path.join(dir, 'a.js'), '');
  const cmds = [
    'node -e "console.log(1)"',
    'python -c "print(1)"',
    `node ${path.join(outside, 'x.js')}`,
    'node ../x.js',
    'node missing.js',
    'node file.txt',
    'node --test a.js',
  ];
  for (const command of cmds) {
    const r = await ws.run('ws_run', { command });
    assert.strictEqual(r.denied, true, command);
  }
  assert.strictEqual(asked, cmds.length);
  assert.strictEqual(calls.length, 0);
});

test('ws_run asks before a script that is a file link out of the project', { skip: FILE_LINKS }, async () => {
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'x.js'), '');
  const calls = [];
  let asked = 0;
  const { ws, dir } = setup({}, { runArgv: fakeRun(calls), confirmEdit: async () => { asked++; return false; } });
  fs.symlinkSync(path.join(outside, 'x.js'), path.join(dir, 'link.js'));
  assert.strictEqual((await ws.run('ws_run', { command: 'node link.js' })).denied, true);
  assert.strictEqual(asked, 1);
  assert.strictEqual(calls.length, 0);
});
