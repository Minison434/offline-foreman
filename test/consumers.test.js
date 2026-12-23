'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exportView, changedNames, importUses, createConsumerCheck } = require('../src/main/consumers');

const names = (before, after) => changedNames(before, after).map((c) => c.name + ':' + c.state);
const uses = (text, spec) => importUses(text).find((u) => u.spec === spec);
const set = (u) => (u.names === '*' ? '*' : [...u.names].sort());

test('exportView: CJS', () => {
  const v = exportView(`
    // module.exports.fake1 = 1
    const s = 'exports.fake2 = 2'; const t = \`module.exports = { fake3 }\`;
    /* exports.fake4 = 3 */
    function a(x, y = 1) { return /exports.fake5 = }/.test(x); }
    class K { constructor(p) {} run(q) {} #hidden() {} }
    module.exports = { a, b: (z) => z, c(m, n) {}, K, V: 10 };
    module.exports.x = function (u) {};
    exports.y = 5;
  `);
  assert.deepStrictEqual([...v.keys()].sort(), ['K', 'V', 'a', 'b', 'c', 'x', 'y']);
  assert.strictEqual(v.get('a'), '(x,y=1)');
  assert.strictEqual(v.get('b'), '(z)');
  assert.strictEqual(v.get('c'), '(m,n)');
  assert.match(v.get('K'), /run\(q\)/);
  assert.doesNotMatch(v.get('K'), /hidden/);
  assert.strictEqual(v.get('V'), '');
  assert.strictEqual(exportView('module.exports = function (a) {};').get('default'), '(a)');
  assert.strictEqual(exportView('function f(q){}\nmodule.exports = f;\n').get('default'), '(q)');
  assert.ok(exportView('module.exports = class Z {}').has('default'));
});

test('exportView: ESM and TS', () => {
  const v = exportView(`
    export function f(a) {}
    export async function g(b, c) {}
    export class C { m() {} }
    export const k = 1, h = async x => x
    export let l; export var w = 2
    export type T = { a: string }
    export interface I { b: number }
    export enum E { A }
    export default function (d) {}
    const a1 = 1, b1 = 2;
    export { a1, b1 as c1 };
    export { z as zz } from './z';
    export * from './all';
  `);
  assert.deepStrictEqual([...v.keys()].sort(),
    ['*:./all', 'C', 'E', 'I', 'T', 'a1', 'c1', 'default', 'f', 'g', 'h', 'k', 'l', 'w', 'zz']);
  assert.strictEqual(v.get('g'), '(b,c)');
  assert.strictEqual(v.get('h'), '(x)');
  assert.strictEqual(v.get('default'), '(d)');
});

test('changedNames', () => {
  const before = 'const N = 1;\nfunction a(x, y) { return 1; }\nfunction b() {}\nmodule.exports = { a, b, N };';
  const body = '// new\nconst N = 2;\nfunction b() { return 5 }\nfunction a(\n  x, // first\n  y,\n) { return x + y; }\nmodule.exports = {\n  N: N,\n  b: b,\n  a: a,\n  added: 1,\n};';
  assert.deepStrictEqual(names(before, body), []);
  assert.deepStrictEqual(names(before, 'module.exports = { N: 1, a(x) {}, };'), ['a:changed', 'b:removed']);
  assert.deepStrictEqual(names(before, null), ['N:removed', 'a:removed', 'b:removed']);
  assert.deepStrictEqual(names('module.exports = { a(x) {} }', 'function a(x) {}\nmodule.exports = { a };'), []);
});

