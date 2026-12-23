const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace, diffPreview, toolDefinitions } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { dirLink } = require('./links');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
function setup(over = {}, deps = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'const a = 1;\nconst b = 2;\nfunction add(x, y) {\n  return x - y;\n}\n');
  fs.writeFileSync(path.join(dir, 'node_modules', 'junk.js'), 'add');
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=abc');
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, ...over };
  const ws = createWorkspace({ getSettings: () => settings, deps, checkpointDir: path.join(tmp(), 'cp') });
  return { ws, dir, settings };
}

test('the tree skips junk folders and search finds lines with numbers', async () => {
  const { ws } = setup();
  const tree = (await ws.run('ws_tree', {})).result;
  assert.match(tree, /src\//);
  assert.doesNotMatch(tree, /node_modules/);
  const hits = (await ws.run('ws_search', { query: 'ADD' })).result;
  assert.match(hits, /src\/app\.js:3: function add/);
  assert.doesNotMatch(hits, /junk/);
  assert.doesNotMatch(hits, /TOKEN/);
});

test('a big file is read in parts of at most 8000 characters; the answer says where to continue', async () => {
  const { ws, dir } = setup();
  const rows = Array.from({ length: 2000 }, (_, i) => `const value${i} = ${i}; // ${'y'.repeat(50)}`);
  fs.writeFileSync(path.join(dir, 'big.js'), rows.join('\n'));
  const first = (await ws.run('ws_read', { path: 'big.js' })).result;
  assert.ok(first.length <= 8000, `length ${first.length}`);
  const m = first.match(/\(lines 1-(\d+) of 2000; more follows: next part start=(\d+)\)$/);
  assert.ok(m, 'the answer ends with the continuation');
  const t = Number(m[1]);
  assert.strictEqual(Number(m[2]), t + 1);
  assert.ok(t > 50 && t < 400, `about 100 lines fit, got ${t}`);
  assert.match(first, new RegExp(`\\s${t}  const value${t - 1} `));
  assert.doesNotMatch(first, new RegExp(`value${t} `));
  const second = (await ws.run('ws_read', { path: 'big.js', start: String(t + 1) })).result;
  assert.match(second, new RegExp(`^\\s{0,4}${t + 1}  const value${t} `));
  assert.ok(second.length <= 8000);
});

test('the last part of a file says end of file; one very long line is cut with a mark', async () => {
  const { ws, dir } = setup();
  fs.writeFileSync(path.join(dir, 'small.txt'), 'one\ntwo\nthree');
  const r = (await ws.run('ws_read', { path: 'small.txt', start: '2' })).result;
  assert.match(r, /\(lines 2-3 of 3; end of file\)$/);
  fs.writeFileSync(path.join(dir, 'long.txt'), `${'L'.repeat(20000)}\nshort\nafter`);
  const l = (await ws.run('ws_read', { path: 'long.txt' })).result;
  assert.ok(l.length <= 8000, `length ${l.length}`);
  assert.match(l, /\(line cut\)/);
  assert.match(l, /lines 1-1 of 3; more follows: next part start=2\)$/);
});

test('reading gives line numbers and parts; secrets and paths outside are refused', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_read', { path: 'src/app.js', start: '3', end: '4' });
  assert.match(r.result, /\s3 {2}function add/);
  assert.doesNotMatch(r.result, /const a/);
  assert.strictEqual((await ws.run('ws_read', { path: '.env' })).ok, false);
  const out = await ws.run('ws_read', { path: '../../../Windows/win.ini' });
  assert.strictEqual(out.ok, false);
  assert.strictEqual((await ws.run('ws_write', { path: '../evil.js', content: 'x' })).ok, false);
});

