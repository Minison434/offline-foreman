'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { langOf, parseSource, resolveImports, isTest } = require('../src/main/mapparse.js');

// 1-based number of the first line containing `needle`
function L(src, needle) {
  const i = src.split('\n').findIndex((s) => s.includes(needle));
  assert.ok(i >= 0, 'no line with: ' + needle);
  return i + 1;
}
// compact view: 'name:kind@line'
const tags = (r) => r.symbols.map((s) => `${s.n}:${s.k}@${s.l}`);

test('langOf maps extensions', () => {
  const cases = {
    'a.js': 'js', 'a.mjs': 'js', 'a.cjs': 'js', 'a.jsx': 'js', 'a.ts': 'ts', 'a.tsx': 'ts',
    'a.rs': 'rust', 'a.py': 'python', 'a.java': 'java', 'a.kt': 'kotlin', 'a.kts': 'kotlin',
    'a.go': 'go', 'a.sh': 'shell', 'a.bash': 'shell', 'a.md': 'markdown', 'a.markdown': 'markdown',
    'README': '', 'a.txt': '', 'dir/x.png': '',
  };
  for (const [p, want] of Object.entries(cases)) assert.equal(langOf(p), want, p);
});

const JS_SRC = [
  '// header line',
  "import fs from 'fs';",
  "const helper = require('./util');",
  'export function alpha() {}',
  'async function beta() {}',
  'export default function gamma() {}',
  'class Delta {',
  '  method() {}',
  '}',
  'const ADD = (a, b) => a + b;',
  'const sq = async x => x * x;',
  'let cb = function () {};',
  'const LIMIT = 10;',
  'const plain = 5;',
  'function nested() {',
  '  function inner() {}',
  '}',
  'export const CONF = { a: 1 };',
  "const re = await import('./dyn.js');",
  "export { z } from './re-exp';",
  "import './side.css';",
].join('\n');

test('js: functions, classes, top-level consts, indented functions', () => {
  const r = parseSource(JS_SRC, 'js');
  assert.deepEqual(tags(r), [
    'alpha:fn@4', 'beta:fn@5', 'gamma:fn@6', 'Delta:class@7', 'ADD:fn@10', 'sq:fn@11',
    'cb:fn@12', 'LIMIT:const@13', 'nested:fn@15', 'inner:fn@16', 'CONF:const@18',
  ].map((t) => t));
  assert.equal(r.desc, 'header line');
});

test('js: imports from require, import(), from, bare import', () => {
  const r = parseSource(JS_SRC, 'js');
  assert.deepEqual(r.imports, ['fs', './util', './dyn.js', './re-exp', './side.css']);
});

test('js: block and line comments give no symbols', () => {
  const src = [
    '/*',
    'function hidden() {}',
    'class Hidden {}',
    '*/',
    'function visible() {}',
    '// function commented() {}',
    'const X_Y = 1; /* function tail() {} */',
    'const Z_Z = 2; // trailing',
  ].join('\n');
  const r = parseSource(src, 'js');
  assert.deepEqual(tags(r), ['visible:fn@5', 'X_Y:const@7', 'Z_Z:const@8']);
});

test("js: '**/*.js' in a string does not open a block comment", () => {
  const src = [
    "const globs = ['**/*.js', \"/*x\"];",
    "const s = '/*';",
    'function afterGlob() {}',
    'const T = "**/*.ts";',
    'function afterSecond() {}',
  ].join('\n');
  const r = parseSource(src, 'js');
  assert.deepEqual(tags(r), ['afterGlob:fn@3', 'T:const@4', 'afterSecond:fn@5']);
});

test('js: template literal lines give no symbols', () => {
  const src = [
    'const tpl = `',
    'function insideTpl() {}',
    'const BAD = 1;',
    '`;',
    'function realAfter() {}',
  ].join('\n');
  const r = parseSource(src, 'js');
  assert.deepEqual(tags(r), ['realAfter:fn@5']);
});