test('importUses: CJS', () => {
  assert.deepStrictEqual(set(uses("const {a, b: c} = require('./s'); c();", './s')), ['a', 'b']);
  assert.deepStrictEqual(set(uses("const m = require('./s');\nm.a(); m['b']; `${m.c}`;", './s')), ['a', 'b', 'c']);
  assert.deepStrictEqual(set(uses("require('./s').a();", './s')), ['a']);
  assert.deepStrictEqual(set(uses("const f = require('./s'); f(1);", './s')), ['default']);
  assert.strictEqual(set(uses("const m = require('./s'); use(m);", './s')), '*');
  assert.strictEqual(set(uses("const m = require('./s');\nfunction g() { return m }", './s')), '*');
  assert.strictEqual(set(uses("use(require('./s'));", './s')), '*');
  assert.strictEqual(uses("// require('./s')\nconst x = \"require('./s')\";", './s'), undefined);
  assert.strictEqual(uses("module.exports = require('./s');", './s').reexport, 'all');
  assert.strictEqual(uses("module.exports = { ...require('./s'), z: 1 };", './s').reexport, 'all');
  assert.deepStrictEqual([...uses("const {a} = require('./s'); module.exports = { q: a };", './s').reexport], [['q', 'a']]);
});

test('importUses: ESM', () => {
  assert.deepStrictEqual(set(uses("import d from './s';", './s')), ['default']);
  assert.deepStrictEqual(set(uses("import d, {a as b, c} from './s';", './s')), ['a', 'c', 'default']);
  assert.deepStrictEqual(set(uses("import * as ns from './s'; ns.x(); ns.y;", './s')), ['x', 'y']);
  assert.strictEqual(set(uses("import * as ns from './s'; go(ns);", './s')), '*');
  assert.deepStrictEqual([...uses("export {a as b} from './s';", './s').reexport], [['b', 'a']]);
  assert.strictEqual(uses("export * from './s';", './s').reexport, 'all');
});

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cons-'));
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  const read = (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } };
  const check = createConsumerCheck({ root, read });
  const rm = (rel) => fs.rmSync(path.join(root, rel));
  return { root, put, rm, check, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const paths = (r) => r.items.map((i) => i.path).sort();

test('report: changed name, opened and other-name consumers skipped', async (t) => {
  const p = project({
    'src/a.js': 'function add(x) {}\nfunction sub(x) {}\nmodule.exports = { add, sub };',
    'src/b.js': "const { add } = require('./a');\nadd(1);",
    'src/c.js': "const { sub } = require('./a.js');",
    'src/d.js': "const a = require('./a');\na.add(2);",
    'src/e.js': "const a = require('./a');\nrun(a);",
  });
  t.after(p.done);
  p.check.before('./src/a.js');
  p.put('src/a.js', 'function add(x, y) {}\nfunction sub(x) {}\nmodule.exports = { add, sub };');
  p.check.before('src\\a.js');
  const r = await p.check.report(new Set(['./src/a.js', 'src\\d.js']));
  assert.deepStrictEqual(paths(r), ['src/b.js', 'src/e.js']);
  assert.deepStrictEqual(r.items[0], { path: 'src/b.js', from: 'src/a.js', names: ['add'], state: 'changed' });
  assert.match(r.text, /^These files use what you changed or removed and you have not opened them:\n- src\/b\.js uses `add` of src\/a\.js \(changed\)\n/);
  assert.match(r.text, /\nOpen each one and update it if it needs it\.$/);
});

test('report: body and comments only, new file, non-js -> empty', async (t) => {
  const p = project({
    'a.js': 'exports.f = (x) => 1;',
    'b.js': "require('./a').f();",
    'n.md': 'x',
  });
  t.after(p.done);
  p.check.before('a.js');
  p.check.before('new.js');
  p.check.before('n.md');
  p.put('a.js', '// hi\nexports.f = (x) => { return 2; };');
  p.put('new.js', 'exports.z = 1;');
  p.put('n.md', 'y');
  assert.deepStrictEqual(await p.check.report(new Set()), { items: [], text: '' });
});

test('report: barrel chain with cycle', async (t) => {
  const p = project({
    'lib/a.js': 'export function add(x) {}',
    'lib/index.js': "export * from './a';\nexport * from './loop';",
    'lib/loop.js': "export * from './index';",
    'lib/named.js': "export { add as plus } from './a';",
    'app.js': "import { add } from './lib';\nadd(1);",
    'app2.js': "import { plus } from './lib/named';",
    'app3.js': "import { other } from './lib';",
  });
  t.after(p.done);
  p.check.before('lib/a.js');
  p.put('lib/a.js', 'export function add(x, y) {}');
  const r = await p.check.report(new Set(['lib/a.js']));
  assert.deepStrictEqual(paths(r), ['app.js', 'app2.js', 'lib/named.js']);
});

test('report: CJS barrel and default function', async (t) => {
  const p = project({
    'a.js': 'module.exports = function go(x) {};',
    'idx.js': "module.exports = require('./a');",
    'use.js': "const go = require('./idx');\ngo(1);",
  });
  t.after(p.done);
  p.check.before('a.js');
  p.put('a.js', 'module.exports = function go(x, y) {};');
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['use.js']);
});

