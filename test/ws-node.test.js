const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace, toolDefinitions, TOOLS } = require('../src/main/workspace');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wsn-'));

/** A project folder with src/utils.js and a secret-looking .env. */
function project() {
  const dir = fs.realpathSync(tmp());
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'utils.js'), '// helpers\nfunction f() {\n  return 1;\n}\n\nmodule.exports = { f };\n');
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=abc\n');
  return dir;
}

/** A sandbox stand-in that records the calls. */
function fakeSandbox(available = true) {
  const calls = [];
  return {
    calls,
    available: () => available,
    runCode: async (o) => { calls.push(o); return { ok: true, code: 0, timedOut: false, ms: 1, output: 'exit code 0\nfake out' }; },
  };
}

function setup({ sandbox, flags = {}, orig = null } = {}) {
  const dir = project();
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, agentNodeTool: true, agentNodeMaxRuns: 2, agentMetricsTool: true, ...flags };
  const ws = createWorkspace({ getSettings: () => settings, deps: { sandbox: () => sandbox }, checkpointDir: path.join(tmp(), 'cp') });
  if (orig) ws.setOrig(orig);
  return { ws, settings, dir };
}

const names = (ws) => ws.tools().map((t) => t.function.name);

test('ws_node and ws_metrics are listed only with their settings on', () => {
  const on = setup({ sandbox: fakeSandbox(true) });
  assert.deepStrictEqual(names(on.ws).slice(-2), ['ws_node', 'ws_metrics']);
  const off = setup({ sandbox: fakeSandbox(true), flags: { agentNodeTool: false, agentMetricsTool: false } });
  assert.ok(!names(off.ws).includes('ws_node'));
  assert.ok(!names(off.ws).includes('ws_metrics'));
});

test('ws_node is not listed when the sandbox is not available', () => {
  const { ws } = setup({ sandbox: fakeSandbox(false) });
  assert.ok(!names(ws).includes('ws_node'));
  assert.ok(names(ws).includes('ws_metrics'));
});

test('ws_node requires code and takes timeout_sec as a number', () => {
  const { ws } = setup({ sandbox: fakeSandbox(true) });
  const def = ws.tools().find((t) => t.function.name === 'ws_node').function;
  assert.deepStrictEqual(def.parameters.required, ['code']);
  assert.strictEqual(def.parameters.properties.timeout_sec.type, 'number');
});

test('ws_node runs the code in the sandbox and returns the output', async () => {
  const sb = fakeSandbox(true);
  const { ws } = setup({ sandbox: sb });
  const r = await ws.execute('ws_node', { code: 'console.log(1)', timeout_sec: 7 });
  assert.deepStrictEqual(r, { ok: true, result: 'exit code 0\nfake out' });
  assert.strictEqual(sb.calls[0].code, 'console.log(1)');
  assert.strictEqual(sb.calls[0].timeoutSec, 7);
});

test('ws_node with the real sandbox returns the output of the script', async (t) => {
  const dir = project();
  const sb = createSandbox({ root: () => dir, dataDir: tmp() });
  if (!sb.available()) return t.skip('no --permission in this node');
  const { ws } = setup({ sandbox: sb });
  ws.setOrig(null);
  const r = await ws.execute('ws_node', { code: "console.log(require('./src/utils.js').f() + 4)" });
  assert.strictEqual(r.ok, true, r.result);
  assert.ok(r.result.includes('5'), r.result);
});

test('ws_node stops after agentNodeMaxRuns runs, and resetRun starts over', async () => {
  const sb = fakeSandbox(true);
  const { ws } = setup({ sandbox: sb });
  await ws.execute('ws_node', { code: '1' });
  await ws.execute('ws_node', { code: '2' });
  const r = await ws.execute('ws_node', { code: '3' });
  assert.deepStrictEqual(r, { ok: false, result: 'the limit of script runs for this task is reached' });
  assert.strictEqual(sb.calls.length, 2);
  ws.resetRun();
  const again = await ws.execute('ws_node', { code: '4' });
  assert.strictEqual(again.ok, true);
  assert.strictEqual(sb.calls.length, 3);
});

test('ws_node refuses a script longer than 20000 characters', async () => {
  const sb = fakeSandbox(true);
  const { ws } = setup({ sandbox: sb });
  const r = await ws.execute('ws_node', { code: 'x'.repeat(20001) });
  assert.deepStrictEqual(r, { ok: false, result: 'the script is too long (limit 20000 characters)' });
  assert.strictEqual(sb.calls.length, 0);
});

test('ws_node is refused when the tool is off, even if called', async () => {
  const sb = fakeSandbox(true);
  const { ws } = setup({ sandbox: sb, flags: { agentNodeTool: false } });
  const r = await ws.execute('ws_node', { code: '1' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(sb.calls.length, 0);
});

test('ws_metrics gives code lines, lines and bytes without an original copy', async () => {
  const { ws } = setup({ sandbox: fakeSandbox(true) });
  const r = await ws.execute('ws_metrics', { paths: ['src/utils.js'] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.result, 'src/utils.js: 4 code lines (blank and comment-only lines are not counted), 7 lines, 65 bytes');
});

test('ws_metrics adds the code lines before the change when the file has an original copy', async () => {
  const orig = { has: (rel) => rel === 'src/utils.js', read: () => '// a\nfunction f() {\n  return 2;\n}\n\n\nmodule.exports = { f };\n' };
  const { ws } = setup({ sandbox: fakeSandbox(true), orig });
  const r = await ws.execute('ws_metrics', { paths: ['src/utils.js'] });
  assert.ok(r.result.endsWith('; before your changes: 4 code lines'), r.result);
});

test('ws_metrics: no before-part for a file that is not in the original copies', async () => {
  const orig = { has: () => false, read: () => null };
  const { ws } = setup({ sandbox: fakeSandbox(true), orig });
  const r = await ws.execute('ws_metrics', { paths: ['src/utils.js'] });
  assert.ok(!r.result.includes('before your changes'), r.result);
});

test('ws_metrics does not read secret-looking files and refuses more than 10 paths', async () => {
  const { ws } = setup({ sandbox: fakeSandbox(true) });
  const secret = await ws.execute('ws_metrics', { paths: ['.env'] });
  assert.ok(secret.result.includes('not read'), secret.result);
  const many = await ws.execute('ws_metrics', { paths: Array.from({ length: 11 }, () => 'src/utils.js') });
  assert.strictEqual(many.ok, false);
});

test('with the P1 flags off, tools() equals toolDefinitions without extra and has no ws_node or ws_metrics', () => {
  const { ws, settings } = setup({ sandbox: fakeSandbox(true), flags: { agentNodeTool: false, agentMetricsTool: false } });
  assert.strictEqual(settings.agentNodeTool, false);
  const plain = toolDefinitions(ws.canEdit(), ws.canTest(), settings.allowShell === true);
  assert.strictEqual(JSON.stringify(ws.tools()), JSON.stringify(plain));
  assert.ok(!plain.some((t) => ['ws_node', 'ws_metrics'].includes(t.function.name)));
  assert.strictEqual(plain.length, TOOLS.filter((t) => ws.canEdit() || !['ws_edit', 'ws_write', 'ws_remember'].includes(t.name)).filter((t) => ws.canTest() || t.name !== 'ws_test').filter((t) => settings.allowShell === true || t.name !== 'ws_run').length);
});