test('an edit needs a unique exact match; it is checkpointed and can be undone', async () => {
  const { ws, dir } = setup();
  const file = path.join(dir, 'src', 'app.js');
  assert.strictEqual((await ws.run('ws_edit', { path: 'src/app.js', old_text: 'nope', new_text: 'x' })).ok, false);
  assert.match((await ws.run('ws_edit', { path: 'src/app.js', old_text: 'const', new_text: 'let' })).result, /more than once/);
  const r = await ws.run('ws_edit', { path: 'src/app.js', old_text: 'return x - y;', new_text: 'return x + y;' });
  assert.strictEqual(r.ok, true);
  assert.match(fs.readFileSync(file, 'utf8'), /return x \+ y;/);
  assert.match(r.edit.preview, /- {3}return x - y;/);
  assert.strictEqual(ws.listCheckpoints().length, 1);
  assert.strictEqual(ws.undo(r.edit.id).ok, true);
  assert.match(fs.readFileSync(file, 'utf8'), /return x - y;/);
  assert.strictEqual(ws.listCheckpoints().length, 0);
});

test('a new file is created and undo removes it', async () => {
  const { ws, dir } = setup();
  const r = await ws.run('ws_write', { path: 'src/new.js', content: 'module.exports = 1;\n' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.edit.created, true);
  assert.ok(fs.existsSync(path.join(dir, 'src', 'new.js')));
  ws.undo(r.edit.id);
  assert.ok(!fs.existsSync(path.join(dir, 'src', 'new.js')));
});

test('without the switches nothing is changed or run; a refusal in the window changes nothing', async () => {
  const off = setup({ allowWorkspaceEdit: false });
  assert.match((await off.ws.run('ws_edit', { path: 'src/app.js', old_text: 'a', new_text: 'b' })).result, /off in the protection/);
  assert.ok(!off.ws.tools().some((t) => t.function.name === 'ws_edit'));
  const noRead = setup({ allowFileRead: false });
  assert.strictEqual((await noRead.ws.run('ws_tree', {})).ok, false);
  let asked = 0;
  const deny = setup({ confirmWorkspaceEdits: true }, { confirmEdit: async (title, detail) => { asked += 1; assert.match(detail, /return x - y/); return false; } });
  const r = await deny.ws.run('ws_edit', { path: 'src/app.js', old_text: 'return x - y;', new_text: 'return x + y;' });
  assert.deepStrictEqual([asked, r.ok], [1, false]);
  assert.match(fs.readFileSync(path.join(deny.dir, 'src', 'app.js'), 'utf8'), /x - y/);
});

test('the test command runs only when switched on, and only the owner command', async () => {
  const calls = [];
  const deps = { runCommand: async (cmd, cwd) => { calls.push([cmd, path.basename(cwd).startsWith('ws-')]); return { ok: false, output: 'AssertionError' }; } };
  const off = setup({ workspaceTestCommand: 'npm test' }, deps);
  assert.strictEqual((await off.ws.run('ws_test', {})).ok, false);
  const on = setup({ workspaceTestCommand: 'npm test', allowWorkspaceCommand: true }, deps);
  const r = await on.ws.run('ws_test', {});
  assert.match(r.result, /FAILED[\s\S]*AssertionError/);
  assert.deepStrictEqual(calls, [['npm test', true]]);
  assert.ok(on.ws.tools().some((t) => t.function.name === 'ws_test'));
});

test('the diff preview shows only what changed', () => {
  assert.strictEqual(diffPreview('a\nb\nc', 'a\nB\nc'), '@@ line 2 @@\n- b\n+ B');
  // read-only tools (tree, search, find, read, read_result) are always shown; edit/write/test add to them
  assert.ok(toolDefinitions(true, true).length === 10 && toolDefinitions(false, false).length === 6);
});

test('an edit that changes nothing is not called a change and shows the lines', async () => {
  const { dir, ws } = setup();
  const file = path.join(dir, 'end.js');
  fs.writeFileSync(file, 'f(() => {\n    });\n  }\n}\n');
  const r = await ws.run('ws_edit', { path: 'end.js', old_text: '    });\n    }\n}', new_text: '    });\n  }\n}' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.edit, undefined);
  assert.match(r.result, /Nothing changed[\s\S]*3 {4}\}\n4 {2}\}/);
  const fixed = await ws.run('ws_edit', { path: 'end.js', old_text: '    });\n  }\n}', new_text: '    });\n}' });
  assert.strictEqual(fixed.ok, true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'f(() => {\n    });\n}\n');
});

