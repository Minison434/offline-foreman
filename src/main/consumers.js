'use strict';
// "Were all consumers updated?": what a changed or removed export of a js/ts file is still used by. No model.
// exportView(text) -> Map(name -> signature); changedNames(before, after) -> [{name, state}];
// importUses(text) -> [{spec, names, reexport}]; createConsumerCheck({root, read}) -> {before, report}.
// The file list comes from projectmap.buildMap, specifiers are resolved by mapparse.resolveImports.
// One check object is one run: the map and the parsed files are kept in it (a file is parsed again when its
// mtime or size changes, or after before()). report has a time limit; when it is missed, or on an error, the
// answer says "incomplete", never a silent "nothing uses it".
// require(path.join(__dirname, 'x')) and __dirname + '/x' are followed when they can be computed from the text.
// A star re-export (export * from 's', module.exports = require('s')) shows in a view as the name '*:s'.
// Aliases: compilerOptions.baseUrl and paths (patterns with one '*') of tsconfig.json, else jsconfig.json, in the
// project root only. "extends" is NOT followed: aliases declared in an extended config are not seen.
const fs = require('fs');
const path = require('path');
const projectmap = require('./projectmap');
const { resolveImports, langOf } = require('./mapparse');

// ---------- tokens ----------

const ID_RE = /[\p{L}_$][\p{L}\p{N}_$\u200c\u200d]*/uy;
const NUM_RE = /\.?\d(?:[\w.]|(?<=[eE])[+-])*/y;
const PUNCT_RE = /\.\.\.|=>|\?\.(?!\d)|>>>=|===|!==|\*\*=|<<=|>>=|&&=|\|\|=|\?\?=|==|!=|<=|>=|&&|\|\||\?\?|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|\*\*|<<|./y;
const REGEX_KW = new Set(['return', 'typeof', 'case', 'of', 'in', 'delete', 'void', 'instanceof', 'new', 'throw', 'yield', 'await', 'else', 'do']);

// Tokens {t: 'id'|'str'|'num'|'re'|'tpl'|'p', v, nl}; comments are dropped, ${...} of templates is tokenized in ( ).
function tokenize(src) {
  const out = [];
  const tmpl = []; // brace depth inside each open ${
  const n = src.length;
  let i = 0;
  let nl = true;
  const push = (t, v) => { out.push({ t, v, nl }); nl = false; };
  const template = () => { // i is inside a template literal
    while (i < n) {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '`') { i++; return; }
      if (src[i] === '$' && src[i + 1] === '{') { i += 2; tmpl.push(0); push('p', '('); return; }
      i++;
    }
  };
  while (i < n) {
    const c = src[i];
    if (c === '\n') { nl = true; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') {
      const e = src.indexOf('\n', i);
      i = e < 0 ? n : e;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      const stop = e < 0 ? n : e + 2;
      if (src.slice(i, stop).includes('\n')) nl = true;
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      push('str', src.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    if (c === '`') { push('tpl', '`'); i++; template(); continue; }
    if (c === '/') {
      const p = out[out.length - 1];
      const allowed = !p || (p.t === 'p' && ![')', ']', '<'].includes(p.v)) || (p.t === 'id' && REGEX_KW.has(p.v));
      if (allowed) {
        let cls = false;
        let j = i + 1;
        for (; j < n && src[j] !== '\n'; j++) {
          if (src[j] === '\\') j++;
          else if (cls) cls = src[j] !== ']';
          else if (src[j] === '[') cls = true;
          else if (src[j] === '/') break;
        }
        if (src[j] === '/') {
          j++;
          while (j < n && /[a-z]/.test(src[j])) j++;
          push('re', src.slice(i, j));
          i = j;
          continue;
        }
      }
    }
    if (tmpl.length && (c === '{' || c === '}')) {
      if (c === '{') tmpl[tmpl.length - 1]++;
      else if (tmpl[tmpl.length - 1] === 0) { tmpl.pop(); push('p', ')'); i++; template(); continue; }
      else tmpl[tmpl.length - 1]--;
    }
    ID_RE.lastIndex = i;
    let m = ID_RE.exec(src);
    if (m) { push('id', m[0]); i += m[0].length; continue; }
    NUM_RE.lastIndex = i;
    m = NUM_RE.exec(src);
    if (m) { push('num', m[0]); i += m[0].length; continue; }
    if (c === '#') { ID_RE.lastIndex = i + 1; m = ID_RE.exec(src); if (m) { push('id', '#' + m[0]); i += m[0].length + 1; continue; } }
    PUNCT_RE.lastIndex = i;
    m = PUNCT_RE.exec(src);
    const v = m ? m[0] : c;
    push('p', v);
    i += v.length;
  }
  return out;
}

// ---------- parse helpers ----------

const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);

function context(text) {
  const tok = tokenize(String(text || ''));
  const match = new Array(tok.length).fill(-1);
  const depth = new Array(tok.length).fill(0);
  const stack = [];
  for (let i = 0; i < tok.length; i++) {
    const p = tok[i].t === 'p' ? tok[i].v : '';
    if (CLOSE.has(p) && stack.length) { const o = stack.pop(); match[o] = i; match[i] = o; }
    depth[i] = stack.length;
    if (OPEN.has(p)) stack.push(i);
  }
  return { tok, match, depth };
}

const V = (c, i) => (c.tok[i] && (c.tok[i].t === 'p' || c.tok[i].t === 'id') ? c.tok[i].v : '');
const isId = (c, i) => !!c.tok[i] && c.tok[i].t === 'id';
const isStr = (c, i) => !!c.tok[i] && c.tok[i].t === 'str';
const dotted = (c, i) => V(c, i - 1) === '.' || V(c, i - 1) === '?.';
// index of the closing bracket of the one at i (end of file if unclosed)
const close = (c, i) => (c.match[i] > i ? c.match[i] : c.tok.length);

