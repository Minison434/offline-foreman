const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace, toolDefinitions } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');

// answer: what the person says to confirmEdit; null means there is nobody to ask
function setup({ answer = true, settings: extra = {} } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-del-')));
  const dir = path.join(top, 'project');
  const outside = path.join(top, 'outside');
  const cpDir = path.join(top, 'checkpoints');
  fs.mkdirSync(dir);
  fs.mkdirSync(outside);
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, agentDeleteTool: true, ...extra };
  const asked = [];
  const deps = answer === null ? {} : { confirmEdit: async (title, detail) => { asked.push({ title, detail }); return typeof answer === 'function' ? answer() : answer; } };
  const ws = createWorkspace({ getSettings: () => settings, deps, checkpointDir: cpDir });
  const put = (rel, content = 'x\n') => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  const del = (p) => ws.run('ws_delete', { path: p });
  return { ws, dir, outside, cpDir, settings, asked, put, del };
}
const names = (ws) => ws.tools().map((t) => t.function.name);

test('a file the agent created is deleted without a question and undo restores it', async () => {
  const { ws, dir, asked, del } = setup({ answer: false });
  await ws.run('ws_write', { path: 'tmp/a.js', content: 'one\ntwo\n' });
  const r = await del('tmp/a.js');
  assert.strictEqual(r.ok, true, r.result);
  assert.strictEqual(r.result, 'deleted tmp/a.js');
  assert.strictEqual(asked.length, 0);
  assert.ok(r.edit.id);
  assert.deepStrictEqual({ ...r.edit, id: '' }, { id: '', path: 'tmp/a.js', created: false, deleted: true, preview: '', added: 0, removed: 2 });
  assert.strictEqual(fs.existsSync(path.join(dir, 'tmp/a.js')), false);
  assert.strictEqual(ws.readCheckpoint(r.edit.id).before, 'one\ntwo\n');
  assert.strictEqual(ws.undo(r.edit.id).ok, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'tmp/a.js'), 'utf8'), 'one\ntwo\n');
});

test('the mark of a created file ends with the deletion, resetRun and the undo of its creation', async () => {
  const { ws, put, del, asked } = setup({ answer: false });
  await ws.run('ws_write', { path: 'a.js', content: '1\n' });
  assert.strictEqual((await del('a.js')).ok, true);
  put('a.js');
  assert.strictEqual((await del('a.js')).denied, true);
  await ws.run('ws_write', { path: 'b.js', content: '1\n' });
  ws.resetRun();
  assert.strictEqual((await del('b.js')).denied, true);
  const made = await ws.run('ws_write', { path: 'c.js', content: '1\n' });
  ws.undo(made.edit.id);
  put('c.js');
  assert.strictEqual((await del('c.js')).denied, true);
  assert.strictEqual(asked.length, 3);
});

test('a file the agent only changed is still asked about', async () => {
  const { ws, put, del, asked } = setup({ answer: false });
  put('mine.js', 'old\n');
  await ws.run('ws_write', { path: 'mine.js', content: 'new\n' });
  assert.strictEqual((await del('mine.js')).denied, true);
  assert.strictEqual(asked.length, 1);
});

test('an owner file is asked about (even with confirmWorkspaceEdits off); yes deletes', async () => {
  const { put, del, asked } = setup({ answer: true });
  const full = put('docs/n.txt', Array.from({ length: 50 }, (_, i) => `row ${i + 1}`).join('\n'));
  const r = await del('docs/n.txt');
  assert.strictEqual(r.ok, true, r.result);
  assert.strictEqual(r.edit.removed, 50);
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(asked[0].title, 'The agent wants to delete a file. Allow?');
  assert.match(asked[0].detail, /docs\/n\.txt/);
  assert.match(asked[0].detail, /row 30\b/);
  assert.doesNotMatch(asked[0].detail, /row 31\b/);
  assert.strictEqual(fs.existsSync(full), false);
});

