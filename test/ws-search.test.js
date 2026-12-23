const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace, toolDefinitions } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { createFilePack } = require('../src/main/filepack');
const { dirLink, FILE_LINKS } = require('./links');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wss-'));

function setup() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const x = 1;\nneedle here\n');
  fs.writeFileSync(path.join(dir, 'src', 'deep', 'b.js'), 'needle deep\n');
  fs.writeFileSync(path.join(dir, 'src', 'notes.txt'), 'needle in txt\n');
  fs.writeFileSync(path.join(dir, 'docs', 'c.md'), 'foo1 and needle\n');
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'x.js'), 'needle junk\n');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRETWORD=abc\n');
  fs.writeFileSync(path.join(dir, 'src', 'myapp.test.js'), 'test body\n');
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
  return { ws, dir };
}

test('ws_search: regex finds lines, a bad regex is an error', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_search', { query: 'fo+\\d', regex: 'true' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.result, 'docs/c.md:1: foo1 and needle');
  const bad = await ws.run('ws_search', { query: '(', regex: true });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.result, /^bad regex: /);
});

test('ws_search: a query longer than 300 characters is refused', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_search', { query: 'a'.repeat(301) });
  assert.strictEqual(r.ok, false);
});

test('ws_search: glob filters by path when it has a slash, by name when not', async () => {
  const { ws } = setup();
  const deep = (await ws.run('ws_search', { query: 'needle', glob: 'src/**/*.js' })).result.split('\n');
  assert.deepStrictEqual(deep.sort(), ['src/a.js:2: needle here', 'src/deep/b.js:1: needle deep'].sort());
  const md = (await ws.run('ws_search', { query: 'needle', glob: '*.md' })).result;
  assert.strictEqual(md, 'docs/c.md:1: foo1 and needle');
  const star = (await ws.run('ws_search', { query: 'needle', glob: 'src/*.js' })).result.split('\n');
  assert.strictEqual(star.length, 1);
  assert.match(star[0], /^src\/a\.js:/);
});

test('ws_search: max limits the matches; the number may come as text', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'many.txt'), Array.from({ length: 250 }, () => 'hit').join('\n'));
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
  assert.strictEqual((await ws.run('ws_search', { query: 'hit', max: '5' })).result.split('\n').length, 5);
  assert.strictEqual((await ws.run('ws_search', { query: 'hit' })).result.split('\n').length, 60);
  assert.strictEqual((await ws.run('ws_search', { query: 'hit', max: 500 })).result.split('\n').length, 200);
});

test('ws_search: output format is file:line: text; nothing found; secrets and junk folders are skipped', async () => {
  const { ws } = setup();
  assert.strictEqual((await ws.run('ws_search', { query: 'zzz-none' })).result, 'nothing found');
  assert.strictEqual((await ws.run('ws_search', { query: 'secretword' })).result, 'nothing found');
  assert.strictEqual((await ws.run('ws_search', { query: 'SECRETWORD' })).result, 'nothing found');
  const all = (await ws.run('ws_search', { query: 'needle' })).result;
  assert.doesNotMatch(all, /node_modules/);
  assert.match(all, /^src\/a\.js:2: needle here$/m);
});

test('ws_find: a plain part of the name, case-insensitive; secrets and junk folders are skipped', async () => {
  const { ws } = setup();
  assert.strictEqual((await ws.run('ws_find', { pattern: 'MYAPP' })).result, 'src/myapp.test.js');
  assert.strictEqual((await ws.run('ws_find', { pattern: 'env' })).result, 'nothing found');
  assert.strictEqual((await ws.run('ws_find', { pattern: 'junk' })).result, 'nothing found');
  assert.strictEqual((await ws.run('ws_find', { pattern: '' })).ok, false);
});

test('ws_find: a glob matches by name without a slash and by path with one', async () => {
  const { ws } = setup();
  assert.strictEqual((await ws.run('ws_find', { pattern: '*.md' })).result, 'docs/c.md');
  const js = (await ws.run('ws_find', { pattern: 'src/**/*.js' })).result.split('\n').sort();
  assert.deepStrictEqual(js, ['src/a.js', 'src/deep/b.js', 'src/myapp.test.js']);
  assert.strictEqual((await ws.run('ws_find', { pattern: '*.test.js' })).result, 'src/myapp.test.js');
});