test('an edit survives wrong indentation and Windows line endings; a miss shows the closest line', async () => {
  const { ws, dir } = setup();
  const file = path.join(dir, 'src', 'app.js');
  const r = await ws.run('ws_edit', { path: 'src/app.js', old_text: '    return x - y;', new_text: '    return x + y;' });
  assert.strictEqual(r.ok, true);
  assert.match(fs.readFileSync(file, 'utf8'), /\n {2}return x \+ y;\n/); // the file's own two-space indentation is kept
  fs.writeFileSync(file, 'one\r\ntwo\r\nthree\r\n');
  assert.strictEqual((await ws.run('ws_edit', { path: 'src/app.js', old_text: 'two\nthree', new_text: 'TWO\nTHREE' })).ok, true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'one\r\nTWO\r\nTHREE\r\n');
  fs.writeFileSync(file, 'alpha\n  const value = compute(1);\nomega\n');
  const miss = await ws.run('ws_edit', { path: 'src/app.js', old_text: 'const value = compute(2);', new_text: 'x' });
  assert.match(miss.result, /was not found/);
  assert.match(miss.result, /closest line is 2/);
});

test('the agent that changed files is sent back to run the tests, and the result decides "verified"', async () => {
  const { createEngine } = require('../src/main/engine');
  const calls = [];
  const fakeWs = {
    enabled: () => true, root: () => 'P:/proj', canEdit: () => true, canTest: () => true, tools: () => [],
    run: async (name) => { calls.push(name); return name === 'ws_edit' ? { ok: true, result: 'changed a.js', edit: { id: 'x', path: 'a.js', created: false, preview: '' } } : { ok: true, result: 'passed' }; },
  };
  const script = [
    { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'a.js', old_text: 'a', new_text: 'b' } } }] },
    { content: 'Done, I fixed it.' }, // no test run yet: it is sent back
    { content: '', toolCalls: [{ function: { name: 'ws_test', arguments: {} } }] },
    { content: 'Fixed and the tests pass.' }, // any change gets one review of the task requirements first
    { content: 'Reviewed: every requirement is covered.' },
  ];
  let i = 0;
  const eng = createEngine({ workspace: fakeWs, getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }), dataDir: tmp(), chat: async () => script[i++] });
  const events = [];
  await eng.run({ title: 'Fix', role: 'agent', goal: 'fix', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false }, (e) => events.push(e));
  assert.deepStrictEqual(calls, ['ws_edit', 'ws_test']);
  const done = events.at(-1);
  assert.deepStrictEqual([done.type, done.verified, done.edits], ['done', true, ['a.js']]);
  assert.ok(events.some((e) => e.type === 'edit'));
});

test('a file that cannot be read right after an edit does not end the run', async () => {
  const { createEngine } = require('../src/main/engine');
  const fakeWs = {
    enabled: () => true, root: () => 'P:/proj', canEdit: () => true, canTest: () => true, tools: () => [],
    readText: () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); },
    run: async (name) => (name === 'ws_edit' ? { ok: true, result: 'changed a.js', edit: { id: 'x', path: 'a.js', created: false, preview: '' } } : { ok: true, result: 'passed' }),
  };
  const script = [
    { content: '', toolCalls: [{ function: { name: 'ws_edit', arguments: { path: 'a.js', old_text: 'a', new_text: 'b' } } }] },
    { content: '', toolCalls: [{ function: { name: 'ws_test', arguments: {} } }] },
    { content: 'Fixed and the tests pass.' }, { content: 'Reviewed: every requirement is covered.' },
  ];
  let i = 0;
  const eng = createEngine({ workspace: fakeWs, getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }), dataDir: tmp(), chat: async () => script[i++] });
  const events = [];
  await eng.run({ title: 'Fix', role: 'agent', goal: 'fix', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false }, (e) => events.push(e));
  assert.deepStrictEqual([events.at(-1).type, events.at(-1).verified], ['done', true]);
});