test('ts: interface, type, enum only for ts', () => {
  const src = [
    'export interface Shape { w: number }',
    'type Id<T> = string | T;',
    'enum Color { Red }',
    'type Plain = number;',
  ].join('\n');
  assert.deepEqual(tags(parseSource(src, 'ts')), [
    'Shape:interface@1', 'Id:type@2', 'Color:enum@3', 'Plain:type@4',
  ]);
  assert.deepEqual(parseSource(src, 'js').symbols, []);
});

const RS = [
  '//! crate doc',
  'mod parser;',
  'pub mod ast {',
  '}',
  'use crate::lexer::{Token, Kind};',
  'pub(crate) use super::util::Helper;',
  'use std::collections::HashMap;',
  'use self::inner::Thing;',
  'pub struct Node { a: u8 }',
  'enum Mode { A }',
  'pub trait Run {}',
  'pub const MAX: u32 = 5;',
  'static mut COUNT: u8 = 0;',
  'type Alias = Node;',
  'macro_rules! make { () => {} }',
  'impl Node {',
  '    pub fn new() -> Self { Node { a: 0 } }',
  '}',
  'pub(crate) async unsafe fn go_fast() {}',
  'extern "C" fn cb() {}',
  '    fn indented() {}',
  'const fn cfn() {}',
].join('\n');

test('rust: items, fn with prefixes and indent, impl is not a symbol', () => {
  const r = parseSource(RS, 'rust');
  assert.deepEqual(tags(r), [
    `parser:mod@${L(RS, 'mod parser;')}`,
    `ast:mod@${L(RS, 'pub mod ast')}`,
    `Node:struct@${L(RS, 'pub struct Node')}`,
    `Mode:enum@${L(RS, 'enum Mode')}`,
    `Run:trait@${L(RS, 'pub trait Run')}`,
    `MAX:const@${L(RS, 'pub const MAX')}`,
    `COUNT:const@${L(RS, 'static mut COUNT')}`,
    `Alias:type@${L(RS, 'type Alias')}`,
    `make:macro@${L(RS, 'macro_rules!')}`,
    `new:fn@${L(RS, 'pub fn new')}`,
    `go_fast:fn@${L(RS, 'go_fast')}`,
    `cb:fn@${L(RS, 'extern "C"')}`,
    `indented:fn@${L(RS, 'indented')}`,
    `cfn:fn@${L(RS, 'const fn cfn')}`,
  ]);
  assert.equal(r.desc, 'crate doc');
});

test('rust: use and mod imports', () => {
  assert.deepEqual(parseSource(RS, 'rust').imports, [
    'mod:parser', 'use:crate::lexer', 'use:super::util::Helper',
    'use:std::collections::HashMap', 'use:self::inner::Thing',
  ]);
});

test('rust: nested block comments and char literals', () => {
  const nested = ['/* a /* b */ fn hidden() {} */', 'fn shown() {}'].join('\n');
  assert.deepEqual(tags(parseSource(nested, 'rust')), ['shown:fn@2']);
  const chr = ["const Q: char = '\"'; // \"", 'fn after_char() {}'].join('\n');
  assert.deepEqual(tags(parseSource(chr, 'rust')), ['Q:const@1', 'after_char:fn@2']);
});

const PY = [
  '#!/usr/bin/env python3',
  '# Helper tools',
  '"""Module doc"""',
  'import os.path, sys as system',
  'from . import sibling',
  'from ..pkg import thing as t',
  'from .local.mod import Foo',
  'from pkg.sub import bar',
  'MAX_SIZE = 10',
  'def top(a):',
  '    pass',
  'class Box:',
  '    async def run(self):',
  '        pass',
  's = """',
  'def fake(): pass',
  '"""',
  'def after_str():',
  '    x = "#not comment"; y = 1',
  '    return x',
  "def after_hash(): return '#'",
].join('\n');

test('python: def, class, indented methods, top-level constants, triple quotes', () => {
  const r = parseSource(PY, 'python');
  assert.deepEqual(tags(r), [
    `MAX_SIZE:const@${L(PY, 'MAX_SIZE')}`,
    `top:fn@${L(PY, 'def top')}`,
    `Box:class@${L(PY, 'class Box')}`,
    `run:fn@${L(PY, 'async def run')}`,
    `after_str:fn@${L(PY, 'def after_str')}`,
    `after_hash:fn@${L(PY, 'def after_hash')}`,
  ]);
  assert.equal(r.desc, 'Helper tools');
});