const join = (c, a, b) => {
  let s = '';
  for (let i = a; i < b; i++) {
    const t = c.tok[i];
    if (t.v === ',' && (i + 1 >= b || [')', ']', '}'].includes(c.tok[i + 1].v))) continue; // trailing comma
    const v = t.t === 'str' ? JSON.stringify(t.v) : t.v;
    if (/[\w$]$/.test(s) && /^[\w$]/.test(v)) s += ' ';
    s += v;
  }
  return s;
};
const params = (c, open) => '(' + join(c, open + 1, close(c, open)) + ')';

// Splits tokens (a, b) on commas of the same level -> [[from, to]].
function split(c, a, b) {
  const res = [];
  let s = a;
  for (let i = a; i < b; i++) {
    if (OPEN.has(V(c, i))) { i = close(c, i); continue; }
    if (V(c, i) === ',') { res.push([s, i]); s = i + 1; }
  }
  if (s < b) res.push([s, b]);
  return res;
}

// Skips a <...> group starting at i.
function skipAngle(c, i) {
  if (V(c, i) !== '<') return i;
  let d = 0;
  for (; i < c.tok.length; i++) {
    const v = V(c, i);
    if (v === '<') d++;
    else if (v === '>') d--;
    else if (v === '>>') d -= 2;
    else if (v === '>>>') d -= 3;
    if (d <= 0) return i + 1;
  }
  return i;
}

// Signature of a class whose 'class' keyword is at i: names of public methods with parameters.
function classSig(c, i) {
  let j = i + 1;
  while (j < c.tok.length && V(c, j) !== '{') j = V(c, j) === '(' ? close(c, j) + 1 : j + 1;
  const end = close(c, j);
  const found = [];
  let prefix = '';
  for (let k = j + 1; k < end; k++) {
    const v = V(c, k);
    if (v === '{' || v === '[') { k = close(c, k); continue; }
    if (v === '(') { k = close(c, k); continue; }
    if (v === ';') { prefix = ''; continue; }
    if (['static', 'get', 'set'].includes(v) && (isId(c, k + 1) || isStr(c, k + 1))) { prefix += v + ' '; continue; }
    if (!isId(c, k) && !isStr(c, k)) continue;
    if (dotted(c, k)) continue;
    const hidden = v.startsWith('#') || V(c, k - 1) === 'private' || V(c, k - 2) === 'private';
    const after = skipAngle(c, V(c, k + 1) === '?' ? k + 2 : k + 1);
    let sig = null;
    let stop = k;
    if (V(c, after) === '(') { sig = params(c, after); stop = close(c, after); }
    else if (V(c, after) === '=') {
      const f = funcSig(c, after + 1);
      if (f !== null) sig = f;
    }
    if (sig !== null) {
      if (!hidden) found.push(prefix + c.tok[k].v + sig);
      prefix = '';
      k = stop;
    }
  }
  return 'class{' + found.sort().join(',') + '}';
}

// Signature when the expression at i is a function, arrow or class; else null.
function funcSig(c, i) {
  if (V(c, i) === 'async' && !['=>', '.', '(', ''].includes(V(c, i + 1))) i++;
  else if (V(c, i) === 'async' && V(c, i + 1) === '(') i++;
  if (V(c, i) === 'class') return classSig(c, i);
  if (V(c, i) === 'function') {
    let j = i + 1;
    if (V(c, j) === '*') j++;
    if (isId(c, j)) j++;
    j = skipAngle(c, j);
    return V(c, j) === '(' ? params(c, j) : null;
  }
  if (isId(c, i) && V(c, i + 1) === '=>') return '(' + V(c, i) + ')';
  const j = skipAngle(c, i);
  if (V(c, j) !== '(') return null;
  const e = close(c, j);
  if (V(c, e + 1) === '=>') return params(c, j);
  if (V(c, e + 1) === ':') { // TS return type
    for (let k = e + 2; k < c.tok.length; k++) {
      const v = V(c, k);
      if (v === '=>') return params(c, j);
      if (OPEN.has(v)) { k = close(c, k); continue; }
      if (v === ';' || v === ',' || v === '=' || CLOSE.has(v)) break;
    }
  }
  return null;
}

// Is i past the end of a simple expression?
function ends(c, i) {
  const t = c.tok[i];
  if (!t || [',', ';', '}', ')', ']'].includes(V(c, i))) return true;
  return t.nl && !['.', '?.', '(', '[', '=>'].includes(t.v) && (t.t !== 'p' || t.v === '{');
}

// ---------- static paths ----------

// Stands for the folder of the parsed file: deep enough for any '..', and only the relative result is used.
const HERE = '/_'.repeat(40) + '/\0here';

// A value known from the text alone -> {s, dir: made from __dirname, end} or null. Nothing is executed.
function staticAt(c, i, seen) {
  let v = termAt(c, i, seen);
  while (v && V(c, v.end) === '+') {
    const r = termAt(c, v.end + 1, seen);
    // __dirname + 'x' would name a sibling of the folder of the file
    if (!r || r.dir || (v.s === HERE && !r.s.startsWith('/'))) return null;
    v = { s: v.s + r.s, dir: v.dir, end: r.end };
  }
  return v;
}

function termAt(c, i, seen) {
  if (isStr(c, i)) return { s: c.tok[i].v, dir: false, end: i + 1 };
  if (!isId(c, i) || dotted(c, i)) return null;
  const name = c.tok[i].v;
  if (name === '__dirname') return { s: HERE, dir: true, end: i + 1 };
  if (name === 'path' && V(c, i + 1) === '.' && ['join', 'resolve'].includes(V(c, i + 2)) && V(c, i + 3) === '(') {
    const e = close(c, i + 3);
    const parts = [];
    for (const [a, b] of split(c, i + 4, e)) {
      const part = staticAt(c, a, seen);
      if (!part || part.end !== b) return null;
      parts.push(part);
    }
    if (!parts.length || !parts[0].dir) return null;
    const resolve = V(c, i + 2) === 'resolve';
    // a later folder or (for resolve) absolute part would drop what is before it: not followed
    if (parts.slice(1).some((x) => x.dir || (resolve && x.s.startsWith('/')))) return null;
    return { s: path.posix.join(...parts.map((x) => x.s)), dir: true, end: e + 1 };
  }
  const value = constsOf(c).get(name);
  if (value === undefined || seen.has(name)) return null;
  seen.add(name);
  const v = staticAt(c, value, seen);
  seen.delete(name);
  return v && ends(c, v.end) ? { s: v.s, dir: v.dir, end: i + 1 } : null;
}

