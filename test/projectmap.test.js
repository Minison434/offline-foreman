'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pm = require('../src/main/projectmap.js');
const { estimateTokens } = require('../src/main/context');

const made = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pmap-'));
  made.push(d);
  return d;
}
test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function put(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

function miniProject() {
  const root = tmpDir();
  put(root, 'README.md', '# Demo\n\nSome text.\n\n## Rules\n\nnever touch x\n');
  put(root, 'src/main/a.js', "'use strict';\n// Module a helper\nconst b = require('./b');\nfunction run() {\n  return b;\n}\nmodule.exports = { run };\n");
  put(root, 'src/main/b.js', "// Module b\nfunction helper() {\n  return 1;\n}\nmodule.exports = { helper };\n");
  put(root, 'src/lib.rs', 'pub fn compute() -> u32 {\n    1\n}\n\nstruct Thing {\n    x: u32,\n}\n');
  put(root, 'test/a.test.js', "const { run } = require('../src/main/a');\nrun();\n");
  return root;
}

const sym = (map, rel, name) => map.files[rel].sym.find((s) => s[0] === name);

test('buildMap: walks js+rust+md, symbols with line numbers, deps, tests', async () => {
  const root = miniProject();
  const map = await pm.buildMap(root);
  assert.equal(map.v, pm.VERSION);
  assert.equal(map.root, fs.realpathSync(root));
  assert.equal(map.stats.total, 5);
  assert.equal(map.stats.parsed, 5);
  assert.equal(map.stats.reused, 0);
  assert.equal(map.files['src/main/a.js'].lang, 'js');
  assert.equal(map.files['src/lib.rs'].lang, 'rust');
  assert.equal(map.files['README.md'].lang, 'markdown');
  assert.deepEqual(sym(map, 'src/main/a.js', 'run').slice(0, 3), ['run', 'fn', 4]);
  assert.deepEqual(sym(map, 'src/lib.rs', 'compute').slice(0, 3), ['compute', 'fn', 1]);
  assert.deepEqual(sym(map, 'src/lib.rs', 'Thing').slice(0, 3), ['Thing', 'struct', 5]);
  assert.equal(map.files['src/main/a.js'].lines, 7);
  assert.deepEqual(map.files['src/main/a.js'].deps, ['src/main/b.js']);
  assert.deepEqual(map.files['src/main/b.js'].deps, []);
  assert.equal(map.files['test/a.test.js'].test, true);
  assert.equal(map.files['src/main/a.js'].test, false);
  assert.ok(map.files['README.md'].sym.some((s) => s[0] === 'Rules' && s[1] === 'heading' && s[2] === 5));
  assert.equal(map.files['src/main/a.js'].desc, 'Module a helper');
  assert.equal(map.truncated, false);
});

test('buildMap: rebuild with prev reuses everything, changing one file parses one', async () => {
  const root = miniProject();
  const first = await pm.buildMap(root);
  const again = await pm.buildMap(root, { prev: first });
  assert.equal(again.stats.reused, 5);
  assert.equal(again.stats.parsed, 0);
  assert.equal(again.stats.removed, 0);
  assert.deepEqual(again.files, first.files);
  fs.writeFileSync(path.join(root, 'src/main/b.js'), '// Module b changed\nfunction helper2() {\n  return 2;\n}\n');
  const third = await pm.buildMap(root, { prev: first });
  assert.equal(third.stats.parsed, 1);
  assert.equal(third.stats.reused, 4);
  assert.ok(sym(third, 'src/main/b.js', 'helper2'));
  assert.equal(first.files['src/main/b.js'].sym.some((s) => s[0] === 'helper2'), false, 'prev not mutated');
});

test('buildMap: deleted file counted as removed', async () => {
  const root = miniProject();
  const first = await pm.buildMap(root);
  fs.rmSync(path.join(root, 'src/lib.rs'));
  const next = await pm.buildMap(root, { prev: first });
  assert.equal(next.stats.removed, 1);
  assert.equal(next.files['src/lib.rs'], undefined);
});

test('buildMap: verify catches a content swap with the same size and stats', async () => {
  const root = tmpDir();
  const abs = put(root, 'x.js', 'function aaaa() {}\n');
  const first = await pm.buildMap(root);
  fs.writeFileSync(abs, 'function bbbb() {}\n');
  const st = fs.lstatSync(abs);
  const prev = JSON.parse(JSON.stringify(first));
  prev.files['x.js'].m = st.mtimeMs;
  prev.files['x.js'].c = st.ctimeMs;
  const quick = await pm.buildMap(root, { prev });
  assert.equal(quick.stats.reused, 1, 'stats unchanged, no read');
  assert.ok(quick.files['x.js'].sym.some((s) => s[0] === 'aaaa'));
  const checked = await pm.buildMap(root, { prev, verify: true });
  assert.equal(checked.stats.parsed, 1);
  assert.ok(checked.files['x.js'].sym.some((s) => s[0] === 'bbbb'));
});

test('buildMap: symlinks to files and folders outside the project are not read', async (t) => {
  if (process.platform === 'win32') return t.skip('symlinks');
  const root = miniProject();
  const outside = tmpDir();
  put(outside, 'secret_target.js', 'function outsideSecretFn() {}\n');
  put(outside, 'folder/deep.js', 'function outsideDeep() {}\n');
  fs.symlinkSync(path.join(outside, 'secret_target.js'), path.join(root, 'link.js'));
  fs.symlinkSync(path.join(outside, 'folder'), path.join(root, 'linkdir'));
  fs.symlinkSync(path.join(outside, 'secret_target.js'), path.join(root, '.gitignore'));
  const map = await pm.buildMap(root);
  assert.equal(map.files['link.js'], undefined);
  assert.equal(map.files['linkdir/deep.js'], undefined);
  assert.equal(map.skipped.links, 3);
  assert.equal(JSON.stringify(map).includes('outsideSecretFn'), false);
  assert.equal(JSON.stringify(map).includes('outsideDeep'), false);
});

test('buildMap: fifo does not hang and is counted as special', async (t) => {
  if (process.platform === 'win32') return t.skip('no mkfifo');
  const root = miniProject();
  const fifo = path.join(root, 'pipe.js');
  execFileSync('mkfifo', [fifo]);
  const map = await pm.buildMap(root);
  assert.equal(map.files['pipe.js'], undefined);
  assert.equal(map.skipped.special, 1);
  assert.equal(map.stats.total, 5);
});

test('buildMap: secret-looking files are never read or stored', async () => {
  const root = miniProject();
  put(root, '.env', 'SECRET_ENV_VALUE_1=abc\n');
  put(root, 'key.pem', 'SECRET_PEM_VALUE_2\n');
  put(root, 'jira-token', 'SECRET_TOKEN_VALUE_3\n');
  put(root, 'api_secret.txt', 'SECRET_TXT_VALUE_4\n');
  put(root, 'passwords.yml', 'SECRET_YML_VALUE_5\n');
  put(root, 'id_rsa', 'SECRET_RSA_VALUE_6\n');
  put(root, 'x.kdbx', 'SECRET_KDBX_VALUE_7\n');
  put(root, 'token.rs', 'pub fn token_fn() {}\n');
  const map = await pm.buildMap(root);
  const json = JSON.stringify(map);
  for (const n of ['SECRET_ENV', 'SECRET_PEM', 'SECRET_TOKEN', 'SECRET_TXT', 'SECRET_YML', 'SECRET_RSA', 'SECRET_KDBX']) {
    assert.equal(json.includes(n), false, n);
  }
  for (const n of ['.env', 'key.pem', 'jira-token', 'api_secret.txt', 'passwords.yml', 'id_rsa', 'x.kdbx']) {
    assert.equal(map.files[n], undefined, n);
  }
  assert.equal(map.skipped.secret, 7);
  assert.ok(map.files['token.rs'], 'token.rs is a source file and is kept');
});

test('buildMap: token in markdown heading is redacted', async () => {
  const root = tmpDir();
  const tok = 'ghp_' + 'a'.repeat(36);
  put(root, 'NOTES.md', `# Deploy with ${tok}\n\ntext\n`);
  const map = await pm.buildMap(root);
  const json = JSON.stringify(map);
  assert.equal(json.includes(tok), false);
  assert.ok(map.files['NOTES.md'].sym[0][0].includes('[hidden]'));
});

test('buildMap: binary and too big files get their kind, not parsed', async () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'blob.js'), Buffer.from([0x66, 0x00, 0x6f]));
  put(root, 'big.js', 'function big() {}\n'.repeat(50));
  put(root, 'small.js', 'function small() {}\n');
  const map = await pm.buildMap(root, { maxCodeBytes: 200 });
  assert.equal(map.files['blob.js'].kind, 'binary');
  assert.equal(map.files['blob.js'].sym.length, 0);
  assert.equal(map.files['big.js'].kind, 'big');
  assert.equal(map.files['big.js'].sym.length, 0);
  assert.equal(map.files['small.js'].kind, 'text');
  assert.equal(map.files['small.js'].sym.length, 1);
});

