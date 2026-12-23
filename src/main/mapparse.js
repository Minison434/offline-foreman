'use strict';
// Project map parsers: pure functions over text. No fs, no external modules (only path.posix).
// parseSource(text, lang) -> {symbols, imports, desc}; resolveImports(files) -> Map; isTest(relPath); langOf(relPath).
// Line-based: a line that starts inside a block comment, a template literal or a python triple-quoted string gives nothing.
const path = require('path').posix;

const MAX_LINE = 2000; // longer lines give no symbols and no imports
const MAX_ENTRIES = 400; // cap for symbols and for imports of one file
const MAX_MD_ENTRIES = 600; // cap for markdown headings
const MAX_NAME = 120;
const DESC_LINES = 15;
const DESC_MAX = 120;

const EXT_LANG = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js',
  '.ts': 'ts', '.tsx': 'ts',
  '.rs': 'rust',
  '.py': 'python',
  '.java': 'java',
  '.kt': 'kotlin', '.kts': 'kotlin',
  '.go': 'go',
  '.sh': 'shell', '.bash': 'shell',
  '.md': 'markdown', '.markdown': 'markdown',
};
const LANG_SET = new Set(['js', 'ts', 'rust', 'python', 'java', 'kotlin', 'go', 'shell']);

/** langOf(relPath) -> 'js'|'ts'|'rust'|'python'|'java'|'kotlin'|'go'|'shell'|'markdown'|'' by extension. */
function langOf(relPath) {
  const ext = path.extname(String(relPath || ''));
  return EXT_LANG[ext] || '';
}

const isIdent = (s) => /^[A-Za-z_]\w*$/.test(s);
const cut = (s, max = MAX_NAME) => String(s).slice(0, max);

function addSym(out, name, k, l, max = MAX_ENTRIES) {
  if (out.symbols.length < max) out.symbols.push({ n: cut(name), k, l });
}

function addImp(out, s, max = MAX_ENTRIES) {
  const v = cut(s);
  if (v && out.imports.length < max && !out.imports.includes(v)) out.imports.push(v);
}

// ---------- scanners: blank comments, keep string literals; st carries state across lines ----------

