// Tests for the swarm cage (src/main/swarmcage.js). Real runs of node in this machine; the "NOT closed" tests
// describe the actual behaviour (witnesses), they are not a promise of safety. Portable to Windows: no sh/printf
// commands in the node checks; the shell checks use echo with redirection, which cmd and sh both understand.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { probeNode, cage, resetProbeCache, explain } = require('../src/main/swarmcage');

const made = []; // temp folders to remove after the run
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const NODE = process.execPath;
const WIN = process.platform === 'win32';
const RUN_TIMEOUT = 120000;

/** A NODE_OPTIONS token as cage() writes it: quoted only when it has a space, a double quote or a backslash. */
const opt = (t) => (/[\s"\\]/.test(t) ? '"' + t.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"' : t);

/** True when the NODE_OPTIONS value has this exact token (not a part of another token). */
const tokOf = (no, raw) => (String(no).match(/"(?:[^"\\]|\\.)*"|\S+/g) || []).includes(raw);

/** The install folder of an exe, as nodeInstallDir counts it: dirname of dirname, on Windows dirname (node.exe is there). */
const installOf = (exe) => (WIN ? path.dirname(exe) : path.dirname(path.dirname(exe)));

/**
 * A work folder, a temp folder and a "home" folder next to them (outside the cage). Everything is made by mkdtempSync
 * under os.tmpdir(); names contain a space and Cyrillic to check the quoting.
 */
function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmcage-')));
  made.push(base);
  const work = path.join(base, 'проект work');
  const tmp = path.join(base, 'tmp здесь');
  const home = path.join(base, 'home снаружи');
  for (const d of [work, tmp, home]) fs.mkdirSync(d, { recursive: true });
  const env = cage({ command: 'node script.js', workDir: work, tmpDir: tmp }).env;
  return { base, work, tmp, home, env };
}

/** Runs a shell command line in the work folder with the given env. */
function sh(command, cwd, env, timeout = RUN_TIMEOUT) {
  return spawnSync(command, { shell: true, cwd, env: clean(env), encoding: 'utf8', timeout, windowsHide: true });
}

/**
 * Drops NODE_TEST_CONTEXT: when this suite itself runs under node --test, the inner runner would report as a child
 * (exit code 0 on failures). The real swarm does not run under node --test, so the cage does not touch this.
 */
function clean(env) {
  const e = { ...env };
  delete e.NODE_TEST_CONTEXT;
  return e;
}

/** Runs node with a script file written into the work folder. */
function runScript(paths, code, args = []) {
  fs.writeFileSync(path.join(paths.work, 'script.js'), code);
  return sh(`node script.js ${args.join(' ')}`.trim(), paths.work, paths.env);
}

/** Cage env for a command (the command decides whether child processes are allowed). */
function envFor(paths, command) {
  return cage({ command, workDir: paths.work, tmpDir: paths.tmp }).env;
}

const probeOk = { version: 'v22.23.2', flag: '--permission' };

// 1. Probing ----------------------------------------------------------------------------------------------------------

test('probeNode: real node gives its version and a permission flag', () => {
  resetProbeCache();
  const r = probeNode('node');
  assert.match(r.version, /^v\d+\./);
  assert.strictEqual(r.flag, '--permission');
});

test('probeNode: real node gives its own execPath (node -p process.execPath)', () => {
  resetProbeCache();
  assert.strictEqual(probeNode(NODE).execPath, NODE);
});

test('probeNode: execPath comes from the -p run of the same exe, through the same spawnFn', () => {
  resetProbeCache();
  const calls = [];
  const spawnFn = (exe, args) => {
    calls.push([exe, args]);
    if (args[0] === '--version') return { status: 0, stdout: 'v22.0.0\n' };
    if (args[0] === '-p') return { status: 0, stdout: '/opt/electron-app/electron\n' };
    return { status: 0, stdout: '' };
  };
  const r = probeNode('fake-electron', { spawnFn });
  assert.strictEqual(r.execPath, '/opt/electron-app/electron');
  assert.deepStrictEqual(calls.find((c) => c[1][0] === '-p'), ['fake-electron', ['-p', 'process.execPath']]);
});