test('report: deleted file, index.js folder', async (t) => {
  const p = project({
    'src/util/index.js': 'exports.trim = (s) => s;',
    'src/x.js': "const u = require('./util');\nu.trim('a');",
    'src/y.js': "const { trim } = require('./util/index');",
    'src/z.js': "const q = require('./other');",
  });
  t.after(p.done);
  p.check.before('src/util/index.js');
  p.rm('src/util/index.js');
  const r = await p.check.report(new Set());
  assert.deepStrictEqual(paths(r), ['src/x.js', 'src/y.js']);
  assert.strictEqual(r.items[0].state, 'removed');
});

test('report: removed export star', async (t) => {
  const p = project({
    'a.js': 'export const one = 1;',
    'idx.js': "export * from './a';",
    'use.js': "import { one } from './idx';",
  });
  t.after(p.done);
  p.check.before('idx.js');
  p.put('idx.js', '');
  const r = await p.check.report(new Set(['idx.js']));
  assert.deepStrictEqual(r.items, [{ path: 'use.js', from: 'idx.js', names: ['one'], state: 'removed' }]);
});

test('report: a long list is cut; broken root does not throw', async (t) => {
  const files = { 'a.js': 'exports.f = 1;' };
  for (let i = 0; i < 23; i++) files[`u${String(i).padStart(2, '0')}.js`] = "require('./a').f;";
  files['bad name `x`.js'] = "require('./a').f;";
  const p = project(files);
  t.after(p.done);
  p.check.before('a.js');
  p.rm('a.js');
  const r = await p.check.report(new Set());
  assert.strictEqual(r.items.length, 23);
  assert.strictEqual(r.text.split('\n').filter((l) => l.startsWith('- ')).length, 10);
  assert.match(r.text, /\nand 13 more \(0 of them tests\)\n/);
  const bad = createConsumerCheck({ root: '/no/such/dir', read: () => 'exports.a = 1' });
  bad.before('a.js');
  const lost = await bad.report(new Set());
  assert.strictEqual(lost.incomplete, true);
  assert.deepStrictEqual(lost.items, []);
});