const CHAR_RE = /'(?:\\[^'\\]{1,10}|[^\\'])'/y; // non-js char literal, e.g. '"' or '\n'

// C-like languages (not js/ts, see scanJs). st = {block: depth of block comment}.
// Returns the code of the line: comments become a space, string contents are kept.
function scanC(line, st, lang) {
  const n = line.length;
  const nested = lang === 'rust' || lang === 'kotlin';
  let out = '';
  let i = 0;
  while (i < n) {
    const c = line[i];
    if (st.block > 0) {
      if (c === '*' && line[i + 1] === '/') { st.block--; i += 2; out += ' '; continue; }
      if (nested && c === '/' && line[i + 1] === '*') { st.block++; i += 2; continue; }
      i++; continue;
    }
    if (c === '/' && line[i + 1] === '/') break;
    if (c === '/' && line[i + 1] === '*') { st.block = 1; i += 2; out += ' '; continue; }
    if (c === "'" && lang !== 'js' && lang !== 'ts') {
      CHAR_RE.lastIndex = i;
      const m = CHAR_RE.exec(line);
      if (m) { out += m[0]; i += m[0].length; } else { out += c; i++; } // char literal, or a lifetime
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
      out += line.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c; i++;
  }
  return out;
}

// js/ts. st = {block, tmpl: in template text, tstack: open ${ } expressions, each = depth of '{' inside it}.
// Template text becomes spaces (code after a closing backtick is kept). A '/' starts a regex literal
// when the previous significant token allows it (see JS_REGEX_PREV, JS_KW_BEFORE_RE); otherwise it is division.
const JS_REGEX_PREV = '(,=:[!&|?{};+-*%<>~^';
const JS_KW_BEFORE_RE = new Set(['return', 'typeof', 'case', 'of', 'in', 'delete', 'void', 'instanceof', 'new', 'throw', 'yield', 'await', 'else', 'do']);
const JS_WORD_RE = /[A-Za-z_$][\w$]*|\d[\w.]*/y;

// i = index of '/'. Returns the index after the regex with its flags, or -1 if the line has no closing '/'.
function regexEnd(line, i) {
  let inCls = false;
  for (let j = i + 1; j < line.length; j++) {
    const ch = line[j];
    if (ch === '\\') { j++; continue; }
    if (inCls) { if (ch === ']') inCls = false; continue; }
    if (ch === '[') { inCls = true; continue; }
    if (ch === '/') {
      let k = j + 1;
      while (k < line.length && /[A-Za-z]/.test(line[k])) k++;
      return k;
    }
  }
  return -1;
}

function scanJs(line, st) {
  const n = line.length;
  let out = '';
  let i = 0;
  let allow = true; // a '/' here may start a regex; start of line counts
  while (i < n) {
    const c = line[i];
    if (st.tmpl) {
      if (c === '\\') { out += '  '; i += 2; continue; }
      if (c === '`') { st.tmpl = false; allow = false; out += ' '; i++; continue; }
      if (c === '$' && line[i + 1] === '{') { st.tmpl = false; st.tstack.push(0); allow = true; out += '  '; i += 2; continue; }
      out += ' '; i++; continue;
    }
    if (st.block > 0) {
      if (c === '*' && line[i + 1] === '/') { st.block = 0; i += 2; out += ' '; continue; }
      i++; continue;
    }
    if (c === '/' && line[i + 1] === '/') break;
    if (c === '/' && line[i + 1] === '*') { st.block = 1; i += 2; out += ' '; continue; }
    if (c === '`') { st.tmpl = true; allow = false; out += ' '; i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
      out += line.slice(i, j + 1);
      i = j + 1; allow = false;
      continue;
    }
    if (c === '/' && allow) {
      const end = regexEnd(line, i);
      if (end > 0) { out += ' '.repeat(end - i); i = end; allow = false; continue; }
    }
    if (c === '{') {
      if (st.tstack.length) st.tstack[st.tstack.length - 1]++;
      out += c; i++; allow = true;
      continue;
    }
    if (c === '}') {
      if (st.tstack.length && st.tstack[st.tstack.length - 1] === 0) {
        st.tstack.pop(); st.tmpl = true; out += ' '; i++;
        continue;
      }
      if (st.tstack.length) st.tstack[st.tstack.length - 1]--;
      out += c; i++; allow = true;
      continue;
    }
    if (/[A-Za-z_$\d]/.test(c)) {
      JS_WORD_RE.lastIndex = i;
      const w = JS_WORD_RE.exec(line)[0];
      out += w; i += w.length; allow = JS_KW_BEFORE_RE.has(w);
      continue;
    }
    if (c === ' ' || c === '\t') { out += c; i++; continue; } // blanks do not change what may follow
    out += c; i++; allow = JS_REGEX_PREV.includes(c);
  }
  return out;
}

// python. st.tri = open triple-quote delimiter or ''. Returns the code without strings and '#' comments.
function scanPy(line, st) {
  const n = line.length;
  let out = '';
  let i = 0;
  if (st.tri) {
    const e = line.indexOf(st.tri);
    if (e < 0) return '';
    i = e + 3;
    st.tri = '';
  }
  while (i < n) {
    const c = line[i];
    if (c === '#') break;
    if (c === '"' || c === "'") {
      const d = c + c + c;
      if (line.startsWith(d, i)) {
        const e = line.indexOf(d, i + 3);
        if (e < 0) { st.tri = d; return out; }
        out += ' '; i = e + 3; continue;
      }
      let j = i + 1;
      while (j < n && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
      out += ' '; i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

// ---------- per-language line matchers ----------

const JS_FN = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b\s*\*?\s*([A-Za-z_$][\w$]*)/;
const JS_CLASS = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const JS_VAR_FN = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]{0,200})?=\s*(?:async\s+)?(?:function\b|\([^()]{0,300}\)\s*(?::[^=]{0,200})?=>|[A-Za-z_$][\w$]*\s*=>)/;
const JS_CONST = /^(?:export\s+)?const\s+([A-Z0-9_]+)\s*(?::[^=]{0,200})?=(?!=)/;
const TS_IFACE = /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/;
const TS_TYPE = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]{0,200}>)?\s*=/;
const TS_ENUM = /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/;
const JS_REF = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)|\bfrom\s*['"]([^'"]+)['"]/g;
const JS_BARE_IMPORT = /^\s*import\s*['"]([^'"]+)['"]/;

function jsLine(code, lang, l, out) {
  let m;
  if ((m = JS_FN.exec(code))) addSym(out, m[1], 'fn', l);
  else if ((m = JS_CLASS.exec(code))) addSym(out, m[1], 'class', l);
  else if ((m = JS_VAR_FN.exec(code))) addSym(out, m[1], 'fn', l);
  else if ((m = JS_CONST.exec(code))) addSym(out, m[1], 'const', l);
  else if (lang === 'ts') {
    if ((m = TS_IFACE.exec(code))) addSym(out, m[1], 'interface', l);
    else if ((m = TS_TYPE.exec(code))) addSym(out, m[1], 'type', l);
    else if ((m = TS_ENUM.exec(code))) addSym(out, m[1], 'enum', l);
  }
  for (const r of code.matchAll(JS_REF)) addImp(out, r[1] !== undefined ? r[1] : r[2]);
  if ((m = JS_BARE_IMPORT.exec(code))) addImp(out, m[1]);
}

const RS_FN = /^\s*(?:pub(?:\([^)]{0,40}\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern(?:\s+"[^"]{0,20}")?\s+)?fn\s+([A-Za-z_]\w*)/;
const RS_ITEM = /^\s*(?:pub(?:\([^)]{0,40}\))?\s+)?(struct|enum|trait|type)\s+([A-Za-z_]\w*)/;
const RS_MOD = /^\s*(?:pub(?:\([^)]{0,40}\))?\s+)?mod\s+([A-Za-z_]\w*)/;
const RS_CONST = /^\s*(?:pub(?:\([^)]{0,40}\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)/;
const RS_MACRO = /^\s*macro_rules!\s*([A-Za-z_]\w*)/;
const RS_MOD_DECL = /^\s*(?:pub(?:\([^)]{0,40}\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/;
const RS_USE = /^\s*(?:pub(?:\([^)]{0,40}\))?\s+)?use\s+([^;]{1,1000});/;

// 'crate::a::b::{c, d}' -> 'crate::a::b'; 'std::fmt as f' -> 'std::fmt'
function usePath(body) {
  let p = body.trim();
  const brace = p.indexOf('{');
  if (brace >= 0) p = p.slice(0, brace);
  return p.replace(/\s+as\s+\w+$/, '').replace(/::\*$/, '').replace(/::\s*$/, '').replace(/\s+/g, '');
}

const RS_USE_START = /^\s*(?:pub(?:\([^)]{0,40}\))?\s+)?use\s/;
const RS_USE_MAX_LINES = 200;

// text: one use statement, possibly joined from several lines; reads up to the first ';'
function rustUse(text, out) {
  const m = RS_USE.exec(text);
  if (!m) return;
  const p = usePath(m[1]);
  if (p) addImp(out, 'use:' + p);
}

// st.use = {text, n} while a multi-line use statement is open (until ';', at most RS_USE_MAX_LINES lines)
function rustLine(code, l, out, st) {
  let m;
  if (st.use) {
    st.use.text += ' ' + code;
    st.use.n++;
    if (code.includes(';') || st.use.n >= RS_USE_MAX_LINES) {
      const text = st.use.text;
      st.use = null;
      rustUse(text, out);
    }
    return;
  }
  if ((m = RS_FN.exec(code))) addSym(out, m[1], 'fn', l);
  else if ((m = RS_ITEM.exec(code))) addSym(out, m[2], m[1], l);
  else if ((m = RS_MOD.exec(code))) addSym(out, m[1], 'mod', l);
  else if ((m = RS_CONST.exec(code))) addSym(out, m[1], 'const', l);
  else if ((m = RS_MACRO.exec(code))) addSym(out, m[1], 'macro', l);
  if ((m = RS_MOD_DECL.exec(code))) addImp(out, 'mod:' + m[1]);
  if (RS_USE_START.test(code)) {
    if (code.includes(';')) rustUse(code, out);
    else st.use = { text: code, n: 1 };
  }
}

const PY_DEF = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/;
const PY_CLASS = /^\s*class\s+([A-Za-z_]\w*)/;
const PY_CONST = /^([A-Z_][A-Z0-9_]*)\s*(?::[^=]{0,200})?=(?!=)/;
const PY_IMPORT = /^\s*import\s+(.+)$/;
const PY_FROM = /^\s*from\s+(\.*)([A-Za-z_][\w.]*)?\s+import\s+(.+)$/;

function pyNames(list) {
  return list.replace(/[()\\]/g, '').split(',').map((p) => p.trim().split(/\s+as\s+/)[0].trim());
}

const PY_MAX_LINES = 200;

// text: one 'from' statement, possibly joined from several lines
function pyFrom(text, out) {
  const m = PY_FROM.exec(text);
  if (!m) return;
  const dots = m[1];
  const mod = m[2] || '';
  if (mod) addImp(out, dots + mod);
  else if (dots) for (const name of pyNames(m[3])) if (isIdent(name)) addImp(out, dots + name);
}

// st.pyFrom = {text, n} while 'from x import (' is open (until ')', at most PY_MAX_LINES lines)
function pyLine(code, l, out, st) {
  let m;
  if (st.pyFrom) {
    st.pyFrom.text += ' ' + code;
    st.pyFrom.n++;
    if (code.includes(')') || st.pyFrom.n >= PY_MAX_LINES) {
      const text = st.pyFrom.text;
      st.pyFrom = null;
      pyFrom(text, out);
    }
    return;
  }
  if ((m = PY_DEF.exec(code))) addSym(out, m[1], 'fn', l);
  else if ((m = PY_CLASS.exec(code))) addSym(out, m[1], 'class', l);
  else if ((m = PY_CONST.exec(code))) addSym(out, m[1], 'const', l);
  if ((m = PY_IMPORT.exec(code))) {
    for (const name of pyNames(m[1])) if (/^[A-Za-z_][\w.]*$/.test(name)) addImp(out, name);
  } else if (PY_FROM.test(code)) {
    if (/\bimport\s*\(/.test(code) && !code.includes(')')) st.pyFrom = { text: code, n: 1 };
    else pyFrom(code, out);
  }
}

const JV_TYPE = /^\s*(?:@[\w.]+(?:\([^)]{0,200}\))?\s+)*(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed|strictfp)\s+)*(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/;
const JV_METHOD = /^\s+(?:@[\w.]+(?:\([^)]{0,200}\))?\s+)*((?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\s+)*)(?:<[^<>]{0,100}>\s*)?([A-Za-z_][\w.$]*(?:<[^<>]{0,100}>)?(?:\[\])*)\s+([A-Za-z_$][\w$]*)\s*\(/;
const JV_ACCESS = /\b(public|private|protected|static)\b/;
const JV_NOT_METHOD = new Set(['if', 'for', 'while', 'switch', 'return', 'new', 'catch', 'else', 'do', 'throw', 'try', 'synchronized', 'case']);
const JV_IMPORT = /^\s*import\s+(?:static\s+)?([A-Za-z_][\w.]*(?:\.\*)?)\s*;/;

function javaLine(code, l, out) {
  let m;
  if ((m = JV_TYPE.exec(code))) {
    addSym(out, m[2], m[1] === 'record' ? 'class' : m[1], l);
  } else if ((m = JV_METHOD.exec(code))) {
    if (JV_ACCESS.test(m[1]) && !JV_NOT_METHOD.has(m[2]) && !JV_NOT_METHOD.has(m[3])) addSym(out, m[3], 'fn', l);
  }
  if ((m = JV_IMPORT.exec(code))) addImp(out, m[1]);
}

const KT_FUN = /^\s*(?:(?:private|public|internal|protected|open|abstract|sealed|data|inline|suspend|override|operator|infix|tailrec|external|const|lateinit|actual|expect)\s+)*fun\s+(?:<[^<>]{0,100}>\s*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/;
const KT_TYPE = /^\s*(?:(?:private|public|internal|protected|open|abstract|sealed|data|enum|annotation|inner|value|actual|expect|companion|const)\s+)*(class|object|interface)\s+([A-Za-z_]\w*)/;
const KT_IMPORT = /^\s*import\s+([A-Za-z_][\w.]*(?:\.\*)?)(?:\s+as\s+\w+)?\s*;?\s*$/;

function kotlinLine(code, l, out) {
  let m;
  if ((m = KT_FUN.exec(code))) addSym(out, m[1], 'fn', l);
  else if ((m = KT_TYPE.exec(code))) addSym(out, m[2], m[1] === 'interface' ? 'interface' : 'class', l);
  if ((m = KT_IMPORT.exec(code))) addImp(out, m[1]);
}

const GO_FUNC = /^func\s+(?:\([^)]{0,200}\)\s*)?([A-Za-z_]\w*)/;
const GO_TYPE = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/;
const GO_IMPORT_ONE = /^import\s+(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/;
const GO_IMPORT_OPEN = /^import\s*\(/;
const GO_IMPORT_ITEM = /^\s*(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/;
const GO_IMPORT_CLOSE = /^\s*\)/;

function goLine(code, l, out, st) {
  let m;
  if (st.goImp) {
    if (GO_IMPORT_CLOSE.test(code)) st.goImp = false;
    else if ((m = GO_IMPORT_ITEM.exec(code))) addImp(out, m[1]);
    return;
  }
  if ((m = GO_FUNC.exec(code))) addSym(out, m[1], 'fn', l);
  else if ((m = GO_TYPE.exec(code))) addSym(out, m[1], m[2], l);
  if (GO_IMPORT_OPEN.test(code)) st.goImp = true;
  else if ((m = GO_IMPORT_ONE.exec(code))) addImp(out, m[1]);
}

const SH_FN_PAREN = /^\s*([A-Za-z_][\w.:-]*)\s*\(\s*\)\s*\{/;
const SH_FN_KW = /^\s*function\s+([A-Za-z_][\w.:-]*)/;
const SH_SOURCE = /^\s*(?:source|\.)\s+(\S+)/;

function shellLine(code, l, out) {
  let m;
  if ((m = SH_FN_KW.exec(code)) || (m = SH_FN_PAREN.exec(code))) addSym(out, m[1], 'fn', l);
  if ((m = SH_SOURCE.exec(code))) addImp(out, m[1].replace(/;$/, '').replace(/^["']|["']$/g, ''));
}

function scanLine(code, lang, l, out, st) {
  if (!code.trim()) return;
  switch (lang) {
    case 'js': case 'ts': return jsLine(code, lang, l, out);
    case 'rust': return rustLine(code, l, out, st);
    case 'python': return pyLine(code, l, out, st);
    case 'java': return javaLine(code, l, out);
    case 'kotlin': return kotlinLine(code, l, out);
    case 'go': return goLine(code, l, out, st);
    case 'shell': return shellLine(code, l, out);
    default: return undefined;
  }
}

// ---------- desc: first meaningful comment in the first lines ----------

// t: trimmed line. Returns the cleaned comment text, or '' when it is not a usable comment.
function commentText(t, lang) {
  let s;
  if (lang === 'python' || lang === 'shell') {
    if (!t.startsWith('#')) return '';
    s = t.slice(1);
  } else if (t.startsWith('//')) {
    s = t.slice(2).replace(/^[/!]+/, '');
  } else if (t.startsWith('/*')) {
    s = t.slice(2).replace(/\*\/\s*$/, '');
  } else if (t.startsWith('*') && !t.startsWith('*/')) {
    s = t.slice(1); // middle line of a block comment
  } else {
    return '';
  }
  s = s.trim();
  if (!s || /^[=\-*_#~\s]+$/.test(s) || /copyright|spdx/i.test(s)) return '';
  return cut(s, DESC_MAX).trim();
}

function descOf(lines, lang) {
  const max = Math.min(lines.length, DESC_LINES);
  for (let i = 0; i < max; i++) {
    const raw = lines[i];
    if (raw.length > MAX_LINE) continue;
    const t = raw.trim();
    if (/^(#!|['"]use strict['"])/.test(t)) continue;
    const r = commentText(t, lang);
    if (r) return r;
  }
  return '';
}

// ---------- markdown ----------

const MD_FENCE = /^ {0,3}(`{3,}|~{3,})/;
const MD_FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const MD_HEAD = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;

function parseMarkdown(lines) {
  const out = { symbols: [], imports: [], desc: '' };
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.length > MAX_LINE) continue;
    const f = MD_FENCE.exec(raw);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && MD_FENCE_CLOSE.test(raw)) fence = '';
      continue;
    }
    if (f) { fence = f[1]; continue; }
    const h = MD_HEAD.exec(raw);
    if (!h) continue;
    const text = cut((h[2] || '').replace(/[ \t]+#+[ \t]*$/, '').trim());
    if (!text) continue;
    if (out.symbols.length < MAX_MD_ENTRIES) out.symbols.push({ n: text, k: 'heading', l: i + 1, d: h[1].length });
  }
  if (out.symbols.length) out.desc = out.symbols[0].n;
  return out;
}

// ---------- parseSource ----------

// ---------- exported symbols ----------

// Per-line rule: is the symbol declared on this (scanned) code line exported? Only exported symbols get x:true.
function exportedOf(lang, code, name) {
  switch (lang) {
    case 'js': case 'ts': return /^\s*export\b/.test(code);
    case 'rust': return /^\s*pub\b/.test(code); // any pub, pub(crate) included
    case 'python': return !/^\s/.test(code) && !name.startsWith('_'); // top level only
    case 'java': return /\bpublic\b/.test(code);
    case 'kotlin': return !/\b(?:private|internal)\b/.test(code);
    case 'go': return /^[A-Z]/.test(name);
    default: return false;
  }
}

const JS_EXP_PROP = /\bexports\.([A-Za-z_$][\w$]*)\s*=(?!=)/g; // exports.name = / module.exports.name =
const JS_EXP_SINGLE = /\bmodule\.exports\s*=\s*([A-Za-z_$][\w$]*)\b(?!\s*[.(\[])/g; // module.exports = name
const JS_EXP_OBJ = /\bmodule\.exports\s*=\s*\{/g; // module.exports = { ... } (may span lines)
const JS_EXP_MAX = 20000; // chars read from one object literal
const JS_EXP_ITEM = /^\s*([A-Za-z_$][\w$]*)/; // key, shorthand or method name at the start of an entry

// Text from the '{' at index `from` to its matching '}' (or to JS_EXP_MAX chars), without the braces.
function braceBody(text, from) {
  const max = Math.min(text.length, from + JS_EXP_MAX);
  let depth = 0;
  for (let i = from; i < max; i++) {
    const c = text[i];
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') {
      depth--;
      if (depth === 0) return text.slice(from + 1, i);
    }
  }
  return text.slice(from + 1, max);
}

// Splits an object body on top-level commas.
function topItems(body) {
  const items = [];
  let depth = 0;
  let cur = '';
  for (const c of body) {
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth--;
    if (c === ',' && depth === 0) { items.push(cur); cur = ''; } else cur += c;
  }
  items.push(cur);
  return items;
}

// Names exported by CommonJS code in joined (scanned) js/ts text.
function jsExportNames(text) {
  const names = new Set();
  for (const m of text.matchAll(JS_EXP_PROP)) names.add(m[1]);
  for (const m of text.matchAll(JS_EXP_SINGLE)) names.add(m[1]);
  for (const m of text.matchAll(JS_EXP_OBJ)) {
    for (const item of topItems(braceBody(text, m.index + m[0].length - 1))) {
      if (item.trim().startsWith('...')) continue;
      const k = JS_EXP_ITEM.exec(item);
      if (k) names.add(k[1]);
    }
  }
  return names;
}

/** parseSource(text, lang) -> {symbols:[{n,k,l,d?,x?}], imports:[string], desc:string}. x:true = exported. */
function parseSource(text, lang) {
  const out = { symbols: [], imports: [], desc: '' };
  if (typeof text !== 'string' || !text) return out;
  const lines = text.split(/\r\n|\r|\n/);
  if (lang === 'markdown') return parseMarkdown(lines);
  if (!LANG_SET.has(lang)) return out;
  const isJs = lang === 'js' || lang === 'ts';
  const codes = [];
  const st = { block: 0, tmpl: false, tstack: [], tri: '', goImp: false, use: null, pyFrom: null };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const startsIn = st.block > 0 || st.tri !== '';
    let code;
    if (lang === 'python') code = scanPy(raw, st);
    else if (lang === 'shell') code = raw;
    else if (isJs) code = scanJs(raw, st);
    else code = scanC(raw, st, lang);
    if (isJs) codes.push(code);
    if (startsIn || raw.length > MAX_LINE) continue;
    const before = out.symbols.length;
    scanLine(code, lang, i + 1, out, st);
    for (let k = before; k < out.symbols.length; k++) {
      const s = out.symbols[k];
      if (exportedOf(lang, code, s.n)) s.x = true;
    }
  }
  if (isJs && out.symbols.length) {
    const names = jsExportNames(codes.join('\n'));
    for (const s of out.symbols) if (names.has(s.n)) s.x = true;
  }
  out.desc = descOf(lines, lang);
  return out;
}

// ---------- resolveImports ----------

const JS_EXTS = ['.js', '.ts', '.mjs', '.cjs', '.jsx', '.tsx', '.json'];

function firstOf(cands, paths) {
  for (const c of cands) if (paths.has(c)) return [c];
  return [];
}

// nearest 'src' folder above the file, or null
function srcRoot(p) {
  const dirs = path.dirname(p).split('/');
  const i = dirs.lastIndexOf('src');
  return i < 0 ? null : dirs.slice(0, i + 1).join('/');
}

function jsTargets(f, imp, ctx) {
  if (!imp.startsWith('./') && !imp.startsWith('../')) return [];
  const base = path.join(path.dirname(f.p), imp);
  if (base === '..' || base.startsWith('../')) return [];
  const cands = [base, ...JS_EXTS.map((e) => base + e), base + '/index.js', base + '/index.ts'];
  return firstOf(cands, ctx.paths); // first existing one, as Node does
}

function rustTargets(f, imp, ctx) {
  const dir = path.dirname(f.p);
  const base = path.basename(f.p);
  const childDir = ['lib.rs', 'main.rs', 'mod.rs'].includes(base) ? dir : path.join(dir, base.replace(/\.rs$/, ''));
  if (imp.startsWith('mod:')) {
    const name = imp.slice(4);
    if (!isIdent(name)) return [];
    return firstOf([path.join(childDir, name + '.rs'), path.join(childDir, name, 'mod.rs')], ctx.paths);
  }
  if (!imp.startsWith('use:')) return [];
  let segs = imp.slice(4).split('::');
  let from;
  if (segs[0] === 'self') {
    from = childDir;
    segs = segs.slice(1);
  } else if (segs[0] === 'crate' || segs[0] === 'super') {
    const root = srcRoot(f.p);
    if (!root) return [];
    if (segs[0] === 'crate') {
      from = root;
      segs = segs.slice(1);
    } else {
      from = childDir;
      while (segs[0] === 'super') {
        if (from === root) return [];
        from = path.dirname(from);
        segs = segs.slice(1);
      }
    }
  } else {
    return []; // external crates are ignored
  }
  if (!segs.length || !segs.every((s) => isIdent(s))) return [];
  // longest prefix first
  for (let k = segs.length; k >= 1; k--) {
    const pre = path.join(from, ...segs.slice(0, k));
    const hit = firstOf([pre + '.rs', path.join(pre, 'mod.rs')], ctx.paths);
    if (hit.length) return hit;
  }
  return [];
}

function pyTargets(f, imp, ctx) {
  const dir = path.dirname(f.p);
  if (imp.startsWith('.')) {
    const m = /^(\.+)(.*)$/.exec(imp);
    const dots = m[1].length;
    const rest = m[2];
    let b = dir;
    for (let i = 1; i < dots; i++) {
      if (b === '.') return [];
      b = path.dirname(b);
    }
    if (!rest) return firstOf([path.join(b, '__init__.py')], ctx.paths);
    const parts = rest.split('.');
    if (!parts.every((s) => isIdent(s))) return [];
    const pre = path.join(b, ...parts);
    return firstOf([pre + '.py', path.join(pre, '__init__.py')], ctx.paths);
  }
  const segs = imp.split('.');
  if (!segs.every((s) => isIdent(s))) return [];
  const fromRoot = firstOf([path.join(...segs) + '.py', path.join(...segs, '__init__.py')], ctx.paths);
  if (fromRoot.length) return fromRoot;
  const pre = path.join(dir, ...segs);
  return firstOf([pre + '.py', path.join(pre, '__init__.py')], ctx.paths);
}

function jvTargets(imp, ctx) {
  const segs = imp.split('.');
  const name = segs[segs.length - 1];
  if (!segs.every((s) => isIdent(s))) return [];
  const rel = segs.join('/');
  return (ctx.byStem.get(name) || []).filter((p) => {
    const noExt = p.replace(/\.(java|kt)$/, '');
    return noExt === rel || noExt.endsWith('/' + rel);
  });
}

function shTargets(f, imp, ctx) {
  if (imp.startsWith('/')) return [];
  const t = path.join(path.dirname(f.p), imp);
  if (t === '..' || t.startsWith('../')) return [];
  return ctx.paths.has(t) ? [t] : [];
}

function targetsOf(f, imp, ctx) {
  switch (f.lang) {
    case 'js': case 'ts': return jsTargets(f, imp, ctx);
    case 'rust': return rustTargets(f, imp, ctx);
    case 'python': return pyTargets(f, imp, ctx);
    case 'java': case 'kotlin': return jvTargets(imp, ctx);
    case 'shell': return shTargets(f, imp, ctx);
    default: return [];
  }
}

/** resolveImports(files) -> Map(path -> sorted [paths]); files = [{p, lang, imports}]. Every input file is a key. */
function resolveImports(files) {
  const list = Array.isArray(files) ? files.filter((f) => f && typeof f.p === 'string') : [];
  const paths = new Set(list.map((f) => f.p));
  const byStem = new Map();
  for (const f of list) {
    if (f.lang !== 'java' && f.lang !== 'kotlin') continue;
    const stem = path.basename(f.p).replace(/\.(java|kt)$/, '');
    if (!byStem.has(stem)) byStem.set(stem, []);
    byStem.get(stem).push(f.p);
  }
  const ctx = { paths, byStem };
  const res = new Map();
  for (const f of list) {
    const found = new Set();
    const imps = Array.isArray(f.imports) ? f.imports : [];
    for (const imp of imps) {
      if (typeof imp !== 'string') continue;
      for (const t of targetsOf(f, imp, ctx)) if (t !== f.p) found.add(t);
    }
    res.set(f.p, [...found].sort());
  }
  return res;
}

// ---------- isTest ----------

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
const TEST_NAMES = [/^.+\.test\..+$/, /^.+\.spec\..+$/, /^.+_test\..+$/, /^test_.*\.py$/, /^.+Tests?\.java$/];

/** isTest(relPath) -> true for test folders (test|tests|__tests__|spec) and test file names. */
function isTest(relPath) {
  const parts = String(relPath || '').split('/');
  if (parts.some((s) => TEST_DIRS.has(s))) return true;
  const name = parts[parts.length - 1];
  return TEST_NAMES.some((re) => re.test(name));
}

module.exports = { langOf, parseSource, resolveImports, isTest };