test('probeNode: a failed -p run gives execPath null', () => {
  resetProbeCache();
  const spawnFn = (exe, args) => (args[0] === '--version' ? { status: 0, stdout: 'v22.0.0\n' } : { status: 1, stdout: '/x/y' });
  assert.deepStrictEqual(probeNode('fake-no-p', { spawnFn }), { version: 'v22.0.0', flag: null, execPath: null });
});

test('probeNode: falls back to --experimental-permission when only that one starts', () => {
  resetProbeCache();
  const calls = [];
  const spawnFn = (exe, args) => {
    calls.push(args[0]);
    if (args[0] === '--version') return { status: 0, stdout: 'v20.1.0\n' };
    return { status: args[0] === '--experimental-permission' ? 0 : 9, stdout: '' };
  };
  const r = probeNode('fake-exp-node', { spawnFn });
  assert.deepStrictEqual(r, { version: 'v20.1.0', flag: '--experimental-permission', execPath: null });
  assert.deepStrictEqual(calls, ['--version', '--permission', '--experimental-permission', '-p']);
});

test('probeNode: no permission flag gives flag null and keeps the version', () => {
  resetProbeCache();
  const spawnFn = (exe, args) => ({ status: args[0] === '--version' ? 0 : 9, stdout: 'v18.0.0\n' });
  assert.deepStrictEqual(probeNode('fake-old-node', { spawnFn }), { version: 'v18.0.0', flag: null, execPath: null });
});

test('probeNode: exe that does not exist gives nulls', () => {
  resetProbeCache();
  assert.deepStrictEqual(probeNode(path.join(os.tmpdir(), 'no-such-node-binary-xyz')), { version: null, flag: null, execPath: null });
});

test('probeNode: result is cached by exe, a second spawnFn is not called', () => {
  resetProbeCache();
  const first = probeNode('cached-exe', { spawnFn: () => ({ status: 0, stdout: 'v22.0.0\n' }) });
  let called = false;
  const second = probeNode('cached-exe', { spawnFn: () => { called = true; return { status: 9, stdout: '' }; } });
  assert.strictEqual(called, false);
  assert.deepStrictEqual(second, first);
});

// 2. cage() without a permission model -----------------------------------------------------------------------------

test('cage: node without the permission model gives active:false and the same env', () => {
  const env = { PATH: '/usr/bin', NODE_OPTIONS: '--max-old-space-size=256' };
  const r = cage({ command: 'node script.js', workDir: os.tmpdir(), tmpDir: os.tmpdir(), env, probe: { version: 'v18.0.0', flag: null } });
  assert.strictEqual(r.active, false);
  assert.strictEqual(r.env, env);
  assert.strictEqual(r.env.NODE_OPTIONS, '--max-old-space-size=256');
  assert.match(r.note, /v18\.0\.0/);
});

test('cage: node not found gives active:false with a note', () => {
  const env = { PATH: '' };
  const r = cage({ command: 'node x.js', workDir: os.tmpdir(), tmpDir: os.tmpdir(), env, probe: { version: null, flag: null } });
  assert.strictEqual(r.active, false);
  assert.strictEqual(r.env, env);
  assert.ok(r.note.length > 0);
});

// 2b. cage() reads the install folder of the node that runs the commands ----------------------------------------------

test('cage: the install folder read is the one of probe.execPath, not of process.execPath', () => {
  const paths = setup();
  const otherExe = path.resolve(path.sep, 'opt', 'fake-node-app', 'bin', 'node');
  const r = cage({ command: 'node script.js', workDir: paths.work, tmpDir: paths.tmp, env: {}, probe: { version: 'v22.0.0', flag: '--permission', execPath: otherExe } });
  assert.strictEqual(r.active, true);
  const ownInstall = installOf(fs.realpathSync(NODE));
  const expectedInstall = installOf(otherExe);
  assert.ok(tokOf(r.env.NODE_OPTIONS, opt('--allow-fs-read=' + expectedInstall)), r.env.NODE_OPTIONS);
  if (ownInstall !== expectedInstall) assert.ok(!tokOf(r.env.NODE_OPTIONS, opt('--allow-fs-read=' + ownInstall)), 'process.execPath folder is not read');
});