test('real repository files: body edit raises nothing', async (t) => {
  const repo = path.join(__dirname, '..', 'src', 'main');
  const all = {};
  for (const n of fs.readdirSync(repo)) if (n.endsWith('.js')) all['src/main/' + n] = fs.readFileSync(path.join(repo, n), 'utf8');
  const p = project(all);
  t.after(p.done);
  for (const [rel, text] of Object.entries(all)) {
    // a comment before and after, CRLF, and a statement at the start of every "function name(...) {" line body
    const edited = ('// edited\n' + text.replace(/^((?:async )?function \w+\([^()\n]*\) \{)$/gm, '$1\n  void 0;') + '\n/* end */\n').replace(/\n/g, '\r\n');
    assert.deepStrictEqual(changedNames(text, edited), [], rel);
  }
  for (const rel of ['src/main/projectmap.js', 'src/main/mapparse.js', 'src/main/secrets.js']) p.check.before(rel);
  p.put('src/main/mapparse.js', all['src/main/mapparse.js'].replace('const MAX_LINE = 2000', 'const MAX_LINE = 3000'));
  assert.deepStrictEqual(await p.check.report(new Set()), { items: [], text: '' });
  const view = exportView(all['src/main/mapparse.js']);
  assert.deepStrictEqual([...view.keys()].sort(), ['isTest', 'langOf', 'parseSource', 'resolveImports']);
  assert.strictEqual(view.get('resolveImports'), '(files)');
  p.put('src/main/mapparse.js', all['src/main/mapparse.js'].replace('function resolveImports(files)', 'function resolveImports(files, extra)'));
  const r = await p.check.report(new Set());
  assert.ok(r.items.some((i) => i.path === 'src/main/projectmap.js' && i.names.includes('resolveImports')), r.text);
});

test('exportView: exported object literal variable is read by its properties', () => {
  const v = exportView(`
    const fn = (p, q) => 1;
    function a(x) {}
    const api = { a, b: fn, c(m) {}, };
    api.d = function (u) {};
    api['e'] = 5;
    function init() { api.ready = true; }
    module.exports = api;
  `);
  assert.deepStrictEqual([...v.keys()].sort(), ['a', 'b', 'c', 'd', 'e']);
  assert.strictEqual(v.get('a'), '(x)');
  assert.strictEqual(v.get('b'), '(p,q)');
  assert.strictEqual(v.get('c'), '(m)');
  assert.strictEqual(v.get('d'), '(u)');
  const keys = (src) => [...exportView(src).keys()].sort();
  assert.deepStrictEqual(keys('const api = { a: 1 };\nexports = module.exports = api;'), ['a']);
  assert.deepStrictEqual(keys('var api = {};\napi.x = 1;\nmodule.exports = api\n'), ['x']);
  assert.deepStrictEqual(keys('let api = { a: 1 };\napi = wrap(api);\nmodule.exports = api;'), ['default']);
  assert.deepStrictEqual(keys('const api = make({ a: 1 });\nmodule.exports = api;'), ['default']);
  assert.deepStrictEqual(keys('const api = { a: 1 }.a;\nmodule.exports = api;'), ['default']);
});

test('changedNames: exported object literal variable', () => {
  const mod = (props, rest = '') => `function f(x) { return 1; }\nconst api = { ${props} };\n${rest}module.exports = api;`;
  const before = mod('f, c(a) {}', 'api.d = (z) => z;\n');
  assert.deepStrictEqual(names(before, mod('f, c(a) { return 2; }', 'api.d = (z) => { return z + 1; };\n')), []);
  assert.deepStrictEqual(names(before, mod('c(a, b) {}', 'api.d = (z) => z;\n')), ['c:changed', 'f:removed']);
  assert.deepStrictEqual(names(before, mod('f, c(a) {}')), ['d:removed']);
});

test('report: consumer of a property of an exported object', async (t) => {
  const p = project({
    'a.js': 'function f(x) {}\nconst api = { f, g() {} };\nmodule.exports = api;',
    'b.js': "const { f } = require('./a');",
    'c.js': "const a = require('./a');\na.g();",
  });
  t.after(p.done);
  p.check.before('a.js');
  p.put('a.js', 'function f(x, y) {}\nconst api = { f, g() { return 1; } };\nmodule.exports = api;');
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['b.js']);
});

test("report: './x.js' import of x.ts / x.tsx, a real x.js wins", async (t) => {
  const p = project({
    'a.ts': 'export function a(x) {}',
    'b.tsx': 'export function b(x) {}',
    'c.tsx': 'export function c(x) {}',
    'r.ts': 'export function r(x) {}',
    'r.js': 'export function r(x) {}',
    'ua.ts': "import { a } from './a.js';",
    'ub.ts': "import { b } from './b.jsx';",
    'uc.ts': "import { c } from './c.js';",
    'ur.ts': "import { r } from './r.js';",
  });
  t.after(p.done);
  for (const f of ['a.ts', 'b.tsx', 'c.tsx', 'r.ts']) p.check.before(f);
  p.put('a.ts', 'export function a(x, y) {}');
  p.put('b.tsx', 'export function b(x, y) {}');
  p.put('c.tsx', 'export function c(x, y) {}');
  p.put('r.ts', 'export function r(x, y) {}');
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['ua.ts', 'ub.ts', 'uc.ts']);
});