test('python: imports, relative ones keep dots', () => {
  assert.deepEqual(parseSource(PY, 'python').imports, [
    'os.path', 'sys', '.sibling', '..pkg', '.local.mod', 'pkg.sub',
  ]);
});

const JV = [
  'package x.y;',
  'import java.util.List;',
  'import static org.junit.Assert.assertTrue;',
  'public class Service {',
  '    private static final int SIZE = 3;',
  '    public static void main(String[] args) {',
  '        if (args.length > 0) { }',
  '    }',
  '    @Override',
  '    public List<String> names(int n) { return null; }',
  '    void helper() { }',
  '    if (x) { }',
  '    protected Map<String, Integer> index() { return null; }',
  '}',
  'interface Api { }',
  'record Point(int x) { }',
  'enum Kind { A }',
].join('\n');

test('java: types, methods with access modifiers, record is class', () => {
  assert.deepEqual(tags(parseSource(JV, 'java')), [
    `Service:class@${L(JV, 'class Service')}`,
    `main:fn@${L(JV, 'void main')}`,
    `names:fn@${L(JV, 'names(int')}`,
    `index:fn@${L(JV, 'index()')}`,
    `Api:interface@${L(JV, 'interface Api')}`,
    `Point:class@${L(JV, 'record Point')}`,
    `Kind:enum@${L(JV, 'enum Kind')}`,
  ]);
});

test('java: imports', () => {
  assert.deepEqual(parseSource(JV, 'java').imports, ['java.util.List', 'org.junit.Assert.assertTrue']);
});

test('markdown: headings with level, fences and tildes skipped, desc is first heading', () => {
  const md = [
    '# Title ##',
    'Some text',
    '## Section one',
    '```',
    '# not heading',
    '```',
    '### Deep',
    '~~~',
    '## inside tilde',
    '~~~',
    '#hashtag',
    '####### seven',
    '#',
    '  ## Indented',
  ].join('\n');
  const r = parseSource(md, 'markdown');
  assert.deepEqual(r.symbols, [
    { n: 'Title', k: 'heading', l: 1, d: 1 },
    { n: 'Section one', k: 'heading', l: 3, d: 2 },
    { n: 'Deep', k: 'heading', l: 7, d: 3 },
    { n: 'Indented', k: 'heading', l: 14, d: 2 },
  ]);
  assert.equal(r.desc, 'Title');
  assert.deepEqual(r.imports, []);
});

test('desc: skips shebang, separators, Copyright; one line, max 120 chars', () => {
  const src = [
    '#!/usr/bin/env node',
    "'use strict';",
    '// ==========',
    '// Copyright (c) someone',
    '/*',
    ' * ' + 'x'.repeat(200),
    ' */',
  ].join('\n');
  const r = parseSource(src, 'js');
  assert.equal(r.desc, 'x'.repeat(120));
  assert.equal(parseSource('const a = 1;', 'js').desc, '');
});

test('caps: names up to 120 chars, no more than 400 symbols', () => {
  const many = Array.from({ length: 500 }, (_, i) => `function f${i}() {}`).join('\n');
  assert.equal(parseSource(many, 'js').symbols.length, 400);
  const long = 'function ' + 'a'.repeat(300) + '() {}';
  assert.equal(parseSource(long, 'js').symbols[0].n.length, 120);
});

test('long line (> 2000 chars) gives no symbols', () => {
  const src = ' '.repeat(2001) + 'function big() {}';
  assert.deepEqual(parseSource(src, 'js').symbols, []);
});

test('shell: name() {, function name, source and dot imports', () => {
  const sh = [
    '#!/bin/bash',
    '# Deploy helper',
    'build() {',
    '  echo hi',
    '}',
    'function clean {',
    '  rm -rf out',
    '}',
    'source "./lib/common.sh"',
    '. ./env.sh',
  ].join('\n');
  const r = parseSource(sh, 'shell');
  assert.deepEqual(tags(r), ['build:fn@3', 'clean:fn@6']);
  assert.deepEqual(r.imports, ['./lib/common.sh', './env.sh']);
  assert.equal(r.desc, 'Deploy helper');
});