test('ws_find: max limits the paths; the default is 100', async () => {
  const dir = tmp();
  for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), 'x');
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true };
  const ws = createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
  assert.strictEqual((await ws.run('ws_find', { pattern: 'f', max: '2' })).result.split('\n').length, 2);
  assert.strictEqual((await ws.run('ws_find', { pattern: 'f' })).result.split('\n').length, 5);
});

test('toolDefinitions: number, boolean and array parameters get their JSON-schema types', () => {
  const defs = toolDefinitions(false, false);
  const search = defs.find((d) => d.function.name === 'ws_search').function.parameters.properties;
  assert.strictEqual(search.regex.type, 'boolean');
  assert.strictEqual(search.max.type, 'number');
  assert.strictEqual(search.query.type, 'string');
  const read = defs.find((d) => d.function.name === 'ws_read').function.parameters;
  assert.deepStrictEqual(read.properties.reads.items, { type: 'object' });
  assert.strictEqual(read.properties.reads.type, 'array');
  assert.deepStrictEqual(read.required, []);
  assert.ok(defs.some((d) => d.function.name === 'ws_find'));
  assert.ok(defs.some((d) => d.function.name === 'ws_read_result'));
});

test('ws_search: a path that names a file searches that file only', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_search', { query: 'needle', path: 'src/a.js' });
  assert.deepStrictEqual([r.ok, r.result], [true, 'src/a.js:2: needle here']);
  assert.strictEqual((await ws.run('ws_search', { query: 'absent', path: 'src/a.js' })).result, 'nothing found');
});

test('ws_search: a path that does not exist is an error, not "nothing found"', async () => {
  const { ws } = setup();
  const r = await ws.run('ws_search', { query: 'needle', path: 'src/none.js' });
  assert.strictEqual(r.ok, false);
  assert.match(r.result, /^no such file or folder: src\/none\.js/);
});

test('ws_search: a file outside the project is refused, as a folder is', async () => {
  const { ws, dir } = setup();
  const out = tmp();
  fs.writeFileSync(path.join(out, 'o.txt'), 'needle outside\n');
  for (const p of [path.relative(dir, path.join(out, 'o.txt')), path.relative(dir, out)]) {
    const r = await ws.run('ws_search', { query: 'needle', path: p });
    assert.deepStrictEqual([r.ok, r.result], [false, 'this path is outside the project folder']);
  }
});

test('ws_search, ws_find: a file with secrets named directly is not searched or named', async () => {
  const { ws } = setup();
  for (const [tool, args] of [['ws_search', { query: 'SECRETWORD' }], ['ws_find', { pattern: 'env' }]]) {
    const r = await ws.run(tool, { ...args, path: '.env' });
    assert.strictEqual(r.ok, false, tool);
    assert.match(r.result, /holds secrets/);
  }
});

test('ws_search, ws_find: a file with secrets is not searched or named, also through a file link', { skip: FILE_LINKS }, async () => {
  const { ws, dir } = setup();
  fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'src', 'plain.txt'));
  for (const p of ['.env', 'src/plain.txt']) {
    for (const [tool, args] of [['ws_search', { query: 'SECRETWORD' }], ['ws_find', { pattern: 'env' }]]) {
      const r = await ws.run(tool, { ...args, path: p });
      assert.strictEqual(r.ok, false, `${tool} ${p}`);
      assert.match(r.result, /holds secrets/);
    }
  }
});

test('ws_search: a skipped folder is not walked into; named directly, a file in it is searched as its folder is', async () => {
  const { ws } = setup();
  assert.ok(!(await ws.run('ws_search', { query: 'junk' })).result.includes('node_modules'));
  for (const p of ['node_modules/pkg', 'node_modules/pkg/x.js']) {
    assert.strictEqual((await ws.run('ws_search', { query: 'junk', path: p })).result, 'node_modules/pkg/x.js:1: needle junk');
  }
});