test('cage: no probe.execPath gives the install folder of process.execPath (as before)', () => {
  const paths = setup();
  const r = cage({ command: 'node script.js', workDir: paths.work, tmpDir: paths.tmp, env: {}, probe: { version: 'v22.0.0', flag: '--permission' } });
  const ownInstall = installOf(fs.realpathSync(NODE));
  assert.ok(tokOf(r.env.NODE_OPTIONS, opt('--allow-fs-read=' + ownInstall)), r.env.NODE_OPTIONS);
});

// 3. cage() env content --------------------------------------------------------------------------------------------

test('cage: env has NODE_OPTIONS with the flag, reads, writes; temp and npm variables; input env untouched', () => {
  const paths = setup();
  const input = { PATH: '/usr/bin', NODE_OPTIONS: '--max-old-space-size=256' };
  const snapshot = JSON.stringify(input);
  const r = cage({ command: 'node script.js', workDir: paths.work, tmpDir: paths.tmp, readExtra: [paths.home], env: input, probe: probeOk });
  assert.strictEqual(r.active, true);
  assert.strictEqual(JSON.stringify(input), snapshot);
  const no = r.env.NODE_OPTIONS;
  assert.ok(no.startsWith('--max-old-space-size=256 '), 'existing NODE_OPTIONS kept');
  assert.ok(/(^| )--permission( |$)/.test(no), 'the flag is bare');
  assert.ok(tokOf(no, opt('--allow-fs-read=' + paths.work)));
  assert.ok(tokOf(no, opt('--allow-fs-read=' + paths.tmp)));
  assert.ok(tokOf(no, opt('--allow-fs-read=' + paths.home)), 'readExtra is readable');
  assert.ok(tokOf(no, opt('--allow-fs-write=' + paths.work)));
  assert.ok(tokOf(no, opt('--allow-fs-write=' + paths.tmp)));
  assert.ok(!tokOf(no, opt('--allow-fs-write=' + paths.home)), 'readExtra is not writable');
  assert.ok(!/(^| )--allow-child-process( |$)/.test(no), 'node script.js gets no child processes');
  assert.ok(!/(^| )--allow-worker( |$)/.test(no));
  assert.strictEqual(r.env.TMPDIR, paths.tmp);
  assert.strictEqual(r.env.TEMP, paths.tmp);
  assert.strictEqual(r.env.TMP, paths.tmp);
  assert.strictEqual(r.env.npm_config_cache, path.join(paths.tmp, 'npm-cache'));
  assert.strictEqual(r.env.npm_config_logs_dir, path.join(paths.tmp, 'npm-logs'));
  assert.strictEqual(r.env.npm_config_userconfig, path.join(paths.tmp, 'npmrc'));
  assert.strictEqual(r.env.npm_config_update_notifier, 'false');
});

test('cage: a token without space, quote or backslash is written bare; one with them is quoted', () => {
  const paths = setup();
  const no = envFor(paths, 'node script.js');
  assert.ok(/(^| )--permission( |$)/.test(no.NODE_OPTIONS), no.NODE_OPTIONS);
  assert.ok(!no.NODE_OPTIONS.includes('"--permission"'));
  assert.ok(tokOf(no.NODE_OPTIONS, opt('--allow-fs-read=' + paths.work)));
  // the pure check of the quoting rule: no folder is made, the path is only a string
  const r = cage({ command: 'node s.js', workDir: '/w/a "b"\\c d', tmpDir: paths.tmp, env: {}, probe: probeOk });
  // the expected token is written out literally per platform (Windows: resolve gives D:\w\a "b"\c d)
  const quotedWant = WIN
    ? '"--allow-fs-read=' + path.resolve('/').slice(0, 2) + '\\\\w\\\\a \\"b\\"\\\\c d"'
    : '"--allow-fs-read=/w/a \\"b\\"\\\\c d"';
  assert.ok(tokOf(r.env.NODE_OPTIONS, quotedWant), r.env.NODE_OPTIONS);
});