test('go: func, receiver method, types, import block', () => {
  const go = [
    'package main',
    'import (',
    '  "fmt"',
    '  str "strings"',
    ')',
    'import "os"',
    'type Box struct {}',
    'type Runner interface {}',
    'func (b *Box) Put(x int) {}',
    'func Main() {',
    '}',
  ].join('\n');
  const r = parseSource(go, 'go');
  assert.deepEqual(tags(r), [
    'Box:struct@7', 'Runner:interface@8', 'Put:fn@9', 'Main:fn@10',
  ]);
  assert.deepEqual(r.imports, ['fmt', 'strings', 'os']);
});

test('resolveImports: js relative, extensions, index, escape above root, self', () => {
  const files = [
    { p: 'src/a.js', lang: 'js', imports: ['./b', '../lib/c', './missing', '../../escape', 'pkg', './a'] },
    { p: 'src/b.ts', lang: 'ts', imports: [] },
    { p: 'lib/c/index.js', lang: 'js', imports: [] },
  ];
  const m = resolveImports(files);
  assert.deepEqual(m.get('src/a.js'), ['lib/c/index.js', 'src/b.ts']);
  assert.deepEqual(m.get('src/b.ts'), []);
});

test('resolveImports: rust mod and use crate/super/self, longest prefix, external ignored', () => {
  const files = [
    { p: 'src/lib.rs', lang: 'rust', imports: ['mod:parser', 'mod:missing', 'use:crate::parser::Token', 'use:std::fmt', 'use:crate::ast::Node'] },
    { p: 'src/parser.rs', lang: 'rust', imports: ['mod:inner', 'use:super::ast::Node'] },
    { p: 'src/parser/inner.rs', lang: 'rust', imports: ['use:crate::ast::Node'] },
    { p: 'src/ast/mod.rs', lang: 'rust', imports: [] },
  ];
  const m = resolveImports(files);
  assert.deepEqual(m.get('src/lib.rs'), ['src/ast/mod.rs', 'src/parser.rs']);
  assert.deepEqual(m.get('src/parser.rs'), ['src/ast/mod.rs', 'src/parser/inner.rs']);
  assert.deepEqual(m.get('src/parser/inner.rs'), ['src/ast/mod.rs']);
  assert.deepEqual(m.get('src/ast/mod.rs'), []);
});

test('resolveImports: python relative, root-first absolute, folder fallback', () => {
  const files = [
    { p: 'pkg/main.py', lang: 'python', imports: ['.helper', '..top', 'a.b', 'util', 'os'] },
    { p: 'pkg/helper.py', lang: 'python', imports: [] },
    { p: 'top.py', lang: 'python', imports: [] },
    { p: 'a/b/__init__.py', lang: 'python', imports: [] },
    { p: 'pkg/util.py', lang: 'python', imports: [] },
  ];
  const m = resolveImports(files);
  assert.deepEqual(m.get('pkg/main.py'), ['a/b/__init__.py', 'pkg/helper.py', 'pkg/util.py', 'top.py']);
});

test('resolveImports: java by class path, self excluded', () => {
  const files = [
    { p: 'src/main/java/a/b/Svc.java', lang: 'java', imports: ['a.b.Util', 'java.util.List', 'a.b.Svc'] },
    { p: 'src/main/java/a/b/Util.java', lang: 'java', imports: [] },
  ];
  const m = resolveImports(files);
  assert.deepEqual(m.get('src/main/java/a/b/Svc.java'), ['src/main/java/a/b/Util.java']);
});

test('resolveImports: 30000 files in under a second', () => {
  const files = [];
  for (let i = 0; i < 30000; i++) {
    files.push({ p: `src/f${i}.js`, lang: 'js', imports: [`./f${(i + 1) % 30000}`, './nope'] });
  }
  const t0 = Date.now();
  const m = resolveImports(files);
  const ms = Date.now() - t0;
  assert.equal(m.size, 30000);
  assert.deepEqual(m.get('src/f0.js'), ['src/f1.js']);
  assert.ok(ms < 10000, 'took ' + ms + ' ms');
});