test('an owner file stays when the person says no', async () => {
  const { put, del, cpDir } = setup({ answer: false });
  const full = put('n.txt');
  const r = await del('n.txt');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, true);
  assert.ok(r.result);
  assert.strictEqual(fs.existsSync(full), true);
  assert.strictEqual(fs.existsSync(cpDir), false);
});

test('with nobody to ask an owner file stays, without the denied flag', async () => {
  const { put, del } = setup({ answer: null });
  const full = put('n.txt');
  const r = await del('n.txt');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.denied, undefined);
  assert.match(r.result, /owner/i);
  assert.match(r.result, /report/i);
  assert.strictEqual(fs.existsSync(full), true);
});

test('runAll deletes an owner file without a question', async () => {
  const { ws, put, del, asked } = setup({ answer: false });
  const full = put('n.txt');
  ws.setRunAll(true);
  assert.strictEqual((await del('n.txt')).ok, true);
  assert.strictEqual(asked.length, 0);
  assert.strictEqual(fs.existsSync(full), false);
});

test('no checkpoint, no deletion', async () => {
  const { ws, put, del, cpDir } = setup();
  const full = put('n.txt');
  fs.writeFileSync(cpDir, 'a file where the folder should be');
  ws.setRunAll(true);
  const r = await del('n.txt');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fs.existsSync(full), true);
});

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

test('a folder link pointing outside or inside is not followed', async () => {
  const { ws, dir, outside, put, del } = setup();
  ws.setRunAll(true);
  fs.writeFileSync(path.join(outside, 'o.txt'), 'o');
  const inner = put('real/i.txt');
  fs.symlinkSync(outside, path.join(dir, 'out'), linkType);
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'in'), linkType);
  for (const p of ['out/o.txt', 'in/i.txt', 'out', 'in']) {
    const r = await del(p);
    assert.strictEqual(r.ok, false, p);
    assert.match(r.result, /link/i, p);
  }
  assert.strictEqual(fs.existsSync(path.join(outside, 'o.txt')), true);
  assert.strictEqual(fs.existsSync(inner), true);
  assert.strictEqual(fs.lstatSync(path.join(dir, 'out')).isSymbolicLink(), true);
});

test('a file link is refused; link and target stay', { skip: process.platform === 'win32' }, async () => {
  const { ws, dir, outside, put, del } = setup();
  ws.setRunAll(true);
  const target = put('t.txt');
  fs.writeFileSync(path.join(outside, 'o.txt'), 'o');
  fs.symlinkSync(target, path.join(dir, 'l.txt'));
  fs.symlinkSync(path.join(outside, 'o.txt'), path.join(dir, 'lo.txt'));
  fs.symlinkSync(path.join(outside, 'gone'), path.join(dir, 'dead.txt'));
  for (const p of ['l.txt', 'lo.txt', 'dead.txt']) {
    const r = await del(p);
    assert.strictEqual(r.ok, false, p);
    assert.match(r.result, /link/i, p);
    assert.strictEqual(fs.lstatSync(path.join(dir, p)).isSymbolicLink(), true, p);
  }
  assert.strictEqual(fs.existsSync(target), true);
  assert.strictEqual(fs.existsSync(path.join(outside, 'o.txt')), true);
});

test('protected places and secret files are refused', async () => {
  const { ws, put, del } = setup();
  ws.setRunAll(true);
  const list = ['.git/config', '.GIT/x', 'sub/.git/x', 'node_modules/m/i.js', 'a/build/o.js', '.hub-orig/a.js', '.HUB-accept/a.js', '.hub-run-1.cjs', 'sub/.hub-run-2.cjs', '.env', 'k/server.pem'];
  for (const p of list) {
    const full = put(p);
    const r = await del(p);
    assert.strictEqual(r.ok, false, p);
    assert.ok(r.result, p);
    assert.strictEqual(fs.existsSync(full), true, p);
  }
});