test('cage: test runs (node --test, npm, npx, pnpm, yarn) get child processes and workers, a plain script does not', () => {
  const paths = setup();
  const has = (cmd) => /(^| )--allow-child-process( |$)/.test(envFor(paths, cmd).NODE_OPTIONS);
  assert.strictEqual(has('node --test'), true);
  assert.strictEqual(has('node --test test/a.test.js'), true);
  assert.strictEqual(has('npm test'), true);
  assert.strictEqual(has('npx jest'), true);
  assert.strictEqual(has('pnpm test'), true);
  assert.strictEqual(has('yarn test'), true);
  assert.strictEqual(has('node script.js'), false);
  assert.strictEqual(has('node script.js --test-name'), false);
  assert.strictEqual(/(^| )--allow-worker( |$)/.test(envFor(paths, 'node --test').NODE_OPTIONS), true);
});

test('cage: a path with spaces, Cyrillic, a backslash and a double quote works for a real run', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmcage-q-')));
  made.push(base);
  // a folder with a double quote cannot exist on Windows: there the name has no quote
  const odd = path.join(base, WIN ? 'a b c d' : 'a "b"\\c d');
  fs.mkdirSync(odd);
  const r = cage({ command: 'node s.js', workDir: odd, tmpDir: odd, probe: probeOk });
  assert.ok(tokOf(r.env.NODE_OPTIONS, opt('--allow-fs-read=' + odd)));
  const res = spawnSync(NODE, ['-e', "require('fs').writeFileSync('ok.txt','1')"], { cwd: odd, env: r.env, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(odd, 'ok.txt')));
});

test('cage: the preload is copied to tmp and --require of that copy is in NODE_OPTIONS', () => {
  const paths = setup();
  const file = path.join(paths.tmp, 'swarm-cage-preload.js');
  assert.ok(fs.existsSync(file), 'the copy is in the temp folder');
  assert.ok(fs.readFileSync(file).equals(fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'swarmcage-preload.js'))));
  assert.ok(tokOf(envFor(paths, 'node script.js').NODE_OPTIONS, opt('--require=' + file)));
});

// 3b. cage() reads the monorepo root (read only) --------------------------------------------------------------------

test('monorepo: the root with .git is readable from packages/app, writes there are refused, the sibling require works', () => {
  const paths = setup();
  const root = path.join(paths.base, 'mono');
  const app = path.join(root, 'packages', 'app');
  const shared = path.join(root, 'packages', 'shared');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'util.js'), 'module.exports = 42;\n');
  const env = cage({ command: 'node script.js', workDir: app, tmpDir: paths.tmp, probe: probeOk }).env;
  assert.ok(tokOf(env.NODE_OPTIONS, opt('--allow-fs-read=' + root)), env.NODE_OPTIONS);
  assert.ok(!tokOf(env.NODE_OPTIONS, opt('--allow-fs-write=' + root)), 'the monorepo root is not writable');
  fs.writeFileSync(path.join(app, 'script.js'), `
const fs = require('fs');
console.log('util ' + require('../shared/util.js'));
try { fs.writeFileSync(${JSON.stringify(path.join(shared, 'leak.txt'))}, 'x'); console.log('write OK'); } catch (e) { console.log(e.code); }
`);
  const r = sh('node script.js', app, env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /util 42/);
  assert.match(r.stdout, /ERR_ACCESS_DENIED/);
  assert.ok(!fs.existsSync(path.join(shared, 'leak.txt')));
});

test('monorepo: without a marker (no .git, workspaces, pnpm-workspace.yaml, lerna.json) nothing is added', () => {
  const paths = setup();
  const root = path.join(paths.base, 'plain');
  const app = path.join(root, 'packages', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'no-workspaces' }));
  const env = cage({ command: 'node script.js', workDir: app, tmpDir: paths.tmp, probe: probeOk }).env;
  assert.ok(!tokOf(env.NODE_OPTIONS, opt('--allow-fs-read=' + root)), env.NODE_OPTIONS);
});

