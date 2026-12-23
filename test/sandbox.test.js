const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createSandbox } = require('../src/main/sandbox');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));

/** A project folder with src/a.js, and a sandbox over it. */
function setup(extra = {}) {
  const dir = fs.realpathSync(tmp());
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'module.exports = "from-project";\n');
  const data = tmp();
  const sb = createSandbox({ root: () => dir, dataDir: data, ...extra });
  return { sb, dir, data };
}

const BLOCKED_TEXT = 'not available in the sandbox';

test('console.log output comes back with ok=true', async () => {
  const { sb } = setup();
  const r = await sb.runCode({ code: 'console.log(1+1)' });
  assert.strictEqual(r.ok, true, r.output);
  assert.ok(r.output.includes('2'), r.output);
});

test('the code can require a file of the project', async () => {
  const { sb } = setup();
  const r = await sb.runCode({ code: 'console.log(require("./src/a.js"))' });
  assert.strictEqual(r.ok, true, r.output);
  assert.ok(r.output.includes('from-project'), r.output);
});

test('writing into the project is refused and the file is not changed', async () => {
  const { sb, dir } = setup();
  const r = await sb.runCode({ code: 'require("fs").writeFileSync("src/a.js", "x")' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8'), 'module.exports = "from-project";\n');
});

test('writing into .hub-tmp is allowed', async () => {
  const { sb, dir } = setup();
  const r = await sb.runCode({ code: 'require("fs").writeFileSync(require("path").join(process.cwd(), ".hub-tmp", "x.txt"), "1")' });
  assert.strictEqual(r.ok, true, r.output);
  assert.ok(fs.existsSync(path.join(dir, '.hub-tmp', 'x.txt')));
});

test('child_process is blocked', async () => {
  const { sb } = setup();
  const r = await sb.runCode({ code: 'require("child_process").execSync("echo hi")' });
  assert.strictEqual(r.ok, false);
  assert.ok(r.output.includes(BLOCKED_TEXT), r.output);
});

test('http and fetch are blocked', async () => {
  const { sb } = setup();
  const h = await sb.runCode({ code: 'require("http").get("http://127.0.0.1:1", () => {})' });
  assert.strictEqual(h.ok, false);
  assert.ok(h.output.includes(BLOCKED_TEXT), h.output);
  const f = await sb.runCode({ code: 'fetch("http://127.0.0.1:1")' });
  assert.strictEqual(f.ok, false);
  assert.ok(f.output.includes(BLOCKED_TEXT), f.output);
});

test('an endless loop is stopped at the time limit', async () => {
  const { sb } = setup();
  const t0 = Date.now();
  const r = await sb.runCode({ code: 'while (true) {}', timeoutSec: 1 });
  assert.strictEqual(r.timedOut, true);
  assert.strictEqual(r.ok, false);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});

test('process.exit code is returned', async () => {
  const { sb } = setup();
  const r = await sb.runCode({ code: 'process.exit(3)' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 3);
});

test('the temporary script is removed after a run and after a timeout', async () => {
  const { sb, dir } = setup();
  const leftovers = () => fs.readdirSync(dir).filter((f) => /^\.hub-run-.*\.cjs$/.test(f));
  await sb.runCode({ code: 'console.log(1)' });
  assert.deepStrictEqual(leftovers(), []);
  await sb.runCode({ code: 'while (true) {}', timeoutSec: 1 });
  assert.deepStrictEqual(leftovers(), []);
});

test('a base outside the project is refused without a run', async () => {
  const { sb } = setup();
  const other = fs.realpathSync(tmp());
  const r = await sb.runCode({ code: 'console.log(1)', base: other });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.output, 'base is outside the project');
});

test('reading a file outside the project is refused', async () => {
  const { sb } = setup();
  const r = await sb.runCode({ code: 'require("fs").readFileSync(require("os").homedir() + "/x")' });
  assert.strictEqual(r.ok, false);
});

test('win32: flags, env and cwd of the spawned process', async () => {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.pid = 4242;
    setImmediate(() => c.emit('close', 0));
    return c;
  };
  const { sb, dir, data } = setup({ platform: 'win32', spawnFn });
  const r = await sb.runCode({ code: 'console.log(1)' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(calls.length, 1);
  const { cmd, args, opts } = calls[0];
  assert.strictEqual(cmd, process.execPath);
  const guard = path.join(data, 'sandbox', 'guard.cjs');
  const tmpDir = path.join(dir, '.hub-tmp');
  assert.deepStrictEqual(args.slice(0, 6), [
    '--permission',
    `--allow-fs-read=${dir}`,
    `--allow-fs-read=${path.join(data, 'sandbox')}`,
    `--allow-fs-write=${tmpDir}`,
    '--max-old-space-size=512',
    `--require=${guard}`,
  ]);
  assert.ok(/^\.hub-run-[0-9a-f]{8}\.cjs$/.test(path.basename(args[6])), args[6]);
  assert.strictEqual(path.dirname(args[6]), dir);
  assert.strictEqual(opts.cwd, dir);
  assert.strictEqual(opts.windowsHide, true);
  assert.strictEqual(opts.detached, false);
  assert.deepStrictEqual(opts.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepStrictEqual(Object.keys(opts.env).sort(), ['ELECTRON_RUN_AS_NODE', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR'].sort());
  assert.strictEqual(opts.env.TEMP, tmpDir);
  assert.strictEqual(opts.env.TMP, tmpDir);
  assert.strictEqual(opts.env.TMPDIR, tmpDir);
  assert.strictEqual(opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.strictEqual(opts.env.NODE_OPTIONS, undefined);
  assert.ok(fs.existsSync(guard));
});

test('a failed run: long minified lines are cut to one marker line, lines with an error stay', async () => {
  const { sb } = setup();
  const code = [
    'for (let i = 0; i < 20; i++) console.log("m".repeat(1000));',
    'console.log("q".repeat(400) + " error: kept");',
    'throw new Error("boom");',
  ].join('\n');
  const r = await sb.runCode({ code });
  assert.strictEqual(r.ok, false);
  assert.match(r.output, /\[\d+ long lines omitted\]/, r.output);
  assert.ok(r.output.includes(' error: kept'), r.output);
  assert.ok(r.output.includes('Error: boom'), r.output);
  assert.ok(!r.output.includes('m'.repeat(301)), r.output);
  assert.ok(r.output.length < 2000, `output is ${r.output.length} characters`);
});

test('dynamic import() of blocked modules fails, normal modules load', async () => {
  const { sb } = setup();
  const load = (m) => `import(${JSON.stringify(m)}).then(() => console.log("LOADED"), (e) => console.log("ERR " + e.message));`;
  for (const m of ['node:http', 'http', 'node:net', 'node:child_process']) {
    const r = await sb.runCode({ code: load(m) });
    assert.ok(r.output.includes(`ERR ${BLOCKED_TEXT}: ${m.replace(/^node:/, '')}`), `${m}: ${r.output}`);
    assert.ok(!r.output.includes('LOADED'), m);
  }
  const ok = await sb.runCode({ code: load('node:path') });
  assert.ok(ok.output.includes('LOADED'), ok.output);
});