test('buildMap: .gitignore with negation, folder, ** and nested file; opts.ignore', async () => {
  const root = tmpDir();
  put(root, '.gitignore', '# comment\n\n*.log.js\n!keep.log.js\nout/\n/top.js\n**/gen/**\n[bad\n*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b\n');
  put(root, 'a.js', 'function a() {}\n');
  put(root, 'x.log.js', 'function x() {}\n');
  put(root, 'keep.log.js', 'function keep() {}\n');
  put(root, 'top.js', 'function top() {}\n');
  put(root, 'sub/top.js', 'function subtop() {}\n');
  put(root, 'out/o.js', 'function o() {}\n');
  put(root, 'a/gen/g.js', 'function g() {}\n');
  put(root, 'sub/.gitignore', 'local.js\n');
  put(root, 'sub/local.js', 'function local() {}\n');
  put(root, 'sub/other.js', 'function other() {}\n');
  put(root, 'local.js', 'function outer() {}\n');
  const map = await pm.buildMap(root, { ignore: ['tmp.js'] });
  const keys = Object.keys(map.files).sort();
  assert.deepEqual(keys, ['a.js', 'keep.log.js', 'local.js', 'sub/other.js', 'sub/top.js'].sort());
  const m2 = await pm.buildMap(root, { ignore: ['tmp.js', 'a.js'] });
  assert.equal(m2.files['a.js'], undefined);
  put(root, 'tmp.js', 'function tmp() {}\n');
  const m3 = await pm.buildMap(root, { ignore: ['tmp.js'] });
  assert.equal(m3.files['tmp.js'], undefined);
  assert.ok(m3.skipped.ignored >= 1);
});