test('monorepo: a package.json with workspaces, or lerna.json, is a marker too; a marker 4 levels up is not used', () => {
  const paths = setup();
  const ws = path.join(paths.base, 'ws-root');
  const app = path.join(ws, 'packages', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'ws', workspaces: ['packages/*'] }));
  const env1 = cage({ command: 'node s.js', workDir: app, tmpDir: paths.tmp, probe: probeOk }).env;
  assert.ok(tokOf(env1.NODE_OPTIONS, opt('--allow-fs-read=' + ws)), 'workspaces marker');
  const lerna = path.join(paths.base, 'lerna-root');
  const deep = path.join(lerna, 'a', 'b', 'c', 'd');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(lerna, 'lerna.json'), '{}');
  const env2 = cage({ command: 'node s.js', workDir: deep, tmpDir: paths.tmp, probe: probeOk }).env;
  assert.ok(!tokOf(env2.NODE_OPTIONS, opt('--allow-fs-read=' + lerna)), 'four levels up is out of reach');
  const env3 = cage({ command: 'node s.js', workDir: path.join(lerna, 'a'), tmpDir: paths.tmp, probe: probeOk }).env;
  assert.ok(tokOf(env3.NODE_OPTIONS, opt('--allow-fs-read=' + lerna)), 'lerna.json marker one level up');
});

test('monorepo: the home folder is never taken, even with a marker (homeDir parameter)', () => {
  const paths = setup();
  const root = path.join(paths.base, 'home-root');
  const app = path.join(root, 'packages', 'app');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  const env = cage({ command: 'node s.js', workDir: app, tmpDir: paths.tmp, probe: probeOk, homeDir: root }).env;
  assert.ok(!tokOf(env.NODE_OPTIONS, opt('--allow-fs-read=' + root)), 'home is not read');
});

// 4. Real runs of the cage: what is closed --------------------------------------------------------------------------

test('closed: node script writes and reads in workDir and tmpDir', () => {
  const paths = setup();
  const r = runScript(paths, `
const fs = require('fs'); const path = require('path');
fs.writeFileSync(path.join(${JSON.stringify(paths.work)}, 'w.txt'), 'in work');
fs.writeFileSync(path.join(${JSON.stringify(paths.tmp)}, 't.txt'), 'in tmp');
console.log(fs.readFileSync(path.join(${JSON.stringify(paths.work)}, 'w.txt'), 'utf8'));
`);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(paths.work, 'w.txt'), 'utf8'), 'in work');
  assert.strictEqual(fs.readFileSync(path.join(paths.tmp, 't.txt'), 'utf8'), 'in tmp');
});

test('closed: node script write and read outside (home folder) gives ERR_ACCESS_DENIED and the file is untouched', () => {
  const paths = setup();
  const secret = path.join(paths.home, 'secret.txt');
  fs.writeFileSync(secret, 'original');
  const r = runScript(paths, `
const fs = require('fs'); const path = require('path');
const home = ${JSON.stringify(paths.home)};
for (const [name, fn] of [
  ['write new', () => fs.writeFileSync(path.join(home, 'new.txt'), 'x')],
  ['overwrite', () => fs.writeFileSync(${JSON.stringify(secret)}, 'changed')],
  ['read', () => fs.readFileSync(${JSON.stringify(secret)}, 'utf8')],
]) {
  try { fn(); console.log(name, 'OK'); } catch (e) { console.log(name, e.code); }
}
`);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /write new ERR_ACCESS_DENIED/);
  assert.match(r.stdout, /overwrite ERR_ACCESS_DENIED/);
  assert.match(r.stdout, /read ERR_ACCESS_DENIED/);
  assert.ok(!fs.existsSync(path.join(paths.home, 'new.txt')));
  assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'original');
});

test('closed: node --test with a passing test exits 0 and with a failing test exits 1', () => {
  const paths = setup();
  fs.writeFileSync(path.join(paths.work, 'pass.test.js'), "require('node:test')('p', () => {});\n");
  const ok = sh('node --test pass.test.js', paths.work, envFor(paths, 'node --test pass.test.js'));
  assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
  fs.writeFileSync(path.join(paths.work, 'fail.test.js'), "require('node:test')('f', () => { throw new Error('boom'); });\n");
  const bad = sh('node --test fail.test.js', paths.work, envFor(paths, 'node --test fail.test.js'));
  assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
});

