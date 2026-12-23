const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOrigStore, cleanLeftovers } = require('../src/main/origstore');
const { createWorkspace } = require('../src/main/workspace');
const { createSandbox } = require('../src/main/sandbox');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orig-')));
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

/** A project folder with src/a.js (requires ./b), src/b.js, a test, a secret, node_modules, a big file. */
function project() {
  const root = tmp();
  put(root, 'src/a.js', "module.exports = 'a:' + require('./b');\n");
  put(root, 'src/b.js', "module.exports = 'b';\n");
  put(root, 'test/a.test.js', "test('x', () => {});\n");
  put(root, 'src/a.test.js', "test('y', () => {});\n");
  put(root, '.env', 'TOKEN=abc\n');
  put(root, 'node_modules/m/index.js', 'module.exports = 1;\n');
  put(root, 'big.js', 'x'.repeat(500 * 1024));
  put(root, 'image.png', 'png');
  put(root, '.git/config', '[core]\n');
  return root;
}

test('the copy equals the project files; excluded files are not copied', () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  const info = orig.begin();
  assert.strictEqual(info.mode, 'full');
  assert.strictEqual(info.files, 2);
  assert.strictEqual(orig.read('src/a.js'), fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'));
  assert.strictEqual(orig.read('src/b.js'), "module.exports = 'b';\n");
  assert.strictEqual(orig.has('src/b.js'), true);
  assert.strictEqual(orig.has('.env'), false);
  assert.strictEqual(orig.has('test/a.test.js'), false);
  assert.strictEqual(orig.has('src/a.test.js'), false);
  assert.strictEqual(orig.has('big.js'), false);
  assert.strictEqual(orig.has('image.png'), false);
  assert.strictEqual(orig.has('node_modules/m/index.js'), false);
  assert.strictEqual(fs.existsSync(path.join(orig.dir(), '.env')), false);
  assert.strictEqual(fs.existsSync(path.join(orig.dir(), 'node_modules')), false);
  assert.strictEqual(fs.existsSync(path.join(orig.dir(), 'test')), false);
  assert.strictEqual(fs.existsSync(path.join(orig.dir(), 'big.js')), false);
  assert.strictEqual(orig.dir(), path.join(root, '.hub-orig'));
  assert.strictEqual(orig.read('.env'), null);
  orig.end();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the copied files are read-only', () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  orig.begin();
  const mode = fs.statSync(path.join(orig.dir(), 'src/a.js')).mode & 0o777;
  assert.strictEqual(mode, 0o444);
  orig.end();
  fs.rmSync(root, { recursive: true, force: true });
});