const aliasFiles = {
  'src/lib/a.ts': 'export function a(x) {}',
  'src/b.ts': 'export function b(x) {}',
  'u1.ts': "import { a } from '@/lib/a';",
  'u2.ts': "import { a } from '@lib/a.js';",
  'u3.ts': "import { b } from 'b';",
  'u4.ts': "import { a } from 'react';",
};
async function aliasRun(t, config) {
  const p = project({ ...aliasFiles, ...config });
  t.after(p.done);
  p.check.before('src/lib/a.ts');
  p.check.before('src/b.ts');
  p.put('src/lib/a.ts', 'export function a(x, y) {}');
  p.put('src/b.ts', 'export function b(x, y) {}');
  return paths(await p.check.report(new Set()));
}

test('report: tsconfig baseUrl and paths, with comments and trailing commas', async (t) => {
  const cfg = `{
    // comment with "quotes"
    "compilerOptions": {
      /* block */
      "baseUrl": "./src",
      "paths": { "@/*": ["nothing/*", "*"], "@lib/*": ["lib/*",], },
    },
  }`;
  assert.deepStrictEqual(await aliasRun(t, { 'tsconfig.json': cfg }), ['u1.ts', 'u2.ts', 'u3.ts']);
});

test('report: jsconfig paths without baseUrl are relative to the root', async (t) => {
  const cfg = '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}';
  assert.deepStrictEqual(await aliasRun(t, { 'jsconfig.json': cfg }), ['u1.ts']);
});

test('report: broken or missing tsconfig -> aliases are not followed', async (t) => {
  assert.deepStrictEqual(await aliasRun(t, {}), []);
  assert.deepStrictEqual(await aliasRun(t, { 'tsconfig.json': '{"compilerOptions": {' }), []);
  assert.deepStrictEqual(await aliasRun(t, { 'tsconfig.json': 'null' }), []);
});

test('report: removed export star through an alias', async (t) => {
  const p = project({
    'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}',
    'src/a.ts': 'export const one = 1;',
    'src/idx.ts': "export * from '@/a';",
    'use.ts': "import { one } from '@/idx';",
  });
  t.after(p.done);
  p.check.before('src/idx.ts');
  p.put('src/idx.ts', '');
  assert.deepStrictEqual(paths(await p.check.report(new Set(['src/idx.ts']))), ['use.ts']);
});

// ---------- cache, time limit, more forms, short list ----------

const projectmap = require('../src/main/projectmap');

function counted(files, extra = {}) {
  const p = project(files);
  const reads = [];
  const check = createConsumerCheck({
    root: p.root,
    read: (rel) => { reads.push(rel); try { return fs.readFileSync(path.join(p.root, rel), 'utf8'); } catch { return ''; } },
    ...extra,
  });
  return { ...p, check, reads };
}
const two = {
  'a.js': 'function f(x) {}\nmodule.exports = { f };',
  'b.js': "const { f } = require('./a');",
};
const NOT_DONE = 'The check of who uses the changed exports did not finish in time; it is NOT known whether other files need the change.';

test('cache: no export changed -> nothing is built, nothing is read twice', async (t) => {
  const p = counted(two);
  t.after(p.done);
  const build = t.mock.method(projectmap, 'buildMap');
  p.check.before('a.js');
  p.put('a.js', 'function f(x) { return 1; }\nmodule.exports = { f };');
  assert.strictEqual((await p.check.report(new Set())).text, '');
  p.reads.length = 0;
  assert.strictEqual((await p.check.report(new Set())).text, '');
  assert.deepStrictEqual(p.reads, []);
  assert.strictEqual(build.mock.callCount(), 0);
});

test('cache: unchanged files are not read again; outside changes, new and deleted files are seen', async (t) => {
  const p = counted({ ...two, 'c.js': "const z = require('./other');", 'other.js': '' });
  t.after(p.done);
  p.check.before('a.js');
  p.put('a.js', 'function f(x, y) {}\nmodule.exports = { f };');
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['b.js']);
  p.reads.length = 0;
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['b.js']);
  assert.deepStrictEqual(p.reads, []);
  p.put('c.js', "const { f } = require('./a'); // now a consumer");
  p.put('d.js', "require('./a').f();");
  fs.unlinkSync(path.join(p.root, 'b.js'));
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['c.js', 'd.js']);
  assert.deepStrictEqual(p.reads.sort(), ['c.js', 'd.js']);
});