test('empty, missing, folder, ../ and absolute paths are refused', async () => {
  const { ws, dir, outside, put, del } = setup();
  ws.setRunAll(true);
  const out = path.join(outside, 'o.txt');
  fs.writeFileSync(out, 'o');
  const inside = put('d/f.txt');
  for (const [p, re] of [['', /path/i], ['  ', /path/i], ['nope.txt', /no such/i], ['d/f.txt/x', /no such/i], ['d', /folder/i], ['.', /folder/i],
    ['../outside/o.txt', /outside/i], ['d/../../outside/o.txt', /outside/i], [out, /relative/i], [inside, /relative/i]]) {
    const r = await del(p);
    assert.strictEqual(r.ok, false, p);
    assert.match(r.result, re, p);
  }
  assert.strictEqual((await ws.run('ws_delete', {})).ok, false);
  assert.strictEqual(fs.existsSync(out), true);
  assert.strictEqual(fs.existsSync(inside), true);
  assert.strictEqual(fs.existsSync(dir), true);
});

test('the path is checked again after the question', { skip: process.platform === 'win32' }, async () => {
  let swap = () => {};
  const { dir, outside, put, del } = setup({ answer: () => { swap(); return true; } });
  put('d/f.txt');
  fs.writeFileSync(path.join(outside, 'f.txt'), 'o');
  swap = () => {
    fs.rmSync(path.join(dir, 'd'), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, 'd'), linkType);
  };
  assert.strictEqual((await del('d/f.txt')).ok, false);
  assert.strictEqual(fs.existsSync(path.join(outside, 'f.txt')), true);
});

test('a binary file comes back byte for byte', async () => {
  const { ws, dir, put, del, cpDir } = setup();
  const bytes = Buffer.from([0, 255, 254, 128, 10, 13, 0, 200]);
  put('img.bin', bytes);
  const r = await del('img.bin');
  assert.strictEqual(r.ok, true, r.result);
  const rec = JSON.parse(fs.readFileSync(path.join(cpDir, `${r.edit.id}.json`), 'utf8'));
  assert.strictEqual(rec.encoding, 'base64');
  assert.strictEqual(typeof ws.readCheckpoint(r.edit.id).before, 'string');
  assert.strictEqual(ws.undo(r.edit.id).ok, true);
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'img.bin')), bytes);
});

test('a text record has no encoding, and undo restores a removed folder too', async () => {
  const { ws, dir, put, del, cpDir } = setup();
  put('d/t.txt', 'привет\n');
  const r = await del('d/t.txt');
  const rec = JSON.parse(fs.readFileSync(path.join(cpDir, `${r.edit.id}.json`), 'utf8'));
  assert.strictEqual(rec.encoding, undefined);
  assert.strictEqual(rec.before, 'привет\n');
  fs.rmdirSync(path.join(dir, 'd'));
  assert.strictEqual(ws.undo(r.edit.id).ok, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'd/t.txt'), 'utf8'), 'привет\n');
});

test('setting off: the tool list is as before and ws_delete is unknown', async () => {
  for (const extra of [{ agentDeleteTool: undefined }, { agentDeleteTool: false }, { agentDeleteTool: 'true' }, { agentDeleteTool: false, allowWorkspaceEdit: false }]) {
    const { ws, put, del } = setup({ settings: extra });
    const full = put('n.txt');
    ws.setRunAll(true);
    assert.strictEqual(names(ws).includes('ws_delete'), false);
    assert.deepStrictEqual(await del('n.txt'), { ok: false, result: 'unknown tool ws_delete' });
    assert.strictEqual(fs.existsSync(full), true);
  }
});

test('setting on: the tool is listed only when edits are allowed', async () => {
  const on = setup();
  assert.strictEqual(names(on.ws).includes('ws_delete'), true);
  const def = on.ws.tools().find((t) => t.function.name === 'ws_delete').function;
  assert.deepStrictEqual(def.parameters.required, ['path']);
  assert.match(def.description, /consent/);
  assert.match(def.description, /undone/);
  const off = setup({ settings: { allowWorkspaceEdit: false } });
  off.put('n.txt');
  assert.strictEqual(names(off.ws).includes('ws_delete'), false);
  assert.match((await off.del('n.txt')).result, /changing files is off/);
  assert.strictEqual(toolDefinitions(false, false, false, { delete: true }).some((t) => t.function.name === 'ws_delete'), false);
});