// top level const name -> token index of its value
function constsOf(c) {
  if (!c.consts) {
    c.consts = new Map();
    for (let i = 0; i < c.tok.length; i++) {
      if (c.depth[i] !== 0 || V(c, i) !== 'const' || dotted(c, i)) continue;
      for (const d of declarators(c, i + 1)) if (d.value !== null) c.consts.set(d.name, d.value);
    }
  }
  return c.consts;
}

// The specifier of a computed require argument that fills (from, to), or null.
function computedSpec(c, from, to) {
  const v = staticAt(c, from, new Set());
  if (!v || !v.dir || v.end !== to) return null;
  const rel = path.posix.relative(HERE, path.posix.normalize(v.s));
  if (!rel) return '.';
  return rel === '..' || rel.startsWith('../') ? rel : './' + rel;
}

// require('s') / import('s') at i -> {spec, end: index after ')', dynamic}
function requireAt(c, i) {
  if (V(c, i) === 'await') i++;
  const k = V(c, i);
  if ((k !== 'require' && k !== 'import') || dotted(c, i)) return null;
  if (V(c, i + 1) !== '(') return null;
  if (isStr(c, i + 2) && V(c, i + 3) === ')') return { spec: c.tok[i + 2].v, end: i + 4, at: i, dynamic: k === 'import' };
  const e = close(c, i + 1);
  const spec = computedSpec(c, i + 2, e);
  return spec === null ? null : { spec, end: e + 1, at: i, dynamic: k === 'import' };
}

// .name / ?.name / ['name'] at i -> {name, end} or null
function memberAt(c, i) {
  if ((V(c, i) === '.' || V(c, i) === '?.') && isId(c, i + 1)) return { name: c.tok[i + 1].v, end: i + 2 };
  if (V(c, i) === '?.') i++;
  if (V(c, i) === '[' && isStr(c, i + 1) && V(c, i + 2) === ']') return { name: c.tok[i + 1].v, end: i + 3 };
  return null;
}

// A value: {sig, ref}. ref: {spec, member} | {id, member} | null; ref.at = token of the require or identifier.
function valueAt(c, i) {
  const sig = funcSig(c, i);
  if (sig !== null) return { sig, ref: null };
  const r = requireAt(c, i);
  if (r) {
    const m = memberAt(c, r.end);
    if (ends(c, m ? m.end : r.end)) return { sig: '', ref: { spec: r.spec, member: m && m.name, at: r.at } };
  } else if (isId(c, i)) {
    const m = memberAt(c, i + 1);
    if (ends(c, m ? m.end : i + 1)) return { sig: '', ref: { id: V(c, i), member: m && m.name, at: i } };
  }
  return { sig: '', ref: null };
}

// ---------- declarations, bindings, exports ----------

// Names of a { a, b: c, ...d } pattern at i -> [{orig, local, rest}]
function pattern(c, i) {
  const res = [];
  for (const [a, b] of split(c, i + 1, close(c, i))) {
    if (V(c, a) === '...') { res.push({ orig: null, local: V(c, a + 1), rest: true }); continue; }
    if (V(c, a) === 'type' && isId(c, a + 1)) a++;
    if (!isId(c, a) && !isStr(c, a)) continue;
    let local = c.tok[a].v;
    if ((V(c, a + 1) === ':' || V(c, a + 1) === 'as') && a + 2 < b) local = V(c, a + 2);
    res.push({ orig: c.tok[a].v, local, rest: false });
  }
  return res;
}