test('closed: node --test without arguments runs the test files of the folder (node 22 and 24)', () => {
  const paths = setup();
  fs.mkdirSync(path.join(paths.work, 'test'));
  fs.writeFileSync(path.join(paths.work, 'test', 'a.test.js'), "require('node:test')('a', () => {});\n");
  const r = sh('node --test', paths.work, envFor(paths, 'node --test'));
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /requires an argument/);
});

test('closed: node --test with a glob pattern runs in the cage', () => {
  const paths = setup();
  fs.mkdirSync(path.join(paths.work, 'test'));
  fs.writeFileSync(path.join(paths.work, 'test', 'g.test.js'), "require('node:test')('g', () => {});\n");
  const r = sh('node --test "test/*.test.js"', paths.work, envFor(paths, 'node --test "test/*.test.js"'));
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /requires an argument/);
});

test('closed: a test file writing outside is refused under node --test (the permission is inherited by the runner child)', () => {
  const paths = setup();
  const target = path.join(paths.home, 'from-test.txt');
  fs.writeFileSync(path.join(paths.work, 'leak.test.js'), `
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
test('writes outside', () => {
  let code = null;
  try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); } catch (e) { code = e.code; }
  assert.strictEqual(code, 'ERR_ACCESS_DENIED');
});
`);
  const r = sh('node --test leak.test.js', paths.work, envFor(paths, 'node --test leak.test.js'));
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(!fs.existsSync(target));
});