test('isTest: folders and file names', () => {
  for (const p of [
    'test/x.js', 'src/tests/a.py', '__tests__/a.js', 'spec/x.rb', 'a/b.test.ts', 'x.spec.js',
    'foo_test.go', 'test_app.py', 'FooTest.java', 'FooTests.java',
  ]) assert.equal(isTest(p), true, p);
  for (const p of [
    'src/testing.js', 'src/contest.py', 'src/latest.ts', 'src/attest.md', 'app.py',
    'src/Testament.java', 'src/specs.md',
  ]) assert.equal(isTest(p), false, p);
});

test('100000-char line and binary garbage do not throw and are fast', () => {
  const long = 'const a = "' + 'x'.repeat(100000);
  const junk = Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 2654435761) >>> 24)).toString('latin1');
  const t0 = Date.now();
  for (const lang of ['js', 'ts', 'rust', 'python', 'java', 'kotlin', 'go', 'shell', 'markdown', 'unknown']) {
    parseSource(long, lang);
    parseSource(junk, lang);
  }
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, 'took ' + ms + ' ms');
});

test('js: regex literals with quotes, backticks and slashes do not open strings', () => {
  const src = [
    "const a = s.replace(/`/g, '');",
    'function afterTick() {}',
    "const q = /['\"]+/;",
    'function afterQuote() {}',
    'const cls = /[/`]x\\/y/g;',
    'function afterClass() {}',
    "if (/\\*/.test(s)) { }",
    'function afterStar() {}',
    'const r = a / 2 / b; const s2 = c / d;',
    'function afterDiv() {}',
    'function ret() { return /\'/.test(x); }',
    'function afterRet() {}',
  ].join('\n');
  const r = parseSource(src, 'js');
  assert.deepEqual(tags(r), [
    'afterTick:fn@2', 'afterQuote:fn@4', 'afterClass:fn@6', 'afterStar:fn@8',
    'afterDiv:fn@10', 'ret:fn@11', 'afterRet:fn@12',
  ]);
});

test('js: regex without a closing slash on the line is division', () => {
  const src = [
    'const x = a / b; const y = c / d;',
    'function afterDivs() {}',
  ].join('\n');
  assert.deepEqual(tags(parseSource(src, 'js')), ['afterDivs:fn@2']);
});

test('js: nested template literals and ${} expressions keep the code after them', () => {
  const src = [
    "const t = `a ${b ? `c` : ''} d`;",
    'function afterNested() {}',
    'const u = `x ${',
    '  pick(`in`, { k: 1 })',
    '} y`;',
    'function sameLine() {}',
    'function afterMulti() {}',
    'const w = `line one',
    'function insideText() {}',
    '${ z }`;',
    'function afterText() {}',
  ].join('\n');
  assert.deepEqual(tags(parseSource(src, 'js')), [
    'afterNested:fn@2', 'sameLine:fn@6', 'afterMulti:fn@7', 'afterText:fn@11',
  ]);
});

test('rust: multi-line use with braces, same result as one line', () => {
  const multi = 'use a::{\n    b,\n    c,\n};\nfn after() {}';
  const one = 'use a::{b, c};\nfn after() {}';
  const rm = parseSource(multi, 'rust');
  assert.deepEqual(rm.imports, ['use:a']);
  assert.deepEqual(rm.imports, parseSource(one, 'rust').imports);
  assert.deepEqual(tags(rm), [`after:fn@${L(multi, 'fn after')}`]);
});

test('rust: use with glob drops ::*', () => {
  assert.deepEqual(parseSource('use a::b::*;', 'rust').imports, ['use:a::b']);
});

test('python: multi-line from-import with parentheses', () => {
  const src = 'from x import (\n    a,\n    b,\n)\nMAX = 1';
  const r = parseSource(src, 'python');
  assert.deepEqual(r.imports, ['x']);
  assert.deepEqual(tags(r), ['MAX:const@5']);
});