test('discard deletes a file inside the folder; outside the folder or with edits off it refuses', async () => {
  const { ws, dir } = setup();
  fs.writeFileSync(path.join(dir, 'src', 'scratch.tmp.test.js'), 'x');
  assert.deepStrictEqual(ws.discard('src/scratch.tmp.test.js'), { ok: true });
  assert.ok(!fs.existsSync(path.join(dir, 'src', 'scratch.tmp.test.js')));
  assert.strictEqual(ws.discard('src/missing.tmp.test.js').ok, false);
  const outside = path.join(path.dirname(dir), 'outside-' + path.basename(dir) + '.txt');
  fs.writeFileSync(outside, 'keep');
  assert.strictEqual(ws.discard('../' + path.basename(outside)).ok, false);
  assert.ok(fs.existsSync(outside));
  fs.rmSync(outside, { force: true });
  fs.writeFileSync(path.join(dir, 'src', 'keep.tmp.test.js'), 'y');
  const off = setup({ allowWorkspaceEdit: false });
  fs.writeFileSync(path.join(off.dir, 'src', 'keep.tmp.test.js'), 'y');
  assert.strictEqual(off.ws.discard('src/keep.tmp.test.js').ok, false);
  assert.ok(fs.existsSync(path.join(off.dir, 'src', 'keep.tmp.test.js')));
});

test('read-only folders of a run refuse ws_write and ws_edit in any letter case', async () => {
  const { ws, dir } = setup();
  const msg = 'this folder is read-only: it holds the original files and the requirement tests';
  const names = ['.HUB-ORIG/a.js', '.Hub-Accept/R1.cjs', '.HUB-TMP/x', '.HUB-RUN-ab.cjs'];
  for (const p of names) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x = 1;\n');
    const w = await ws.run('ws_write', { path: p, content: 'y = 2;\n' });
    assert.strictEqual(w.ok, false, p);
    assert.strictEqual(w.result, msg, p);
    const e = await ws.run('ws_edit', { path: p, old_text: 'x = 1;', new_text: 'x = 3;' });
    assert.strictEqual(e.ok, false, p);
    assert.strictEqual(e.result, msg, p);
    assert.strictEqual(fs.readFileSync(full, 'utf8'), 'x = 1;\n', p);
  }
});

test('hideFiles renames project files to .hub-off and restore brings them back', async () => {
  const { ws, dir } = setup();
  const restore = ws.hideFiles(['src/app.js']);
  assert.ok(!fs.existsSync(path.join(dir, 'src', 'app.js')));
  assert.ok(fs.existsSync(path.join(dir, 'src', 'app.js.hub-off')));
  await restore();
  assert.ok(fs.existsSync(path.join(dir, 'src', 'app.js')));
  assert.ok(!fs.existsSync(path.join(dir, 'src', 'app.js.hub-off')));
  assert.match(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), /function add/);
});

test('hideFiles skips paths outside the project, missing paths, .hub- folders and the project root', async () => {
  const { ws, dir } = setup();
  const outsideDir = tmp();
  fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'outside');
  const rel = path.relative(dir, path.join(outsideDir, 'keep.txt')).split(path.sep).join('/');
  fs.mkdirSync(path.join(dir, '.hub-accept'));
  fs.writeFileSync(path.join(dir, '.hub-accept', 'R1.cjs'), 'x');
  const restore = ws.hideFiles([rel, 'src/missing.js', '.hub-accept/R1.cjs', '', '.', 'src/app.js']);
  assert.ok(fs.existsSync(path.join(outsideDir, 'keep.txt')));
  assert.ok(fs.existsSync(path.join(dir, '.hub-accept', 'R1.cjs')));
  assert.ok(fs.existsSync(path.join(dir, 'src', 'app.js.hub-off')));
  assert.ok(fs.existsSync(dir));
  await restore();
  assert.ok(fs.existsSync(path.join(dir, 'src', 'app.js')));
});

test('restore does not overwrite a file that now has the original name', async () => {
  const { ws, dir } = setup();
  const restore = ws.hideFiles(['src/app.js']);
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'new content');
  await restore();
  assert.strictEqual(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), 'new content');
  assert.ok(fs.existsSync(path.join(dir, 'src', 'app.js.hub-off')));
});