test('closed: npm test with scripts.test "node --test" runs in the cage; a write outside from the test is refused', () => {
  const paths = setup();
  const target = path.join(paths.home, 'npm-test-leak.txt');
  fs.writeFileSync(path.join(paths.work, 'package.json'), JSON.stringify({ name: 'swarm-probe', version: '1.0.0', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(paths.work, 'a.test.js'), `
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
test('ok in work', () => {
  fs.writeFileSync(require('path').join(__dirname, 'in-work.txt'), 'x');
  assert.ok(true);
});
test('no write outside', () => {
  let code = null;
  try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); } catch (e) { code = e.code; }
  assert.strictEqual(code, 'ERR_ACCESS_DENIED');
});
`);
  const r = sh('npm test', paths.work, envFor(paths, 'npm test'));
  assert.strictEqual(r.status, 0, (r.stdout || '') + (r.stderr || ''));
  assert.ok(fs.existsSync(path.join(paths.work, 'in-work.txt')));
  assert.ok(!fs.existsSync(target));
});

test('closed: a node child started from a test run with env {} is caged (spawn, spawnSync, execSync)', async () => {
  const paths = setup();
  const target = path.join(paths.home, 'empty-env-leak.txt');
  // child.js: tries to write outside, prints the error code, exits 0
  fs.writeFileSync(path.join(paths.work, 'child.js'), `
try { require('fs').writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); } catch (e) { console.log(e.code); }
`);
  fs.writeFileSync(path.join(paths.work, 'env.test.js'), `
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync, execSync, exec, execFile, fork } = require('child_process');
const { promisify } = require('util');
const node = ${JSON.stringify(NODE)};
test('spawn with env {}', async () => {
  const out = await new Promise((resolve) => {
    const c = spawn(node, ['child.js'], { env: {}, cwd: __dirname });
    let text = '';
    c.stdout.on('data', (b) => { text += b; });
    c.stderr.on('data', (b) => { text += b; });
    c.on('close', (status) => resolve({ status, text }));
  });
  assert.strictEqual(out.status, 0, out.text);
  assert.match(out.text, /ERR_ACCESS_DENIED/);
});
test('spawnSync with env {}', () => {
  const r = spawnSync(node, ['child.js'], { env: {}, cwd: __dirname, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /ERR_ACCESS_DENIED/);
});
test('execSync with env {}', () => {
  const text = String(execSync('"' + node + '" child.js', { env: {}, cwd: __dirname, encoding: 'utf8' }));
  assert.match(text, /ERR_ACCESS_DENIED/);
});
test('exec with env {} (callback form)', async () => {
  // err is null when the child exits 0; a non-zero exit comes as err with the output in stdout/stderr
  const text = await new Promise((resolve, reject) => {
    exec('"' + node + '" child.js', { env: {}, cwd: __dirname }, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve(String(stdout) + String(stderr));
    });
  });
  assert.match(text, /ERR_ACCESS_DENIED/);
});
test('execFile with env {} (callback form)', async () => {
  const text = await new Promise((resolve, reject) => {
    execFile(node, ['child.js'], { env: {}, cwd: __dirname }, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve(String(stdout) + String(stderr));
    });
  });
  assert.match(text, /ERR_ACCESS_DENIED/);
});
test('promisify(exec) and promisify(execFile) with env {}: the result is {stdout, stderr}, the child is caged', async () => {
  const r = await promisify(exec)('"' + node + '" child.js', { env: {}, cwd: __dirname });
  assert.strictEqual(typeof r.stdout, 'string');
  assert.strictEqual(typeof r.stderr, 'string');
  assert.match(r.stdout, /ERR_ACCESS_DENIED/);
  const f = await promisify(execFile)(node, ['child.js'], { env: {}, cwd: __dirname });
  assert.strictEqual(typeof f.stdout, 'string');
  assert.strictEqual(typeof f.stderr, 'string');
  assert.match(f.stdout, /ERR_ACCESS_DENIED/);
});
test('fork with env {}: the child is caged, its output is refused', async () => {
  const out = await new Promise((resolve, reject) => {
    const c = fork('child.js', [], { env: {}, cwd: __dirname, silent: true });
    let text = '';
    c.stdout.on('data', (b) => { text += b; });
    c.stderr.on('data', (b) => { text += b; });
    c.on('error', reject);
    c.on('close', (status) => resolve({ status, text }));
  });
  assert.strictEqual(out.status, 0, out.text);
  assert.match(out.text, /ERR_ACCESS_DENIED/);
});
`);
  const r = sh('node --test env.test.js', paths.work, envFor(paths, 'node --test env.test.js'));
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(!fs.existsSync(target), 'the child with empty env is caged');
});

// 5. Not closed: witnesses (the test describes the actual behaviour) ----------------------------------------------

test('NOT closed: a shell command (not node) writes outside, the cage does not touch it', () => {
  const paths = setup();
  const target = path.join(paths.home, 'shell-leak.txt');
  const r = sh(`echo leak>"${target}"`, paths.work, envFor(paths, 'node script.js'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(target), 'shell redirection outside is not refused');
});

test('NOT closed: npm scripts.test as a shell string writes outside (npm runs it through the shell)', () => {
  const paths = setup();
  const target = path.join(paths.home, 'script-string-leak.txt');
  fs.writeFileSync(path.join(paths.work, 'package.json'), JSON.stringify({ name: 'swarm-probe2', version: '1.0.0', scripts: { test: `echo leak>"${target}" && node --test` } }));
  fs.writeFileSync(path.join(paths.work, 'b.test.js'), "require('node:test')('b', () => {});\n");
  const r = sh('npm test', paths.work, envFor(paths, 'npm test'));
  assert.strictEqual(r.status, 0, (r.stdout || '') + (r.stderr || ''));
  assert.ok(fs.existsSync(target), 'the shell part of scripts.test is not caged');
});

test('NOT closed: a non-node child (the system shell) started by a test run writes outside', () => {
  const paths = setup();
  const target = path.join(paths.home, 'child-shell-leak.txt');
  const leak = `echo leak>"${target}"`;
  fs.writeFileSync(path.join(paths.work, 'sh.test.js'), `
const test = require('node:test');
const { spawnSync } = require('child_process');
test('shell child', () => {
  const r = spawnSync(${JSON.stringify(leak)}, { shell: true });
  if (r.status !== 0) throw new Error('shell failed: ' + r.stderr);
});
`);
  const r = sh('node --test sh.test.js', paths.work, envFor(paths, 'node --test sh.test.js'));
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(target), 'a non-node child is not caged');
});

test('NOT closed: a symlink node_modules in workDir to a folder outside lets node write through it (readExtra = the real folder)', () => {
  const paths = setup();
  const real = path.join(paths.home, 'real-node-modules');
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(paths.work, 'node_modules'), WIN ? 'junction' : 'dir');
  const env = cage({ command: 'node script.js', workDir: paths.work, tmpDir: paths.tmp, readExtra: [real], probe: probeOk }).env;
  const r = runScriptWith(paths, env, `require('fs').writeFileSync('node_modules/via-link.txt', 'x');\nconsole.log('wrote');\n`);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(real, 'via-link.txt')), 'write through the symlink is not refused');
});