test('ws_search: a link to a file outside the project is refused', { skip: FILE_LINKS }, async () => {
  const { ws, dir } = setup();
  const out = tmp();
  fs.writeFileSync(path.join(out, 'o.txt'), 'needle outside\n');
  fs.symlinkSync(path.join(out, 'o.txt'), path.join(dir, 'file-link'));
  const r = await ws.run('ws_search', { query: 'needle', path: 'file-link' });
  assert.deepStrictEqual([r.ok, r.result], [false, 'this path is outside the project folder']);
});

test('ws_search: a link to a folder outside the project is refused', async () => {
  const { ws, dir } = setup();
  const out = tmp();
  fs.writeFileSync(path.join(out, 'o.txt'), 'needle outside\n');
  dirLink(out, path.join(dir, 'dir-link'));
  for (const p of ['dir-link', 'dir-link/o.txt']) {
    const r = await ws.run('ws_search', { query: 'needle', path: p });
    assert.deepStrictEqual([r.ok, r.result], [false, 'this path is outside the project folder'], p);
  }
});

test('ws_search: one file that cannot be searched says why', async () => {
  const { ws, dir } = setup();
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([110, 0, 1]));
  fs.writeFileSync(path.join(dir, 'big.txt'), 'needle\n'.repeat(70000));
  assert.match((await ws.run('ws_search', { query: 'n', path: 'bin.dat' })).result, /not a text file/);
  assert.match((await ws.run('ws_search', { query: 'n', path: 'big.txt' })).result, /too large to search/);
  assert.match((await ws.run('ws_search', { query: 'needle', path: 'src/a.js', glob: '*.md' })).result, /does not match the glob/);
});

test('ws_find and ws_tree given a file', async () => {
  const { ws } = setup();
  assert.strictEqual((await ws.run('ws_find', { pattern: 'a.js', path: 'src/a.js' })).result, 'src/a.js');
  const t = await ws.run('ws_tree', { path: 'src/a.js' });
  assert.deepStrictEqual([t.ok, t.result], [false, 'src/a.js is a file, not a folder: read it with ws_read']);
});

test('ws_search: a folder search says how many large files it left out; binary files are not named', async () => {
  const { ws, dir } = setup();
  fs.writeFileSync(path.join(dir, 'src', 'bin.dat'), Buffer.from([110, 0, 1]));
  assert.strictEqual((await ws.run('ws_search', { query: 'absent', path: 'src' })).result, 'nothing found');
  fs.writeFileSync(path.join(dir, 'src', 'big.txt'), 'needle\n'.repeat(70000));
  assert.strictEqual((await ws.run('ws_search', { query: 'absent', path: 'src' })).result, 'nothing found\n(1 file(s) over 400 KB not searched)');
  assert.match((await ws.run('ws_search', { query: 'needle', path: 'src' })).result, /a\.js:2: needle here[\s\S]*\n\(1 file\(s\) over 400 KB not searched\)$/);
});

test('ws_search: the time limit is said', async (t) => {
  const { ws } = setup();
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 6000));
  const r = await ws.run('ws_search', { query: 'needle' });
  assert.strictEqual(r.result, 'nothing found\n(time limit: the search is not finished, narrow the path)');
});

test('ws_read: a start past the end says the length, and is not noted as a read part', async () => {
  const { ws } = setup();
  const args = { path: 'src/a.js', start: '50' };
  const r = await ws.run('ws_read', args);
  assert.deepStrictEqual([r.ok, r.result], [true, '(nothing to show: the file has 3 lines, start=50 is past its end)']);
  const pack = createFilePack(() => 'text');
  pack.noteRead(args, r.ok, r.result);
  const many = await ws.run('ws_read', { reads: [args] });
  pack.noteRead({ reads: [args] }, many.ok, many.result);
  assert.strictEqual(pack.block(1000).text, '');
});

test('ws_tree: a folder that cannot be read says why, not "(empty)"', async (t) => {
  const { ws } = setup();
  t.mock.method(fs, 'readdirSync', () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  const r = await ws.run('ws_tree', { path: 'docs' });
  assert.deepStrictEqual([r.ok, r.result], [false, 'the folder docs cannot be read: EACCES']);
});