test('tools() has ws_check and ws_dispute only with agentGate on, at the end of the list', () => {
  const off = setup({ agentGate: false });
  assert.ok(!off.ws.tools().some((t) => ['ws_check', 'ws_dispute'].includes(t.function.name)));
  const on = setup({ agentGate: true });
  const names = on.ws.tools().map((t) => t.function.name);
  assert.deepStrictEqual(names.slice(-2), ['ws_check', 'ws_dispute']);
  const dispute = on.ws.tools().find((t) => t.function.name === 'ws_dispute');
  assert.deepStrictEqual(dispute.function.parameters.required, ['id', 'reason']);
  assert.deepStrictEqual(Object.keys(dispute.function.parameters.properties), ['id', 'reason']);
  const withGate = toolDefinitions(false, false, false, { gate: true }).map((t) => t.function.name);
  assert.deepStrictEqual(withGate, ['ws_tree', 'ws_search', 'ws_find', 'ws_read', 'ws_read_result', 'ws_task', 'ws_check', 'ws_dispute']);
});

test('root override: root() follows the override, realRoot() stays the settings folder; a linked junk folder is not shown', async () => {
  const { ws, dir } = setup();
  const other = tmp();
  fs.writeFileSync(path.join(other, 'o.js'), 'o\n');
  dirLink(dir, path.join(other, 'venv'));
  const fs2 = require('fs');
  const realDir = fs2.realpathSync(dir);
  const realOther = fs2.realpathSync(other);
  assert.equal(ws.root(), realDir);
  assert.equal(ws.realRoot(), realDir);
  ws.setRootOverride(other);
  assert.equal(ws.root(), realOther);
  assert.equal(ws.realRoot(), realDir, 'realRoot must not follow the override');
  const tree = (await ws.run('ws_tree', {})).result;
  assert.match(tree, /o\.js/);
  assert.doesNotMatch(tree, /venv/);
  ws.setRootOverride(null);
  assert.equal(ws.root(), realDir);
});

// hideFiles keeps a journal, so that a later run can give back what an interrupted one left as *.hub-off
function journalled() {
  const { ws, dir, settings } = setup();
  const cp = path.join(tmp(), 'cp');
  const make = () => createWorkspace({ getSettings: () => settings, checkpointDir: cp });
  const journals = () => (fs.existsSync(cp) ? fs.readdirSync(cp).filter((n) => !n.endsWith('.json')) : []);
  const app = path.join(dir, 'src', 'app.js');
  return { dir, cp, make, journals, app, ws: make() };
}
const deadPid = () => require('child_process').spawnSync(process.execPath, ['-e', '']).pid;
const setPid = (cp, name, pid) => {
  const file = path.join(cp, name);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), pid }));
};

test('hideFiles journals what it hid; restore removes the journal; checkpoints are not disturbed', async () => {
  const { ws, journals, cp, app } = journalled();
  const restore = ws.hideFiles(['src/app.js']);
  assert.strictEqual(journals().length, 1);
  const rec = JSON.parse(fs.readFileSync(path.join(cp, journals()[0]), 'utf8'));
  assert.strictEqual(rec.pid, process.pid);
  assert.deepStrictEqual(rec.pairs, [{ from: fs.realpathSync(path.dirname(app)) + path.sep + 'app.js', to: fs.realpathSync(path.dirname(app)) + path.sep + 'app.js.hub-off' }]);
  assert.deepStrictEqual(ws.listCheckpoints(), []);
  assert.deepStrictEqual(await restore(), []);
  assert.deepStrictEqual(journals(), []);
});

test('restoreHidden gives back the files of a dead process', () => {
  const { ws, make, journals, cp, app } = journalled();
  ws.hideFiles(['src/app.js']);
  setPid(cp, journals()[0], deadPid());
  assert.deepStrictEqual(make().restoreHidden(), { restored: ['src/app.js'], left: [] });
  assert.ok(fs.existsSync(app) && !fs.existsSync(`${app}.hub-off`));
  assert.deepStrictEqual(journals(), []);
});

test('restoreHidden leaves what a live call holds: its own active one and one of another live process', () => {
  const { ws, make, journals, cp, app } = journalled();
  ws.hideFiles(['src/app.js']);
  assert.deepStrictEqual(make().restoreHidden(), { restored: [], left: [] });
  setPid(cp, journals()[0], process.ppid);
  assert.deepStrictEqual(make().restoreHidden(), { restored: [], left: [] });
  assert.ok(!fs.existsSync(app) && fs.existsSync(`${app}.hub-off`));
});