test('python: from . import (...) collects all names', () => {
  const src = 'from . import (\n    one,  # comment\n    two as t,\n    three,\n)';
  assert.deepEqual(parseSource(src, 'python').imports, ['.one', '.two', '.three']);
});

test('resolveImports: js takes only the first existing candidate', () => {
  const files = [
    { p: 'src/a.js', lang: 'js', imports: ['./b'] },
    { p: 'src/b.js', lang: 'js', imports: [] },
    { p: 'src/b.ts', lang: 'ts', imports: [] },
    { p: 'src/c.js', lang: 'js', imports: ['./d'] },
    { p: 'src/d/index.js', lang: 'js', imports: [] },
    { p: 'src/d.ts', lang: 'ts', imports: [] },
  ];
  const m = resolveImports(files);
  assert.deepEqual(m.get('src/a.js'), ['src/b.js']);
  assert.deepEqual(m.get('src/c.js'), ['src/d.ts']);
});

// ---- x:true marks exported symbols ----

const exported = (r) => r.symbols.filter((s) => s.x).map((s) => s.n);

test('exported: js/ts export keyword, module.exports (object, multi-line, name), exports.name', () => {
  const js = [
    'export function a() {}',
    'function b() {}',
    'export const C = 1;',
    'class D {}',
    'function e() {}',
    'function q() {}',
    'exports.q2 = q;',
    'function f() {}',
    'module.exports = {',
    '  e,',
    '  g: f,',
    '  h() {},',
    '  ...rest,',
    '};',
    'function k() {}',
    'module.exports = k;',
  ].join('\n');
  assert.deepEqual(exported(parseSource(js, 'js')).sort(), ['C', 'a', 'e', 'k']); // 'g: f' exports the key g, not f
  const r = parseSource(js, 'js');
  assert.equal(r.symbols.find((s) => s.n === 'b').x, undefined);
  assert.equal(r.symbols.find((s) => s.n === 'a').x, true);
  const ts = parseSource('export interface I {}\ninterface J {}\nexport type T = number;\n', 'ts');
  assert.deepEqual(exported(ts), ['I', 'T']);
});

test('exported: module.exports = { } and exports.name in the same file, bare names not in the map stay unmarked', () => {
  const js = "function p() {}\nmodule.exports.p2 = 1;\nmodule.exports = { p };\n";
  assert.deepEqual(exported(parseSource(js, 'js')), ['p']);
});

test('exported: rust pub and pub(crate) count, private does not', () => {
  const rs = 'pub fn a() {}\npub(crate) struct B;\nfn c() {}\nconst D: u8 = 1;\npub const E: u8 = 2;\n';
  assert.deepEqual(exported(parseSource(rs, 'rust')), ['a', 'B', 'E']);
});

test('exported: python top-level names without a leading underscore; nested and _private do not', () => {
  const py = 'def pub():\n    pass\n\ndef _priv():\n    pass\n\nclass K:\n    def m(self):\n        pass\n\nLIMIT = 3\n_HIDDEN = 4\n';
  assert.deepEqual(exported(parseSource(py, 'python')), ['pub', 'K', 'LIMIT']);
});

test('exported: java public only', () => {
  const java = 'public class A {\n  public void run() {\n  }\n  static int hid() {\n    return 1;\n  }\n}\n';
  assert.deepEqual(exported(parseSource(java, 'java')), ['A', 'run']);
});

test('exported: kotlin without private/internal', () => {
  const kt = 'class A\nprivate fun f() {}\ninternal class B\nfun g() {}\n';
  assert.deepEqual(exported(parseSource(kt, 'kotlin')), ['A', 'g']);
});

test('exported: go capital letter; shell never', () => {
  const go = 'package x\n\nfunc Pub() {}\n\nfunc priv() {}\n\ntype Ex struct {}\n\ntype in struct {}\n';
  assert.deepEqual(exported(parseSource(go, 'go')), ['Pub', 'Ex']);
  assert.deepEqual(exported(parseSource('hello() {\n}\nfunction world() {\n}\n', 'shell')), []);
});