function analyze(text) {
  const c = context(text);
  const n = c.tok.length;
  const locals = new Map(); // top level name -> {sig, alias}
  const binds = new Map(); // name -> {spec, orig} (orig null = the whole module)
  const bindAt = new Set(); // tokens that declare or import, not uses
  const imports = new Map(); // spec -> {names:Set, all, reexport:Map, star}
  const entries = []; // {name, sig, ref, cjs}
  const stars = []; // {spec, esm, at}

  const imp = (spec) => {
    let r = imports.get(spec);
    if (!r) imports.set(spec, r = { names: new Set(), whole: false, star: null, map: new Map() });
    return r;
  };
  const addExport = (name, v, how) => entries.push({ name, sig: v.sig, ref: v.ref, how });
  const skipImport = (from, to) => { for (let k = from; k < to; k++) bindAt.add(k); };

  // require()/import() calls
  for (let i = 0; i < n; i++) {
    const r = requireAt(c, i);
    if (!r || V(c, i) === 'await') continue;
    const u = imp(r.spec);
    let start = i;
    if (V(c, start - 1) === 'await') start--;
    const m = memberAt(c, r.end);
    const isThen = r.dynamic && m && (m.name === 'then' || m.name === 'catch');
    if (V(c, start - 1) === '=') {
      const l = start - 2;
      if (V(c, l) === '}' && c.match[l] >= 0) {
        for (const p of pattern(c, c.match[l])) {
          if (m) { u.names.add(m.name); continue; }
          if (p.rest) u.whole = true;
          else { u.names.add(p.orig); binds.set(p.local, { spec: r.spec, orig: p.orig }); }
        }
        skipImport(c.match[l], l + 1);
        continue;
      }
      if (isId(c, l) && !dotted(c, l) && V(c, l) !== 'exports') {
        bindAt.add(l);
        if (m && !isThen) { u.names.add(m.name); binds.set(V(c, l), { spec: r.spec, orig: m.name }); }
        else if (isThen) u.whole = true;
        else if (V(c, r.end) === '(') u.names.add('default');
        else binds.set(V(c, l), { spec: r.spec, orig: null });
        continue;
      }
    }
    if (isThen) u.whole = true;
    else if (m) u.names.add(m.name);
    else if (V(c, r.end) === '(') u.names.add('default');
    else {
      const prev = V(c, start - 1);
      const statement = ['', ';', '{', '}'].includes(prev) || c.tok[start].nl && !['(', ',', '=', ':', '...', 'return', '['].includes(prev);
      const after = c.tok[r.end];
      const stops = !after || after.v === ';' || after.nl;
      if (!(statement && stops)) u.pending = (u.pending || []).concat(i); // whole, unless it is an export value
    }
  }

  // import declarations
  for (let i = 0; i < n; i++) {
    if (V(c, i) !== 'import' || dotted(c, i) || V(c, i + 1) === '(' || V(c, i + 1) === '.') continue;
    let j = i + 1;
    if (isStr(c, j)) { imp(c.tok[j].v); continue; }
    if (V(c, j) === 'type' && V(c, j + 1) !== 'from' && V(c, j + 1) !== ',') j++;
    const got = []; // [local, orig]
    while (j < n && V(c, j) !== 'from' && !isStr(c, j) && V(c, j) !== ';' && V(c, j) !== '=') {
      if (V(c, j) === '{') {
        for (const p of pattern(c, j)) got.push([p.local, p.orig]);
        j = close(c, j) + 1;
      } else if (V(c, j) === '*') { got.push([V(c, j + 2), null]); j += 3; }
      else if (isId(c, j)) { got.push([V(c, j), 'default']); j++; }
      else j++;
    }
    if (V(c, j) !== 'from' || !isStr(c, j + 1)) continue; // TS "import x = require()" is handled above
    const spec = c.tok[j + 1].v;
    const u = imp(spec);
    for (const [local, orig] of got) {
      binds.set(local, { spec, orig });
      if (orig !== null) u.names.add(orig);
    }
    skipImport(i, j + 2);
  }

  // top level declarations
  for (let i = 0; i < n; i++) {
    if (c.depth[i] !== 0 || dotted(c, i)) continue;
    const v = V(c, i);
    if (v === 'function') {
      const j = V(c, i + 1) === '*' ? i + 2 : i + 1;
      if (isId(c, j)) locals.set(V(c, j), { sig: funcSig(c, i) || '' });
    } else if (v === 'class' && isId(c, i + 1)) {
      locals.set(V(c, i + 1), { sig: classSig(c, i) });
    } else if (v === 'const' || v === 'let' || v === 'var') {
      for (const d of declarators(c, i + 1)) {
        if (d.value !== null) {
          const val = valueAt(c, d.value);
          locals.set(d.name, { sig: val.sig, alias: val.ref && val.ref.id && !val.ref.member ? val.ref.id : null,
            object: literalAt(c, d.value) });
        }
      }
    }
  }
  const sigOf = (name) => {
    const seen = new Set();
    let l = locals.get(name);
    while (l && l.alias && !seen.has(l.alias)) { seen.add(l.alias); l = locals.get(l.alias); }
    return l ? l.sig : '';
  };

  const objectExports = (open) => {
    for (let [a, b] of split(c, open + 1, close(c, open))) {
      if (V(c, a) === '...') {
        const val = valueAt(c, a + 1);
        const bound = val.ref && val.ref.id && binds.get(val.ref.id);
        if (val.ref && val.ref.spec !== undefined && !val.ref.member) stars.push({ spec: val.ref.spec, at: val.ref.at });
        else if (bound && bound.orig === null && !val.ref.member) { stars.push({ spec: bound.spec }); bindAt.add(a + 1); }
        continue;
      }
      let prefix = '';
      while (a + 1 < b && ['async', '*', 'get', 'set', 'static'].includes(V(c, a)) && !['(', ':'].includes(V(c, a + 1))) {
        if (V(c, a) === 'get' || V(c, a) === 'set') prefix = V(c, a) + ' ';
        a++;
      }
      const t = c.tok[a];
      if (!t || (t.t !== 'id' && t.t !== 'str' && t.t !== 'num')) continue;
      const k = skipAngle(c, a + 1);
      if (V(c, k) === '(') addExport(t.v, { sig: prefix + params(c, k), ref: null }, 'prop');
      else if (V(c, a + 1) === ':') addExport(t.v, resolved(a + 2), 'prop');
      else {
        bindAt.add(a);
        addExport(t.v, { sig: sigOf(t.v), ref: { id: t.v, member: null, at: a, shorthand: true } }, 'prop');
      }
    }
  };
  const resolved = (i) => {
    const val = valueAt(c, i);
    if (val.ref && val.ref.id && !val.ref.member) val.sig = sigOf(val.ref.id);
    return val;
  };

  // the properties of an exported object variable: its literal and the top level name.x = ... of this file
  const variableExports = (name, open) => {
    objectExports(open);
    for (let i = 0; i < n; i++) {
      if (c.depth[i] !== 0 || dotted(c, i)) continue;
      if (V(c, i) === 'Object' && V(c, i + 2) === 'assign' && V(c, i + 3) === '(' && V(c, i + 4) === name && V(c, i + 5) === ',') {
        for (const [a] of split(c, i + 6, close(c, i + 3))) if (V(c, a) === '{') objectExports(a);
      }
      if (V(c, i) !== name) continue;
      const m = memberAt(c, i + 1);
      if (m && V(c, m.end) === '=') addExport(m.name, resolved(m.end + 1), 'prop');
    }
  };

  // module.exports = value
  const moduleValue = (i) => {
    while (V(c, i) === 'exports' && V(c, i + 1) === '=') i += 2;
    if (V(c, i) === '{') { objectExports(i); return; }
    const val = resolved(i);
    const ref = val.ref;
    if (ref && !ref.member) {
      const bound = ref.id !== undefined ? binds.get(ref.id) : null;
      const spec = ref.spec !== undefined ? ref.spec : bound && bound.orig === null ? bound.spec : undefined;
      if (spec !== undefined) {
        stars.push({ spec, at: ref.at });
        if (ref.id !== undefined) bindAt.add(ref.at);
        return;
      }
      const local = ref.id !== undefined && !bound ? locals.get(ref.id) : null;
      if (local && local.object != null && !reassigned(c, ref.id)) { variableExports(ref.id, local.object); return; }
    }
    addExport('default', val, 'default');
  };

  for (let i = 0; i < n; i++) {
    if (dotted(c, i)) continue;
    const v = V(c, i);
    if (v === 'module' && V(c, i + 1) === '.' && V(c, i + 2) === 'exports') {
      const m = memberAt(c, i + 3);
      if (m && V(c, m.end) === '=') addExport(m.name, resolved(m.end + 1), 'prop');
      else if (V(c, i + 3) === '=') moduleValue(i + 4);
    } else if (v === 'exports') {
      const m = memberAt(c, i + 1);
      if (m && V(c, m.end) === '=') addExport(m.name, resolved(m.end + 1), 'prop');
    } else if (v === 'Object' && V(c, i + 2) === 'assign' && V(c, i + 3) === '(') {
      let j = i + 4;
      if (V(c, j) === 'module') j += 2;
      if (V(c, j) !== 'exports' || V(c, j + 1) !== ',') continue;
      for (const [a] of split(c, j + 2, close(c, i + 3))) if (V(c, a) === '{') objectExports(a);
    } else if (v === 'export' && c.depth[i] === 0) {
      esmExport(i);
    }
  }

  function esmExport(i) {
    let j = i + 1;
    while (['declare', 'abstract'].includes(V(c, j))) j++;
    if (V(c, j) === 'type' && (V(c, j + 1) === '{' || V(c, j + 1) === '*')) j++;
    const v = V(c, j);
    if (v === 'default') {
      const val = resolved(j + 1);
      if (V(c, j + 1) === 'async' || val.sig) val.sig = funcSig(c, j + 1) || val.sig;
      addExport('default', val, 'named');
    } else if (v === '*') {
      if (V(c, j + 1) === 'as' && V(c, j + 3) === 'from' && isStr(c, j + 4)) {
        addExport(V(c, j + 2), { sig: '', ref: null }, 'named');
        imp(c.tok[j + 4].v).whole = true;
      } else if (V(c, j + 1) === 'from' && isStr(c, j + 2)) stars.push({ spec: c.tok[j + 2].v, esm: true });
    } else if (v === '{') {
      const e = close(c, j);
      const spec = V(c, e + 1) === 'from' && isStr(c, e + 2) ? c.tok[e + 2].v : null;
      for (const p of pattern(c, j)) {
        if (p.rest) continue;
        if (spec !== null) {
          const u = imp(spec);
          u.names.add(p.orig);
          u.map.set(p.local, p.orig);
          addExport(p.local, { sig: '', ref: null }, 'named');
        } else addExport(p.local, { sig: sigOf(p.orig), ref: { id: p.orig, member: null } }, 'named');
      }
      skipImport(j, e + 1);
    } else if (v === 'const' && V(c, j + 1) === 'enum') {
      addExport(V(c, j + 2), { sig: '', ref: null }, 'named');
    } else if (v === 'const' || v === 'let' || v === 'var') {
      if (V(c, j + 1) === '{' || V(c, j + 1) === '[') {
        const e = close(c, j + 1);
        for (let k = j + 2; k < e; k++) {
          if (isId(c, k) && [',', '}', ']', '='].includes(V(c, k + 1))) addExport(V(c, k), { sig: '', ref: null }, 'named');
        }
      } else {
        for (const d of declarators(c, j + 1)) addExport(d.name, { sig: sigOf(d.name), ref: null }, 'named');
      }
    } else {
      let k = j;
      if (V(c, k) === 'async') k++;
      const kind = V(c, k);
      if (!['function', 'class', 'type', 'interface', 'enum', 'namespace'].includes(kind)) return;
      k += V(c, k + 1) === '*' ? 2 : 1;
      if (!isId(c, k)) return;
      const sig = kind === 'function' || kind === 'class' ? sigOf(V(c, k)) : '';
      addExport(V(c, k), { sig, ref: null }, 'named');
    }
  }

  // re-exports of imported names
  for (const e of entries) {
    const ref = e.ref;
    if (!ref) continue;
    if (ref.spec !== undefined) {
      const u = imp(ref.spec);
      if (ref.member) { u.names.add(ref.member); u.map.set(e.name, ref.member); } else u.whole = true;
      u.pending = (u.pending || []).filter((at) => at !== ref.at);
      continue;
    }
    const b = binds.get(ref.id);
    if (!b) continue;
    if (b.orig !== null) imp(b.spec).map.set(e.name, b.orig);
    else if (ref.member) {
      const u = imp(b.spec);
      u.names.add(ref.member);
      u.map.set(e.name, ref.member);
    } else {
      imp(b.spec).whole = true;
      if (ref.at !== undefined) bindAt.add(ref.at);
    }
  }
  for (const s of stars) {
    const u = imp(s.spec);
    u.star = u.star === 'cjs' || !s.esm ? 'cjs' : 'esm';
    if (s.at !== undefined) u.pending = (u.pending || []).filter((at) => at !== s.at);
  }

  // uses of a module bound as a whole
  for (let i = 0; i < n; i++) {
    if (!isId(c, i) || dotted(c, i) || bindAt.has(i)) continue;
    const b = binds.get(V(c, i));
    if (!b || b.orig !== null) continue;
    const u = imp(b.spec);
    const prev = V(c, i - 1);
    const next = V(c, i + 1);
    const m = memberAt(c, i + 1);
    if (m) u.names.add(m.name);
    else if (next === '(' || (next === '?.' && V(c, i + 2) === '(')) {
      if (prev !== 'function') u.names.add('default');
    } else if (next === ':' && (prev === '{' || prev === ',')) continue; // object key
    else if (next === '=' || ['const', 'let', 'var', 'function'].includes(prev)) continue;
    else if (prev === '=' && V(c, i - 2) === '}' && c.match[i - 2] >= 0) {
      for (const p of pattern(c, c.match[i - 2])) if (p.rest) u.whole = true; else u.names.add(p.orig);
    } else u.whole = true;
  }

  const view = new Map();
  for (const e of entries) view.set(e.name, e.sig);
  for (const s of stars) view.set('*:' + s.spec, '');
  return { view, imports };
}