test('restoreHidden does not overwrite a taken name: it is left and tried again later', async () => {
  const { ws, journals, app } = journalled();
  const restore = ws.hideFiles(['src/app.js']);
  fs.writeFileSync(app, 'new content');
  assert.deepStrictEqual(await restore(), ['src/app.js']);
  assert.strictEqual(journals().length, 1);
  assert.deepStrictEqual(ws.restoreHidden(), { restored: [], left: ['src/app.js'] });
  assert.strictEqual(fs.readFileSync(app, 'utf8'), 'new content');
  // hiding the new file must not overwrite the hidden copy of the old one
  const again = ws.hideFiles(['src/app.js']);
  assert.match(fs.readFileSync(`${app}.hub-off`, 'utf8'), /function add/);
  await again();
  fs.rmSync(app);
  assert.deepStrictEqual(ws.restoreHidden(), { restored: ['src/app.js'], left: [] });
  assert.match(fs.readFileSync(app, 'utf8'), /function add/);
  assert.deepStrictEqual(journals(), []);
});

test('restoreHidden does not touch a .hub-off without a journal, nor files outside the project folder', () => {
  const { dir, cp, make } = journalled();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'o.js.hub-off'), 'outside');
  fs.writeFileSync(path.join(dir, 'src', 'mine.js.hub-off'), 'the owner made this');
  fs.mkdirSync(cp);
  fs.writeFileSync(path.join(cp, 'hidden-x.journal'), JSON.stringify({ pid: deadPid(), pairs: [{ from: path.join(outside, 'o.js'), to: path.join(outside, 'o.js.hub-off') }] }));
  assert.deepStrictEqual(make().restoreHidden(), { restored: [], left: [] });
  assert.ok(fs.existsSync(path.join(outside, 'o.js.hub-off')) && !fs.existsSync(path.join(outside, 'o.js')));
  assert.ok(fs.existsSync(path.join(dir, 'src', 'mine.js.hub-off')) && !fs.existsSync(path.join(dir, 'src', 'mine.js')));
});

test('hideFiles hides as before when the journal cannot be written or there is no checkpointDir', async () => {
  const { dir, settings } = setup();
  const blocked = path.join(tmp(), 'file');
  fs.writeFileSync(blocked, 'x'); // a file where the folder of the journal should be
  for (const checkpointDir of [path.join(blocked, 'cp'), undefined]) {
    const ws = createWorkspace({ getSettings: () => settings, checkpointDir });
    const restore = ws.hideFiles(['src/app.js']);
    assert.ok(fs.existsSync(path.join(dir, 'src', 'app.js.hub-off')));
    assert.deepStrictEqual(await restore(), []);
    assert.ok(fs.existsSync(path.join(dir, 'src', 'app.js')));
    assert.deepStrictEqual(ws.restoreHidden(), { restored: [], left: [] });
  }
});

test('ws_test stopped at the time limit says so and carries timedOut; a plain red run does not', async () => {
  const slow = { runCommand: async () => { await new Promise((r) => setTimeout(r, 80)); return { ok: false, output: 'partial output\n(stopped: time limit)' }; } };
  const on = { allowWorkspaceCommand: true, workspaceTestCommand: 'node --test' };
  const late = await setup({ ...on, testTimeoutSec: 0.05 }, slow).ws.run('ws_test', {});
  assert.deepStrictEqual([late.ok, late.timedOut], [false, true]);
  assert.match(late.result, /^the tests did not finish within 0\.05 s and were stopped; this is not a test failure\n/);
  assert.match(late.result, /partial output/);
  assert.doesNotMatch(late.result, /FAILED/);
  const red = await setup({ ...on, testTimeoutSec: 30 }, { runCommand: async () => ({ ok: false, output: 'AssertionError' }) }).ws.run('ws_test', {});
  assert.deepStrictEqual([red.ok, red.timedOut], [false, undefined]);
  assert.match(red.result, /^FAILED\n/);
});