test('buildMap: CACHEDIR.TAG folder is skipped, root is not', async () => {
  const root = tmpDir();
  put(root, 'CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
  put(root, 'a.js', 'function a() {}\n');
  put(root, 'cache/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
  put(root, 'cache/c.js', 'function c() {}\n');
  const map = await pm.buildMap(root);
  assert.ok(map.files['a.js']);
  assert.equal(map.files['cache/c.js'], undefined);
  assert.equal(map.skipped.dirs, 1);
});

test('buildMap: maxFiles truncates, maxDirFiles limits one folder', async () => {
  const root = tmpDir();
  for (let i = 0; i < 5; i++) put(root, `f${i}.js`, `function f${i}() {}\n`);
  const a = await pm.buildMap(root, { maxFiles: 3 });
  assert.equal(Object.keys(a.files).length, 3);
  assert.equal(a.truncated, true);
  const b = await pm.buildMap(root, { maxFiles: 5 });
  assert.equal(b.truncated, false);
  const c = await pm.buildMap(root, { maxDirFiles: 2 });
  assert.equal(Object.keys(c.files).length, 2);
  assert.equal(c.skipped.overDir, 3);
  assert.equal(c.dirs[''].more, 3);
  assert.deepEqual(Object.keys(c.files).sort(), ['f0.js', 'f1.js']);
});

test('buildMap: root must be a folder', async () => {
  await assert.rejects(pm.buildMap(path.join(os.tmpdir(), 'no-such-folder-pmap-xyz')));
  const root = miniProject();
  await assert.rejects(pm.buildMap(path.join(root, 'README.md')));
});

test('save/load round trip, broken and foreign files give null, __proto__ name is safe', async () => {
  const root = tmpDir();
  put(root, 'a.js', 'function a() {}\n');
  put(root, '__proto__', 'x');
  put(root, '__proto__.js', 'function p() {}\n');
  const map = await pm.buildMap(root);
  const data = tmpDir();
  const file = path.join(data, 'projects', 'demo', 'map.json');
  pm.saveMap(map, file);
  const back = pm.loadMap(file);
  assert.ok(back);
  assert.deepEqual(Object.keys(back.files).sort(), Object.keys(map.files).sort());
  assert.ok(back.files['__proto__.js']);
  assert.equal(Object.getPrototypeOf(back.files), null);
  assert.equal(pm.loadMap(path.join(data, 'missing.json')), null);
  fs.writeFileSync(file, '{ broken');
  assert.equal(pm.loadMap(file), null);
  fs.writeFileSync(file, JSON.stringify({ v: 999, root: 'x', files: {} }));
  assert.equal(pm.loadMap(file), null);
  fs.writeFileSync(file, JSON.stringify({ ...map, v: pm.VERSION, files: { a: { s: 'bad' } } }));
  assert.equal(pm.loadMap(file), null);
  const prevFromDisk = pm.loadMap(file.replace('map.json', 'missing.json')) || null;
  const again = await pm.buildMap(root, { prev: prevFromDisk });
  assert.equal(again.stats.reused, 0);
  const proto = await pm.buildMap(root, { prev: pm.loadMap(file) });
  assert.equal(proto.stats.total, Object.keys(map.files).length);
  assert.equal(proto.files['__proto__.js'].kind, 'text');
});

test('mapFile: project name is checked', () => {
  assert.equal(pm.mapFile('/data', 'demo'), path.join('/data', 'projects', 'demo', 'map.json'));
  assert.throws(() => pm.mapFile('/data', '../x'));
  assert.throws(() => pm.mapFile('/data', 'Bad Name'));
});

// A project of about 300 files over several folders, with some docs and imports.
async function bigProject() {
  const root = tmpDir();
  put(root, 'AGENTS.md', '# Agents\n\n## Rules\n\nnever skip tests\n\n## Layout\n');
  put(root, 'README.md', '# Big Project\n\n## Intro\n');
  put(root, 'docs/DEVLOG.md', '# Log\n\n## Day one\n');
  for (let d = 0; d < 6; d++) {
    for (let f = 0; f < 45; f++) {
      const dir = `pkg${d}/mod${f % 3}`;
      const imp = f > 0 ? `const m${f - 1} = require('./f${f - 1}');\n` : '';
      put(root, `${dir}/f${f}.js`, `// Helper ${f} in pkg${d}\n${imp}function fn${d}_${f}() {\n  return ${f};\n}\nmodule.exports = { fn${d}_${f} };\n`);
    }
  }
  put(root, 'pkg0/mod0/f0.test.js', "const { fn0_0 } = require('./f0');\n");
  put(root, 'pkg1/mod1/src_lib.rs', 'pub fn rust_fn() {}\n');
  return root;
}

test('overview and folderView stay within budget and repeat byte for byte', async () => {
  const root = await bigProject();
  const map = await pm.buildMap(root);
  assert.ok(map.stats.total >= 270);
  for (const budget of [100, 500, 2000]) {
    const o1 = pm.overview(map, { budget });
    const o2 = pm.overview(map, { budget });
    assert.equal(o1, o2);
    assert.ok(estimateTokens([{ content: o1 }]) <= budget, 'overview budget ' + budget);
    for (const rel of ['', 'pkg0', 'pkg0/mod1', 'pkg0/mod0/f1.js', 'nope']) {
      const v = pm.folderView(map, rel, { budget });
      assert.equal(v, pm.folderView(map, rel, { budget }));
      assert.ok(estimateTokens([{ content: v }]) <= budget, `folderView ${rel} budget ${budget}`);
    }
  }
  const full = pm.overview(map, { budget: 2000 });
  assert.match(full, /^Project map: \d+ files \(/);
  assert.ok(full.includes('Rules and docs'));
  assert.ok(full.includes('AGENTS.md'));
  assert.ok(full.includes('Folders'));
  assert.ok(full.includes('Most used files'));
  const again = await pm.buildMap(root, { prev: map });
  assert.equal(pm.overview(again, { budget: 2000 }), full, 'same overview after a no-change rebuild');
});

test('folderView: file, folder, paths and missing', async () => {
  const root = miniProject();
  const map = await pm.buildMap(root);
  const f = pm.folderView(map, '/src/main/a.js/', { budget: 2000 });
  assert.match(f, /^src\/main\/a\.js \(7 lines, js\)/m);
  assert.match(f, /^uses: src\/main\/b\.js$/m);
  assert.match(f, /^tests: test\/a\.test\.js$/m);
  assert.match(f, /^L4 fn run$/m);
  const d = pm.folderView(map, './src/', { budget: 2000 });
  assert.match(d, /^folder src\/$/m);
  assert.match(d, /^main\/ \(2 files\)$/m);
  assert.match(d, /^lib\.rs \(7 lines\)/m);
  const root2 = pm.folderView(map, '', { budget: 2000 });
  assert.match(root2, /^folder \.\/$/m);
  assert.equal(pm.folderView(map, 'missing/x', { budget: 2000 }), 'no such file or folder in the map: missing/x');
});

test('findSymbol: exact, then case-insensitive, then substring; tests last', async () => {
  const root = miniProject();
  put(root, 'test/helper_test.js', 'function helper() {}\n');
  const map = await pm.buildMap(root);
  const exact = pm.findSymbol(map, 'helper');
  assert.equal(exact[0].n, 'helper');
  assert.equal(exact[0].p, 'src/main/b.js');
  assert.equal(exact[exact.length - 1].p, 'test/helper_test.js');
  const ci = pm.findSymbol(map, 'THING');
  assert.equal(ci[0].n, 'Thing');
  const sub = pm.findSymbol(map, 'ompu');
  assert.equal(sub[0].n, 'compute');
  assert.deepEqual(pm.findSymbol(map, 'helper', { max: 1 }).length, 1);
  assert.deepEqual(pm.findSymbol(map, ''), []);
});

test('usedBy and testsFor: importers, tests and same-stem tests', async () => {
  const root = miniProject();
  put(root, 'src/main/b.test.js', "function q() {}\n");
  const map = await pm.buildMap(root);
  assert.deepEqual(pm.usedBy(map, 'src/main/b.js'), ['src/main/a.js']);
  assert.deepEqual(pm.testsFor(map, 'src/main/a.js'), ['test/a.test.js']);
  assert.deepEqual(pm.testsFor(map, 'src/main/b.js'), ['src/main/b.test.js']);
  const rs = pm.testsFor(map, 'src/lib.rs');
  assert.deepEqual(rs, []);
  put(root, 'pkg/lib_test.rs', 'fn t() {}\n');
  put(root, 'pkg/Foo.java', 'class Foo {}\n');
  put(root, 'pkg/FooTest.java', 'class FooTest {}\n');
  put(root, 'pkg/test_x.py', 'def t():\n    pass\n');
  put(root, 'pkg/x.py', 'def x():\n    pass\n');
  const map2 = await pm.buildMap(root);
  assert.deepEqual(pm.testsFor(map2, 'pkg/Foo.java'), ['pkg/FooTest.java']);
  assert.deepEqual(pm.testsFor(map2, 'pkg/x.py'), ['pkg/test_x.py']);
  assert.deepEqual(pm.testsFor(map2, 'src/lib.rs'), ['pkg/lib_test.rs']);
});

test('fitsWhole: size rule, truncation and big files', async () => {
  const root = miniProject();
  const map = await pm.buildMap(root);
  assert.equal(pm.fitsWhole(map, 1000000), true);
  assert.equal(pm.fitsWhole(map, 10), false);
  assert.equal(pm.fitsWhole({ ...map, truncated: true }, 1000000), false);
  const bigMap = { ...map, files: { ...map.files, 'x.js': { ...map.files['src/main/b.js'], kind: 'big' } } };
  assert.equal(pm.fitsWhole(bigMap, 1000000), false);
});

test('isTest and langOf are reachable through the map (no extra exports needed)', async () => {
  const root = miniProject();
  const map = await pm.buildMap(root);
  assert.equal(map.files['test/a.test.js'].test, true);
  assert.equal(map.files['README.md'].test, false);
});

// ---- parent .gitignore, entry points, exported symbols first ----

const SPIKE_IGNORE = '/*\n!/spike/\n/spike/lhome/\n/spike/srv-test/*\n!/spike/srv-test/server.toml\ntarget*/\n';

test('parent .gitignore above the git root is not read; the one below it applies with the path prefix', async () => {
  const base = tmpDir();
  fs.mkdirSync(path.join(base, '.git'));
  put(base, '.gitignore', SPIKE_IGNORE);
  put(base, 'spike/a.js', 'function a() {}\n');
  put(base, 'spike/src/m.js', 'function m() {}\n');
  put(base, 'spike/lhome/x.js', 'function x() {}\n');
  put(base, 'spike/srv-test/y.js', 'function y() {}\n');
  put(base, 'spike/target-out/t.js', 'function t() {}\n');
  const map = await pm.buildMap(path.join(base, 'spike'));
  assert.deepEqual(Object.keys(map.files).sort(), ['a.js', 'src/m.js']);
  assert.ok(map.skipped.ignored >= 3);
});

test('parent .gitignore: git root in the middle, file above it is not read', async () => {
  const outer = tmpDir();
  put(outer, '.gitignore', 'a.js\n'); // above the git root: must not apply
  fs.mkdirSync(path.join(outer, 'repo', '.git'), { recursive: true });
  put(outer, 'repo/p/a.js', 'function a() {}\n');
  const map = await pm.buildMap(path.join(outer, 'repo', 'p'));
  assert.ok(map.files['a.js'], 'a.js must stay in the map');
});

test('parent .gitignore: no .git above root means no parent rules; symlinked .gitignore is not read', async () => {
  const noGit = tmpDir();
  put(noGit, '.gitignore', 'a.js\n');
  put(noGit, 'p/a.js', 'function a() {}\n');
  const m1 = await pm.buildMap(path.join(noGit, 'p'));
  assert.ok(m1.files['a.js'], 'no .git: parent rules do not apply');

  const link = tmpDir();
  fs.mkdirSync(path.join(link, '.git'));
  put(link, 'rules.txt', 'a.js\n');
  try {
    fs.symlinkSync(path.join(link, 'rules.txt'), path.join(link, '.gitignore'));
  } catch {
    return; // no symlink rights on this system
  }
  put(link, 'p/a.js', 'function a() {}\n');
  const m2 = await pm.buildMap(path.join(link, 'p'));
  assert.ok(m2.files['a.js'], 'symlinked .gitignore must not be read');
});

test('parent .gitignore: a folder of the project that the parent rules ignore is still walked', async () => {
  const base = tmpDir();
  fs.mkdirSync(path.join(base, '.git'));
  put(base, '.gitignore', 'proj/\n');
  put(base, 'proj/a.js', 'function a() {}\n');
  put(base, 'proj/sub/b.js', 'function b() {}\n');
  const map = await pm.buildMap(path.join(base, 'proj'));
  assert.deepEqual(Object.keys(map.files).sort(), ['a.js', 'sub/b.js']);
});

test('map.entries: main and bin from root package.json, only paths inside the map', async () => {
  const root = tmpDir();
  put(root, 'src/a.js', 'function a() {}\n');
  put(root, 'cli/run.js', 'function run() {}\n');
  put(root, 'package.json', JSON.stringify({ main: 'src/a.js', bin: { tool: './cli/run.js', bad: '../outside.js', abs: '/etc/x.js', miss: 'nope.js' } }));
  const map = await pm.buildMap(root);
  assert.deepEqual(map.entries, ['src/a.js', 'cli/run.js']);
  assert.match(pm.overview(map, { budget: 2000 }), /Key files\nsrc\/a\.js \(imports 0, used by 0, 1 symbols\)/);
});

test('map.entries: a package.json that is a symlink or broken gives no entries', async () => {
  const root = tmpDir();
  put(root, 'a.js', 'function a() {}\n');
  put(root, 'broken/package.json', '{ not json');
  assert.deepEqual((await pm.buildMap(path.join(root, 'broken'))).entries, []);
  put(root, 'outside.json', JSON.stringify({ main: 'a.js' }));
  const sub = path.join(root, 'linked');
  fs.mkdirSync(sub);
  try {
    fs.symlinkSync(path.join(root, 'outside.json'), path.join(sub, 'package.json'));
  } catch {
    return;
  }
  assert.deepEqual((await pm.buildMap(sub)).entries, []);
});

test('Key files: no test files, no repeats, at most 12 lines, format and order of sources', async () => {
  const root = await bigProject();
  put(root, 'package.json', JSON.stringify({ main: 'pkg0/mod0/f0.js' }));
  const map = await pm.buildMap(root);
  const text = pm.overview(map, { budget: 2000 });
  const block = text.split('\n');
  const start = block.indexOf('Key files');
  assert.ok(start >= 0, 'Key files section');
  const lines = [];
  for (let i = start + 1; i < block.length && /\(imports \d+, used by \d+, \d+ symbols\)$/.test(block[i]); i++) lines.push(block[i]);
  assert.ok(lines.length >= 1 && lines.length <= 12);
  assert.ok(lines[0].startsWith('pkg0/mod0/f0.js ('), 'entry point first');
  const paths = lines.map((l) => l.slice(0, l.indexOf(' (')));
  assert.equal(new Set(paths).size, paths.length, 'no repeats');
  for (const p of paths) assert.ok(!map.files[p].test, p + ' is a test');
  assert.equal(pm.overview(map, { budget: 2000 }), text, 'same text on repeat');
});

test('Key files: the overview budget 1200 on this repo src shows main/main.js and main/engine.js', async () => {
  const src = path.join(__dirname, '..', 'src');
  const map = await pm.buildMap(src);
  const o = pm.overview(map, { budget: 1200 });
  assert.ok(o.includes('main/main.js'));
  assert.ok(o.includes('main/engine.js'));
  assert.ok(estimateTokens([{ content: o }]) <= 1200);
});

test('folderView: exported symbols first, then other, constants last; file view keeps line order', async () => {
  const root = tmpDir();
  put(root, 'dir/f.js', 'const K = 1;\nfunction hidden() {}\nexport function pub() {}\nclass Priv {}\nexport class Pub {}\n');
  const map = await pm.buildMap(root);
  const dv = pm.folderView(map, 'dir', { budget: 2000 });
  assert.ok(dv.includes('f.js (5 lines): pub:3, Pub:5, hidden:2, Priv:4, K:1'), dv);
  const fv = pm.folderView(map, 'dir/f.js', { budget: 2000 });
  assert.ok(fv.includes('L1 const K\nL2 fn hidden\nL3 fn pub\nL4 class Priv\nL5 class Pub'), fv);
});