// The '{' when the whole value at i is an object literal, else null.
function literalAt(c, i) {
  if (V(c, i) !== '{') return null;
  const after = close(c, i) + 1;
  return ends(c, after) || V(c, after) === 'as' || V(c, after) === 'satisfies' ? i : null;
}

const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=']);

// Is the variable assigned again anywhere in the file (its declaration does not count)?
function reassigned(c, name) {
  for (let i = 0; i < c.tok.length; i++) {
    if (V(c, i) === name && !dotted(c, i) && ASSIGN.has(V(c, i + 1)) && !['const', 'let', 'var'].includes(V(c, i - 1))) return true;
  }
  return false;
}

// Declarators of a const/let/var starting at i (simple names only) -> [{name, value: token index|null}]
function declarators(c, i) {
  const res = [];
  const n = c.tok.length;
  while (isId(c, i)) {
    const d = { name: c.tok[i].v, value: null };
    res.push(d);
    let j = i + 1;
    let next = -1;
    for (; j < n; j++) {
      const v = V(c, j);
      if (v === '=' && d.value === null) { d.value = j + 1; j++; if (OPEN.has(V(c, j))) j = close(c, j); continue; }
      if (OPEN.has(v)) { j = close(c, j); continue; }
      if (v === ',') { next = j + 1; break; }
      if (v === ';' || CLOSE.has(v)) break;
      const t = c.tok[j];
      const p = c.tok[j - 1];
      if (t.nl && t.t !== 'p' && (p.t !== 'p' || CLOSE.has(p.v))) break; // automatic semicolon
    }
    if (next < 0) break;
    i = next;
  }
  return res;
}