test('NOT closed: readExtra folder is readable but writes there are refused', () => {
  const paths = setup();
  const extra = path.join(paths.home, 'extra');
  fs.mkdirSync(extra);
  fs.writeFileSync(path.join(extra, 'ref.txt'), 'ref');
  const env = cage({ command: 'node script.js', workDir: paths.work, tmpDir: paths.tmp, readExtra: [extra], probe: probeOk }).env;
  fs.writeFileSync(path.join(paths.work, 'script.js'), `
const fs = require('fs');
console.log(fs.readFileSync(${JSON.stringify(path.join(extra, 'ref.txt'))}, 'utf8'));
try { fs.writeFileSync(${JSON.stringify(path.join(extra, 'w.txt'))}, 'x'); console.log('write OK'); } catch (e) { console.log(e.code); }
`);
  const r = sh('node script.js', paths.work, env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /ref/);
  assert.match(r.stdout, /ERR_ACCESS_DENIED/);
  assert.ok(!fs.existsSync(path.join(extra, 'w.txt')));
});

test('NOT closed (scope): the cage is node only; a non-node command in the same shell writes outside too', () => {
  const paths = setup();
  const target = path.join(paths.home, 'py-leak.txt');
  const r = sh(`"${NODE}" -e "process.exit(0)" && echo x>"${target}"`, paths.work, envFor(paths, 'node script.js'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(target));
});

/** Runs node script.js in the work folder with a given env (the script is written first). */
function runScriptWith(paths, env, code) {
  fs.writeFileSync(path.join(paths.work, 'script.js'), code);
  return sh('node script.js', paths.work, env);
}

// 6. explain(): the note for a refusal of the cage --------------------------------------------------------------------

const NOTE = 'ограничение песочницы';

test('explain: an ERR_ACCESS_DENIED with permission FileSystemWrite gives the file note, the output stays first', () => {
  const out = "Error [ERR_ACCESS_DENIED]: Access to this API has been restricted\n  permission: 'FileSystemWrite',";
  const r = explain(out, { active: true });
  assert.ok(r.startsWith(out + '\n'));
  assert.ok(r.includes(NOTE));
  assert.ok(r.includes('чтение или запись вне копии проекта'));
  assert.ok(r.includes('Не исправляйте код из-за этого отказа.'));
});

test('explain: ChildProcess gives the "run programs" note, WorkerThreads gives the workers note', () => {
  assert.ok(explain("ERR_ACCESS_DENIED\n permission: 'ChildProcess'", { active: true }).includes('запуск программ'));
  assert.ok(explain("ERR_ACCESS_DENIED\n permission: 'WorkerThreads'", { active: true }).includes('рабочие потоки'));
  assert.ok(explain("ERR_ACCESS_DENIED\n permission: 'FileSystemRead'", { active: true }).includes('чтение или запись вне копии проекта'));
});

test('explain: other refusals of the cage give the general phrase', () => {
  for (const out of ['--permission is required', 'x is not allowed in NODE_OPTIONS', '--allow-fs-read= requires an argument', 'ERR_DLOPEN_DISABLED']) {
    const r = explain(out, { active: true });
    assert.ok(r.includes(NOTE), out);
    assert.ok(r.includes('Не исправляйте код'), out);
  }
});

test('explain: no refusal, or the cage is off, gives the output unchanged', () => {
  assert.strictEqual(explain('passed\nok', { active: true }), 'passed\nok');
  assert.strictEqual(explain('ERR_ACCESS_DENIED', { active: false }), 'ERR_ACCESS_DENIED');
  assert.strictEqual(explain('AssertionError [ERR_ASSERTION]: 1 !== 2', { active: true }), 'AssertionError [ERR_ASSERTION]: 1 !== 2');
});