test('cache: before() marks a file dirty, same size and mtime', async (t) => {
  const p = counted({ ...two, 'c.js': "const { g } = require('./a');" });
  t.after(p.done);
  const stamp = new Date(1700000000000);
  const write = (text) => { p.put('c.js', text); fs.utimesSync(path.join(p.root, 'c.js'), stamp, stamp); };
  write("const { g } = require('./a');");
  p.check.before('a.js');
  p.put('a.js', 'function f(x, y) {}\nmodule.exports = { f };');
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['b.js']);
  p.check.before('c.js');
  write("const { f } = require('./a');");
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['b.js', 'c.js']);
});

async function changedA(t, extra) {
  const p = counted(two, extra);
  t.after(p.done);
  p.check.before('a.js');
  p.put('a.js', 'function f(x, y) {}\nmodule.exports = { f };');
  return p;
}

test('time limit: incomplete, never a silent all clear', async (t) => {
  const p = await changedA(t, { timeoutMs: 0 });
  const r = await p.check.report(new Set());
  assert.strictEqual(r.incomplete, true);
  assert.deepStrictEqual(r.items, []);
  assert.strictEqual(r.text, NOT_DONE + ' Search for the changed names yourself: f of a.js.');
});

test('time limit: what was found before it ran out is kept', async (t) => {
  const p = project({ ...two, 'c.js': "const { f } = require('./a');" });
  t.after(p.done);
  const check = createConsumerCheck({
    root: p.root,
    timeoutMs: 1000,
    read: (rel) => {
      if (rel === 'b.js') { const end = Date.now() + 1100; while (Date.now() < end); }
      return fs.readFileSync(path.join(p.root, rel), 'utf8');
    },
  });
  check.before('a.js');
  p.put('a.js', 'function f(x, y) {}\nmodule.exports = { f };');
  const r = await check.report(new Set());
  assert.strictEqual(r.incomplete, true);
  assert.deepStrictEqual(paths(r), ['b.js']);
  assert.ok(r.text.startsWith(NOT_DONE));
  assert.match(r.text, /\nFound before the time ran out \(the list is NOT complete\):\n- b\.js uses `f` of a\.js \(/);
  assert.doesNotMatch(r.text, /Open each one/);
});

test('time limit: the run is not held by buildMap, an unfinished build is reused', async (t) => {
  const real = projectmap.buildMap;
  let release;
  const gate = new Promise((r) => { release = r; });
  const build = t.mock.method(projectmap, 'buildMap', async (...args) => { await gate; return real(...args); });
  const p = await changedA(t, { timeoutMs: 600 });
  assert.strictEqual((await p.check.report(new Set())).incomplete, true);
  assert.strictEqual((await p.check.report(new Set())).incomplete, true);
  assert.strictEqual(build.mock.callCount(), 1);
  setTimeout(release, 5);
  const r = await p.check.report(new Set());
  assert.strictEqual(r.incomplete, undefined);
  assert.deepStrictEqual(paths(r), ['b.js']);
  assert.strictEqual(build.mock.callCount(), 1);
});

test('an error is reported as incomplete too', async (t) => {
  t.mock.method(projectmap, 'buildMap', async () => { throw new Error('boom'); });
  const p = await changedA(t);
  const r = await p.check.report(new Set());
  assert.strictEqual(r.incomplete, true);
  assert.ok(r.text.startsWith(NOT_DONE), r.text);
});

test('exportView: Object.assign onto the exported object', () => {
  const v = exportView('const api = { a: 1 };\nObject.assign(api, { b(x) {}, c: 2 }, { d });\nmodule.exports = api;');
  assert.deepStrictEqual([...v.keys()].sort(), ['a', 'b', 'c', 'd']);
  assert.strictEqual(v.get('b'), '(x)');
  assert.deepStrictEqual([...exportView('const api = {};\nconst o = {};\nObject.assign(o, { z: 1 });\nmodule.exports = api;').keys()], []);
});

test('importUses: require of a path computed from __dirname', () => {
  const spec = (src) => importUses(src).map((u) => u.spec).filter((s) => s !== 'path');
  const head = "const path = require('path');\nconst SRC = path.join(__dirname, '..', 'src');\n";
  assert.deepStrictEqual(spec("require(path.join(__dirname, 'x'));"), ['./x']);
  assert.deepStrictEqual(spec(head + "const { a } = require(path.join(SRC, 'workspace'));"), ['../src/workspace']);
  assert.deepStrictEqual(spec(head + "require(path.resolve(SRC, 'sub/y.js')).z();"), ['../src/sub/y.js']);
  assert.deepStrictEqual(spec("require(__dirname + '/x');"), ['./x']);
  assert.deepStrictEqual(spec("const D = __dirname + '/lib';\nrequire(D + '/x');"), ['./lib/x']);
  assert.deepStrictEqual(set(uses(head + "const w = require(path.join(SRC, 'w'));\nw.a();", '../src/w')), ['a']);
  // not static: skipped
  assert.deepStrictEqual(spec(head + "require(path.join(SRC, name));"), []);
  assert.deepStrictEqual(spec("require(path.join(process.cwd(), 'x'));"), []);
  assert.deepStrictEqual(spec("require(path.join('src', 'x'));"), []);
  assert.deepStrictEqual(spec("require(path.resolve(__dirname, '/abs/x'));"), []);
  assert.deepStrictEqual(spec("require(__dirname + 'x');"), []);
  assert.deepStrictEqual(spec("let D = __dirname;\nrequire(path.join(D, 'x'));"), []);
  assert.deepStrictEqual(spec("const A = path.join(B, 'x');\nconst B = path.join(A, 'y');\nrequire(A);\nrequire(path.join(A, 'z'));"), []);
});

test('report: computed requires in files without relative imports', async (t) => {
  const p = project({
    'src/w.js': 'function f(x) {}\nmodule.exports = { f };',
    'test/t.test.js': "const path = require('path');\nconst SRC = path.join(__dirname, '..', 'src');\nconst { f } = require(path.join(SRC, 'w'));",
    'src/u.js': "require(__dirname + '/w').f();",
  });
  t.after(p.done);
  p.check.before('src/w.js');
  p.put('src/w.js', 'function f(x, y) {}\nmodule.exports = { f };');
  assert.deepStrictEqual(paths(await p.check.report(new Set())), ['src/u.js', 'test/t.test.js']);
});

test('report text: src before tests, direct before re-export', async (t) => {
  const p = project({
    ...two,
    'z.js': "const { f } = require('./a');",
    'idx.js': "module.exports = require('./a');",
    'c.js': "const { f } = require('./idx');",
    'a.test.js': "const { f } = require('./a');",
  });
  t.after(p.done);
  p.check.before('a.js');
  p.put('a.js', 'function f(x, y) {}\nmodule.exports = { f };');
  const r = await p.check.report(new Set());
  const listed = r.text.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.split(' ')[1]);
  assert.deepStrictEqual(listed, ['b.js', 'z.js', 'c.js', 'a.test.js']);
  assert.match(r.text, /Open each one and update it if it needs it\.$/);
  assert.strictEqual(r.items.length, 4);
});

test('report text: more than 10 consumers -> short, search instead of opening each', async (t) => {
  const files = { 'a.js': two['a.js'] };
  for (let i = 10; i < 22; i++) files[`u${i}.js`] = "const { f } = require('./a');";
  for (let i = 10; i < 13; i++) files[`a${i}.test.js`] = "const { f } = require('./a');";
  const p = project(files);
  t.after(p.done);
  p.check.before('a.js');
  p.put('a.js', 'function f(x, y) {}\nmodule.exports = { f };');
  const r = await p.check.report(new Set());
  assert.strictEqual(r.items.length, 15);
  assert.match(r.text, /15 files/);
  const listed = r.text.split('\n').filter((l) => l.startsWith('- '));
  assert.strictEqual(listed.length, 10);
  assert.ok(listed.every((l) => l.startsWith('- u')));
  assert.match(r.text, /\nand 5 more \(3 of them tests\)\n/);
  assert.match(r.text, /Too many to open one by one: find the usages of `f` with ws_search and update those the change breaks\.$/);
  assert.doesNotMatch(r.text, /Open each one/);
});