// ---------- public pure functions ----------

function exportView(text) {
  return analyze(text).view;
}

function changedNames(beforeText, afterText) {
  const before = exportView(beforeText);
  const after = afterText === null || afterText === undefined ? new Map() : exportView(afterText);
  const res = [];
  for (const name of [...before.keys()].sort()) {
    if (!after.has(name)) res.push({ name, state: 'removed' });
    else if (after.get(name) !== before.get(name)) res.push({ name, state: 'changed' });
  }
  return res;
}

function usesOf(imports) {
  const res = [];
  for (const [spec, u] of imports) {
    const whole = u.whole || !!(u.pending && u.pending.length);
    const item = { spec, names: whole ? '*' : u.names, reexport: u.star ? 'all' : u.map.size ? u.map : null };
    if (u.star === 'esm') Object.defineProperty(item, 'esmStar', { value: true }); // export * skips default
    res.push(item);
  }
  return res;
}

function importUses(text) {
  return usesOf(analyze(text).imports);
}

// ---------- the check ----------

const CODE = new Set(['js', 'ts']);
const SAFE_NAME = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const SAFE_PATH = /^[\p{L}\p{N}_.@+\-()[\]]+(?:\/[\p{L}\p{N}_.@+\-()[\]]+)*$/u;
const MAX_LIST = 10; // more consumer files than this: a short list and a search instead of opening each
const TIMEOUT_MS = 20000;
const SLICE_MS = 20; // the parsing loops give the event loop a turn this often
// a text that may have a computed require: such a file is parsed even without a relative import in the map
const COMPUTED = /\b(?:require|import)\s*\(\s*path\s*\.|__dirname\s*\+/;
const TIMEOUT = new Error('consumers check: out of time');
const NOT_DONE = 'The check of who uses the changed exports did not finish in time; it is NOT known whether other files need the change.';

const norm = (p) => path.posix.normalize(String(p || '').replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
const relative = (s) => s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../');

const TS_FOR = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'] };

// JSON with comments and trailing commas; throws when it is broken.
const jsonc = (text) => JSON.parse(String(text).replace(/^\uFEFF/, '')
  .replace(/("(?:\\.|[^"\\\n])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || ' ')
  .replace(/("(?:\\.|[^"\\\n])*")|,(?=\s*[}\]])/g, (m, str) => str || ''));

// spec -> root relative candidates by baseUrl/paths of the project config; [] without a usable config.
async function aliasesOf(root, read) {
  try {
    const name = ['tsconfig.json', 'jsconfig.json'].find((f) => fs.existsSync(path.join(root, f)));
    if (!name) return () => [];
    const opts = jsonc(await read(name)).compilerOptions;
    const base = typeof opts.baseUrl === 'string' ? norm(opts.baseUrl) : null;
    const rules = Object.entries(opts.paths || {})
      .filter(([key, to]) => key.split('*').length === 2 && Array.isArray(to))
      .map(([key, to]) => ({ pre: key.split('*')[0], post: key.split('*')[1], to: to.filter((x) => typeof x === 'string') }))
      .sort((a, b) => b.pre.length - a.pre.length); // the longest prefix wins, as in tsc
    return (spec) => {
      if (relative(spec) || spec.startsWith('/')) return [];
      const r = rules.find((x) => spec.length >= x.pre.length + x.post.length && spec.startsWith(x.pre) && spec.endsWith(x.post));
      if (r) {
        const star = spec.slice(r.pre.length, spec.length - r.post.length);
        return r.to.map((t) => path.posix.join(base || '.', t.replace('*', () => star)));
      }
      return base === null ? [] : [path.posix.join(base, spec)];
    };
  } catch {
    return () => [];
  }
}

// Resolves every (file, spec) pair in one resolveImports call: a probe file sits next to the importer
// (in the root for an alias). Each pair has candidates in order of priority; the first that resolves wins.
function resolveAll(paths, pairs, alias) {
  const list = [...paths].map((p) => ({ p, lang: langOf(p), imports: [] }));
  const probes = pairs.map(([file, spec]) => {
    const s = spec === '.' ? './index' : spec === '..' ? '../index' : spec;
    const tries = relative(spec)
      ? [{ dir: path.posix.dirname(file), s }]
      : alias(spec).map((to) => ({ dir: '.', s: './' + to }));
    const keys = [];
    for (const t of tries) {
      const ext = path.posix.extname(t.s);
      // TS projects import './x.js' for x.ts; a real x.js comes first
      for (const s2 of [t.s, ...(TS_FOR[ext] || []).map((e) => t.s.slice(0, -ext.length) + e)]) {
        const key = (t.dir === '.' ? '' : t.dir + '/') + '\0' + list.length;
        list.push({ p: key, lang: langOf(file), imports: [s2] });
        keys.push(key);
      }
    }
    return keys;
  });
  const res = resolveImports(list);
  return probes.map((keys) => {
    for (const key of keys) {
      const got = res.get(key);
      if (got && got.length) return got[0];
    }
    return null;
  });
}

const line = (it) => `- ${it.path} uses ${it.names.map((x) => '`' + x + '`').join(', ')} of ${it.from} (${it.state})`;

// The text for the agent. ranked: [{it, test, direct}] -> code before tests, direct users before re-exported ones.
function listText(ranked) {
  const order = [...ranked].sort((a, b) => a.test - b.test || b.direct - a.direct); // stable: by path inside a group
  const files = [...new Set(order.map((x) => x.it.path))];
  const head = 'These files use what you changed or removed and you have not opened them';
  const linesOf = (shown) => order.filter((x) => shown.has(x.it.path)).map((x) => line(x.it));
  if (files.length <= MAX_LIST) {
    return [head + ':', ...linesOf(new Set(files)), 'Open each one and update it if it needs it.'].join('\n');
  }
  const rest = new Set(files.slice(MAX_LIST));
  const tests = new Set(order.filter((x) => x.test && rest.has(x.it.path)).map((x) => x.it.path)).size;
  const names = [...new Set(order.flatMap((x) => x.it.names))].map((x) => '`' + x + '`').join(', ');
  return [`${head} (${files.length} files):`, ...linesOf(new Set(files.slice(0, MAX_LIST))),
    `and ${rest.size} more (${tests} of them tests)`,
    `Too many to open one by one: find the usages of ${names} with ws_search and update those the change breaks.`].join('\n');
}

// The files found before the time ran out, same order as listText, at most MAX_LIST files.
function foundText(ranked) {
  const order = [...ranked].sort((a, b) => a.test - b.test || b.direct - a.direct);
  const files = [...new Set(order.map((x) => x.it.path))].slice(0, MAX_LIST);
  const shown = new Set(files);
  return ['Found before the time ran out (the list is NOT complete):',
    ...order.filter((x) => shown.has(x.it.path)).map((x) => line(x.it))].join('\n');
}

// The text of an unfinished check: names the changes that are known, never says that nothing uses them.
function notDoneText(changes) {
  const byFile = new Map();
  for (const ch of changes) {
    if (!SAFE_NAME.test(ch.name) || !SAFE_PATH.test(ch.from)) continue;
    if (!byFile.has(ch.from)) byFile.set(ch.from, []);
    byFile.get(ch.from).push(ch.name);
  }
  if (!byFile.size) return NOT_DONE;
  const list = [...byFile].map(([from, names]) => `${names.join(', ')} of ${from}`).join('; ');
  return `${NOT_DONE} Search for the changed names yourself: ${list}.`;
}

function createConsumerCheck({ root, read, timeoutMs = TIMEOUT_MS }) {
  const saved = new Map(); // rel -> {text before the first edit ('' = no file), view: parsed on first need}
  const cache = new Map(); // rel -> {key: mtime:size, parsed: {uses, view} | null}
  const dirty = new Set(); // edited since the cached parse
  let lastMap = null;
  let building = null; // the buildMap still running, kept for the next report

  function before(rel) {
    try {
      const p = norm(rel);
      if (!CODE.has(langOf(p))) return;
      dirty.add(p);
      if (saved.has(p)) return;
      saved.set(p, { text: String(read(p) || ''), view: null });
    } catch { /* never breaks the edit */ }
  }

  // The parsed file, or null when there is no such file. !need: parsed only if it may have a computed require.
  async function load(rel, need) {
    let st;
    try { st = fs.statSync(path.join(root, rel)); } catch { cache.delete(rel); return null; }
    const key = st.mtimeMs + ':' + st.size;
    const hit = cache.get(rel);
    if (hit && hit.key === key && !dirty.has(rel) && (hit.parsed || !need)) return hit.parsed;
    const text = String((await read(rel)) || '');
    let parsed = null;
    if (need || COMPUTED.test(text)) {
      const { view, imports } = analyze(text);
      parsed = { view, uses: usesOf(imports) };
    }
    cache.set(rel, { key, parsed });
    dirty.delete(rel);
    return parsed;
  }

  const viewBefore = (rel) => {
    const s = saved.get(rel);
    if (!s.view) s.view = exportView(s.text);
    return s.view;
  };

  // buildMap, waited for no longer than the deadline; it goes on and the next call takes it.
  async function mapWithin(deadline) {
    if (!building) {
      const p = projectmap.buildMap(root, { prev: lastMap }).then((m) => (lastMap = m));
      const done = () => { if (building === p) building = null; };
      p.then(done, done);
      building = p;
    }
    let timer;
    const late = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(TIMEOUT), Math.min(Math.max(0, deadline - Date.now()), 2 ** 31 - 1));
    });
    try {
      return await Promise.race([building, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  // -> {ranked, incomplete}; changes is filled as they are found, for the text of an unfinished check.
  async function collect(opened, changes, deadline) {
    const open = new Set([...(opened || [])].map(norm));
    for (const [rel, s] of saved) {
      if (!s.text) continue;
      const now = await load(rel, true);
      const was = viewBefore(rel);
      for (const name of [...was.keys()].sort()) {
        if (!now || !now.view.has(name)) changes.push({ from: rel, name, state: 'removed' });
        else if (now.view.get(name) !== was.get(name)) changes.push({ from: rel, name, state: 'changed' });
      }
    }
    if (!changes.length) return { ranked: [], incomplete: false };

    let turn = Date.now();
    const tick = async () => {
      if (Date.now() >= deadline) throw TIMEOUT;
      if (Date.now() - turn < SLICE_MS) return;
      await new Promise((r) => setImmediate(r));
      turn = Date.now();
    };
    const map = await mapWithin(deadline);
    await tick();
    const paths = new Set(Object.keys(map.files));
    for (const rel of saved.keys()) paths.add(rel); // a deleted file still counts as existing
    const alias = await aliasesOf(root, read);
    const code = Object.keys(map.files).filter((rel) => CODE.has(map.files[rel].lang));
    // non relative imports of the project that an alias leads to a file
    const bare = [];
    for (const rel of code) for (const s of map.files[rel].imp) if (!relative(s)) bare.push([rel, s]);
    const aliased = new Set(resolveAll(paths, bare, alias).flatMap((target, k) => (target ? [bare[k][1]] : [])));
    const files = new Map(); // importer -> {uses, view}
    let incomplete = false;
    try {
      for (const rel of code) {
        await tick();
        const rec = map.files[rel];
        const need = rec.imp.some((s) => relative(s) || aliased.has(s));
        if (!need && rec.kind !== 'text') continue;
        const parsed = await load(rel, need);
        if (parsed) files.set(rel, parsed);
      }
    } catch (e) {
      if (e !== TIMEOUT) throw e;
      incomplete = true; // what the parsed files use is still true
    }
    const pairs = [];
    const owners = [];
    for (const [rel, f] of files) for (const u of f.uses) { pairs.push([rel, u.spec]); owners.push(u); }
    const importers = new Map(); // target -> [{file, use}]
    resolveAll(paths, pairs, alias).forEach((target, k) => {
      if (!target) return;
      if (!importers.has(target)) importers.set(target, []);
      importers.get(target).push({ file: pairs[k][0], use: owners[k] });
    });

    // a removed star re-export stands for the names of its target
    const expanded = [];
    for (const ch of changes) {
      if (!ch.name.startsWith('*:')) { expanded.push(ch); continue; }
      const target = resolveAll(paths, [[ch.from, ch.name.slice(2)]], alias)[0];
      if (!target) continue;
      const src = saved.get(target)?.text ? viewBefore(target) : (await load(target, true))?.view;
      const still = (await load(ch.from, true))?.view || new Map();
      for (const name of (src || new Map()).keys()) {
        if (name !== 'default' && !name.startsWith('*:') && !still.has(name)) expanded.push({ from: ch.from, name, state: 'removed' });
      }
    }

    const items = new Map(); // path + from + state -> {it, test, direct}
    for (const ch of expanded) {
      const seen = new Set();
      const queue = [[ch.from, ch.name]];
      while (queue.length) {
        const [file, name] = queue.shift();
        if (seen.has(file + '\0' + name)) continue;
        seen.add(file + '\0' + name);
        for (const { file: f, use } of importers.get(file) || []) {
          if (f !== ch.from && !open.has(f) && (use.names === '*' || use.names.has(name))) {
            const key = [f, ch.from, ch.state].join('\0');
            if (!items.has(key)) {
              items.set(key, { it: { path: f, from: ch.from, names: [], state: ch.state }, test: !!map.files[f].test, direct: false });
            }
            const x = items.get(key);
            if (file === ch.from) x.direct = true;
            if (!x.it.names.includes(ch.name)) x.it.names.push(ch.name);
          }
          if (use.reexport === 'all') {
            if (!files.get(f).view.has(name) && !(use.esmStar && name === 'default')) queue.push([f, name]);
          } else if (use.reexport) {
            for (const [ext, orig] of use.reexport) if (orig === name) queue.push([f, ext]);
          }
        }
      }
    }
    const by = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const ranked = [...items.values()]
      .filter(({ it }) => SAFE_PATH.test(it.path) && SAFE_PATH.test(it.from) && it.names.every((x) => SAFE_NAME.test(x)))
      .sort((a, b) => by(a.it.path, b.it.path) || by(a.it.from, b.it.from));
    return { ranked, incomplete };
  }

  async function report(opened) {
    const changes = []; // {from, name, state}
    try {
      const { ranked, incomplete } = await collect(opened, changes, Date.now() + timeoutMs);
      const items = ranked.map((x) => x.it);
      if (incomplete) {
        const text = notDoneText(changes);
        return { items, incomplete: true, text: items.length ? text + '\n' + foundText(ranked) : text };
      }
      return { items, text: items.length ? listText(ranked) : '' };
    } catch {
      return { items: [], incomplete: true, text: notDoneText(changes) };
    }
  }

  return { before, report };
}

module.exports = { exportView, changedNames, importUses, createConsumerCheck };