test('over the file limit: mode off and no folder is left', () => {
  const root = project();
  const orig = createOrigStore({ root: () => root, maxFiles: 1 });
  const info = orig.begin();
  assert.strictEqual(info.mode, 'off');
  assert.strictEqual(fs.existsSync(orig.dir()), false);
  assert.strictEqual(orig.has('src/a.js'), false);
  assert.strictEqual(orig.read('src/a.js'), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('over the size limit: mode off and no folder is left', () => {
  const root = project();
  put(root, 'src/c.js', 'y'.repeat(200 * 1024));
  const orig = createOrigStore({ root: () => root, maxMB: 0.1 });
  assert.strictEqual(orig.begin().mode, 'off');
  assert.strictEqual(fs.existsSync(orig.dir()), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the workspace refuses to edit .hub-orig files and leaves them unchanged', async () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  orig.begin();
  const settings = { ...defaults(), workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
  const before = fs.readFileSync(path.join(orig.dir(), 'src/a.js'), 'utf8');
  const r = await ws.run('ws_edit', { path: '.hub-orig/src/a.js', old_text: "'a:'", new_text: "'z:'" });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.result, 'this folder is read-only: it holds the original files and the requirement tests');
  assert.strictEqual(fs.readFileSync(path.join(orig.dir(), 'src/a.js'), 'utf8'), before);
  orig.end();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the workspace refuses to write into .hub-orig, .hub-accept, .hub-tmp and .hub-run files', async () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  orig.begin();
  const settings = { ...defaults(), workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false };
  let asked = 0;
  const ws = createWorkspace({ getSettings: () => settings, deps: { confirmEdit: async () => { asked += 1; return true; } }, checkpointDir: path.join(tmp(), 'cp') });
  const denied = 'this folder is read-only: it holds the original files and the requirement tests';
  for (const p of ['.hub-orig/src/a.js', '.hub-accept/x.js', '.hub-tmp/x.js', 'src/.hub-run-1a2b.cjs']) {
    const r = await ws.run('ws_write', { path: p, content: 'x' });
    assert.strictEqual(r.ok, false, p);
    assert.strictEqual(r.result, denied, p);
  }
  assert.strictEqual(asked, 0, 'refused before the confirmation');
  assert.strictEqual(fs.readFileSync(path.join(orig.dir(), 'src/a.js'), 'utf8'), "module.exports = 'a:' + require('./b');\n");
  orig.end();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the sandbox runs a copy file, and its relative require works', async () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  orig.begin();
  const sb = createSandbox({ root: () => root, dataDir: tmp() });
  const r1 = await sb.runCode({ base: orig.dir(), code: 'console.log(require("./src/a.js"))' });
  assert.strictEqual(r1.ok, true, r1.output);
  assert.match(r1.output, /a:b/);
  const r2 = await sb.runCode({ code: 'console.log(require("./.hub-orig/src/a.js"))' });
  assert.strictEqual(r2.ok, true, r2.output);
  assert.match(r2.output, /a:b/);
  orig.end();
  fs.rmSync(root, { recursive: true, force: true });
});

test('end() removes all four kinds of leftovers and keeps the project files', () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  orig.begin();
  put(root, '.hub-accept/t.js', 'x');
  put(root, '.hub-tmp/t.txt', 'x');
  put(root, '.hub-run-ab12.cjs', 'x');
  orig.end();
  for (const n of ['.hub-orig', '.hub-accept', '.hub-tmp', '.hub-run-ab12.cjs']) assert.strictEqual(fs.existsSync(path.join(root, n)), false, n);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'), "module.exports = 'a:' + require('./b');\n");
  fs.rmSync(root, { recursive: true, force: true });
});

test('begin() again clears the old copy first', () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  orig.begin();
  put(root, '.hub-orig/stale.js', 'old');
  put(root, '.hub-tmp/old.txt', 'old');
  put(root, '.hub-run-zz.cjs', 'old');
  orig.begin();
  assert.strictEqual(fs.existsSync(path.join(orig.dir(), 'stale.js')), false);
  assert.strictEqual(fs.existsSync(path.join(root, '.hub-tmp')), false);
  assert.strictEqual(fs.existsSync(path.join(root, '.hub-run-zz.cjs')), false);
  assert.strictEqual(orig.has('src/a.js'), true);
  orig.end();
  fs.rmSync(root, { recursive: true, force: true });
});

test('restoreFile returns the original content; a file made later is not touched', () => {
  const root = project();
  const orig = createOrigStore({ root: () => root });
  orig.begin();
  put(root, 'src/a.js', 'changed\n');
  assert.strictEqual(orig.restoreFile('src/a.js'), true);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'), "module.exports = 'a:' + require('./b');\n");
  put(root, 'src/new.js', 'new\n');
  assert.strictEqual(orig.restoreFile('src/new.js'), false);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src/new.js'), 'utf8'), 'new\n');
  orig.end();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a run with the setting on leaves the project without .hub- paths; the prompt names .hub-orig', async () => {
  const root = project();
  const settings = { ...defaults(), gpuLock: false, criticEnabled: false, workspaceFolder: root, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowWorkspaceCommand: false, agentOrigStore: true };
  const st = () => settings;
  const workspace = createWorkspace({ getSettings: st, checkpointDir: path.join(root, '.cp') });
  const seen = [];
  const eng = createEngine({ workspace, getSettings: st, dataDir: path.join(tmp(), 'data'), chat: async (req) => { seen.push(req.messages); return { content: 'Done.' }; } });
  const events = [];
  const task = { title: 'T', role: 'agent', goal: 'Change b to return c.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  await eng.run(task, (e) => events.push(e));
  const orig = events.find((e) => e.type === 'orig');
  assert.ok(orig, 'an orig event is sent');
  assert.strictEqual(orig.mode, 'full');
  const sys = seen[0].find((m) => m.role === 'system');
  assert.match(sys.content, /The files as they were before your changes are in \.hub-orig\/ \(read-only\)/);
  assert.deepStrictEqual(fs.readdirSync(root).filter((n) => n.startsWith('.hub-')), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('cleanLeftovers removes the run leftovers in any letter case and keeps ordinary files', () => {
  const base = tmp();
  put(base, '.HUB-ORIG/x', 'a');
  put(base, '.Hub-Accept/y', 'b');
  put(base, '.hub-tmp/z', 'c');
  put(base, '.HUB-RUN-1.cjs', 'd');
  put(base, 'src/keep.js', 'e');
  put(base, 'keep.txt', 'f');
  cleanLeftovers(base);
  assert.deepStrictEqual(fs.readdirSync(base).sort(), ['keep.txt', 'src']);
  assert.strictEqual(fs.readFileSync(path.join(base, 'src', 'keep.js'), 'utf8'), 'e');
  fs.rmSync(base, { recursive: true, force: true });
});
