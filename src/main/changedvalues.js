// a number changed in existing code that the task does not name (0x02 -> 0x03 in a register) is sent back
// once, and the report says it. The hub reads the original and the current file, compares the numbers line by line.
// No model calls, no settings. Information only: it never changes verified or problems.
const fs = require('fs');
const path = require('path');
const { isTestPath, isTmpTest } = require('./agentboost');

const CODE = /\.([cm]?[jt]sx?|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|dart|swift|lua|vue|svelte)$/i; // same as redgreen.js
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE = 1000;
const TABLE_MIN = 31; // more changed values than this in one file: a data table
const SHOWN_ASK = 10;
const SHOWN_REPORT = 6;
const NUM = /0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?/y;
const NUM_IN_TEXT = /(?<![A-Za-z_\d.])([-+]?)(0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)/g;
const UNARY_BEFORE = '(,=:[{;?+-*/%<>!&|^~';
const isDigit = (c) => c !== undefined && c >= '0' && c <= '9';
const isWordChar = (c) => c !== undefined && /[A-Za-z0-9_$]/.test(c);

const TEXT = {
  Russian: {
    head: 'Изменены числа в коде',
    more: (k) => `и ещё ${k}`,
    table: (p, n) => `${p}: изменено значений: ${n}`,
  },
  Ukrainian: {
    head: 'Змінено числа в коді',
    more: (k) => `і ще ${k}`,
    table: (p, n) => `${p}: змінено значень: ${n}`,
  },
  English: {
    head: 'Numbers changed in the code',
    more: (k) => `and ${k} more`,
    table: (p, n) => `${p}: ${n} values changed`,
  },
};

/** The number as a comparable key: integers in any base are decimal strings, 0x02 == 2, 1.0 == 1, -0 == 0. */
function keyOf(raw) {
  let s = String(raw).replace(/_/g, '');
  let neg = false;
  if (s[0] === '-' || s[0] === '+') { neg = s[0] === '-'; s = s.slice(1); }
  try {
    if (/^0[xXbBoO]/.test(s) || /^\d+$/.test(s)) {
      const v = BigInt(s);
      return (neg && v !== 0n ? '-' : '') + v.toString();
    }
    const n = Number(s);
    if (Number.isNaN(n)) return `raw:${raw}`;
    const v = neg ? -n : n;
    if (Number.isInteger(v)) return BigInt(v).toString();
    return String(v);
  } catch {
    return `raw:${raw}`;
  }
}

/** Keys of all numbers in a text (signed and unsigned forms). A list marker at a line start ("1." or "2)") is not a number. */
function numberKeysOf(text) {
  const keys = new Set();
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/^\s*\d+[.)]\s/, ' ');
    NUM_IN_TEXT.lastIndex = 0;
    let m;
    while ((m = NUM_IN_TEXT.exec(line)) !== null) {
      const body = m[2];
      keys.add(keyOf(body));
      keys.add(keyOf(`-${body}`));
    }
  }
  return keys;
}

/** The language rules of one file, by its extension. */
function langOf(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase().slice(1);
  const js = /^(m|c)?[jt]sx?$/.test(ext);
  return {
    hash: ['py', 'rb', 'php', 'ps1'].includes(ext),
    shHash: ext === 'sh',
    py: ext === 'py',
    ps: ext === 'ps1',
    bat: ext === 'bat',
    lua: ext === 'lua',
    html: ext === 'vue' || ext === 'svelte',
    rs: ext === 'rs',
    cLike: !['py', 'rb', 'sh', 'ps1', 'bat', 'lua'].includes(ext),
    regex: js && ext !== 'vue' && ext !== 'svelte',
    backtick: js || ext === 'go',
  };
}

/**
 * One line. st carries the open block (comment or multi-line string) into the next line.
 * Returns {skel, values}: skel is the line with each number as \x01 and the comments removed.
 */
function scanLine(src, cfg, st) {
  const out = [];
  const values = [];
  const L = src.length;
  let i = 0;
  if (cfg.bat && !st.block && /^\s*(rem(\s|$)|::)/i.test(src)) return { skel: '', values };
  while (i < L) {
    if (st.block) {
      const b = st.block;
      let j = i;
      let found = -1;
      while (j < L) {
        if (b.str && src[j] === '\\') { j += 2; continue; }
        if (src.startsWith(b.end, j)) { found = j + b.end.length; break; }
        j += 1;
      }
      if (b.str) out.push(src.slice(i, found < 0 ? L : found));
      if (found < 0) { i = L; break; }
      i = found;
      st.block = null;
      continue;
    }
    const c = src[i];
    if (!/[<\/\-#"'`\d.]/.test(c)) { out.push(c); i += 1; continue; } // cannot start a comment, string or number
    const two = src.substr(i, 2);
    // comments
    if (cfg.ps && two === '<#') { st.block = { end: '#>', str: false }; i += 2; continue; }
    if (cfg.lua && src.startsWith('--[[', i)) { st.block = { end: ']]', str: false }; i += 4; continue; }
    if (cfg.lua && two === '--') break;
    if (cfg.cLike && two === '/*') { st.block = { end: '*/', str: false }; i += 2; continue; }
    if (cfg.cLike && two === '//') break;
    if (cfg.html && src.startsWith('<!--', i)) { st.block = { end: '-->', str: false }; i += 4; continue; }
    if (cfg.hash && c === '#') break;
    if (cfg.shHash && c === '#' && (i === 0 || /\s/.test(src[i - 1]))) break;
    // strings
    if (cfg.py && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      const end = src.substr(i, 3);
      st.block = { end, str: true, esc: true };
      out.push(end);
      i += 3;
      continue;
    }
    if (cfg.backtick && c === '`') { st.block = { end: '`', str: true, esc: true }; out.push('`'); i += 1; continue; }
    if (c === '"' || (c === "'" && !(cfg.rs && !/^'(?:\\[^']*|[^\\'])'/.test(src.slice(i))))) {
      let j = i + 1;
      while (j < L) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { j += 1; break; }
        j += 1;
      }
      const end = Math.min(j, L);
      out.push(src.slice(i, end));
      i = end;
      continue;
    }
    // JS/TS regex literal: the quote inside it is not a string
    if (cfg.regex && c === '/' && regexAllowed(src, i)) {
      let j = i + 1;
      let inClass = false;
      while (j < L) {
        const ch = src[j];
        if (ch === '\\') { j += 2; continue; }
        if (inClass) { if (ch === ']') inClass = false; } else if (ch === '[') inClass = true; else if (ch === '/') break;
        j += 1;
      }
      if (j < L && src[j] === '/') {
        out.push(src.slice(i, j + 1));
        i = j + 1;
        continue;
      }
    }
    // numbers
    if (c === '.' && src[i - 1] === '.') { out.push(c); i += 1; continue; } // 0..10 and ..10: the second '.' is a plain char
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1]))) {
      const afterIdent = i >= 2 && src[i - 1] === '.' && isWordChar(src[i - 2]);
      if (isWordChar(src[i - 1]) || afterIdent) { out.push(c); i += 1; continue; }
      NUM.lastIndex = i;
      const m = NUM.exec(src);
      if (!m) { out.push(c); i += 1; continue; }
      let end = i + m[0].length;
      if (src[end] === '.' && isDigit(src[end + 1])) {
        // 1.2.3 is not a value: the whole token stays in the skeleton
        while (end < L && /[\d._]/.test(src[end])) end += 1;
        out.push(src.slice(i, end));
        i = end;
        continue;
      }
      let raw = m[0];
      const prev = out.length ? out[out.length - 1] : '';
      if (i > 0 && (src[i - 1] === '-' || src[i - 1] === '+') && prev === src[i - 1] && unaryAt(src, i - 1)) {
        out.pop();
        raw = src[i - 1] + raw;
      }
      values.push({ raw, key: keyOf(raw) });
      out.push('\x01');
      i = end;
      continue;
    }
    out.push(c);
    i += 1;
  }
  // spaces around signs do not matter: models reformat a line and change a number in it at once
  const skel = out.join('').replace(/[ \t]+/g, ' ').replace(/ (?![\w$\x01])|(?<![\w$\x01]) /g, '').trim();
  if (/version/i.test(skel) || /\bdate(?:time)?\s*\(\s*\d{4}/i.test(skel)) values.length = 0;
  return { skel, values };
}

/** A '/' starts a regex when the code before it cannot end a value. */
function regexAllowed(src, i) {
  let k = i - 1;
  while (k >= 0 && (src[k] === ' ' || src[k] === '\t')) k -= 1;
  if (k < 0) return true;
  const ch = src[k];
  if (UNARY_BEFORE.includes(ch)) return true;
  if (/[A-Za-z_$]/.test(ch)) {
    let m = k;
    while (m >= 0 && /[\w$]/.test(src[m])) m -= 1;
    return src.slice(m + 1, k + 1) === 'return';
  }
  return false;
}

/** A '-' or '+' before a number is a sign when the code before it cannot end a value. */
function unaryAt(src, signIdx) {
  let k = signIdx - 1;
  while (k >= 0 && (src[k] === ' ' || src[k] === '\t')) k -= 1;
  if (k < 0) return true;
  const ch = src[k];
  if (UNARY_BEFORE.includes(ch)) return true;
  if (/[A-Za-z_$]/.test(ch)) {
    let m = k;
    while (m >= 0 && /[\w$]/.test(src[m])) m -= 1;
    return src.slice(m + 1, k + 1) === 'return';
  }
  return false;
}

/** Scans the whole text. Each line: {line, indent, skel, values, code, header, prev, next}. */
function scanText(text, filePath) {
  const cfg = langOf(filePath);
  const st = { block: null };
  const rows = [];
  const srcLines = String(text).split(/\r?\n/);
  for (let n = 0; n < srcLines.length; n += 1) {
    const src = srcLines[n];
    const { skel, values } = scanLine(src, cfg, st);
    rows.push({ line: n + 1, indent: src.match(/^[ \t]*/)[0].length, skel, values, code: src.trim().slice(0, 80) });
  }
  // the header: the skeletons of the enclosing lines; blank and comment-only lines do not touch the stack
  const stack = [];
  const code = [];
  for (const r of rows) {
    if (r.skel === '') continue;
    while (stack.length && stack[stack.length - 1].indent >= r.indent) stack.pop();
    r.header = stack.map((e) => e.skel).join('\u0002');
    stack.push({ indent: r.indent, skel: r.skel });
    code.push(r);
  }
  code.forEach((r, idx) => {
    r.prev = idx > 0 ? code[idx - 1].skel : null;
    r.next = idx + 1 < code.length ? code[idx + 1].skel : null;
  });
  return rows.filter((r) => r.skel !== '');
}

const COMMON_WORDS = new Set('return if else elif while for in range print break continue case yield and or not int let const var new await'.split(' '));
/** A skeleton with at least one identifier of 2+ chars that is not a common word: 'REG = \x01' yes, 'return \x01' no. */
function specific(skel) {
  return (skel.match(/[A-Za-z_$][\w$]+/g) || []).some((w) => !COMMON_WORDS.has(w));
}

/**
 * The changed values of one file: [{line, oldRaw, newRaw, oldKey, newKey, code}]. line is 1-based in the new text.
 * Lines are paired by their skeleton, then by header and keys, then by keys alone (moved), then by the neighbours.
 */
function diffValues(oldText, newText, filePath) {
  const oldRows = scanText(oldText, filePath);
  const newRows = scanText(newText, filePath);
  const oldV = oldRows.filter((r) => r.values.length);
  const newV = newRows.filter((r) => r.values.length);
  const keysOf = (r) => r.values.map((v) => v.key).join('\u0001');
  const pairs = [];
  const groups = new Map();
  for (const r of oldV) {
    if (!groups.has(r.skel)) groups.set(r.skel, { o: [], n: [] });
    groups.get(r.skel).o.push(r);
  }
  for (const r of newV) {
    if (!groups.has(r.skel)) groups.set(r.skel, { o: [], n: [] });
    groups.get(r.skel).n.push(r);
  }
  for (const g of groups.values()) {
    if (!g.o.length || !g.n.length) continue;
    const used = new Set();
    // 1. same header and same keys: unchanged
    const byHK = new Map();
    for (const o of g.o) {
      const k = `${o.header}\u0003${keysOf(o)}`;
      if (!byHK.has(k)) byHK.set(k, []);
      byHK.get(k).push(o);
    }
    const left = [];
    for (const n of g.n) {
      const q = byHK.get(`${n.header}\u0003${keysOf(n)}`);
      if (q && q.length) { used.add(q.shift()); used.add(n); } else left.push(n);
    }
    // 2. same header, other keys, in order of appearance: changed
    const byH = new Map();
    for (const o of g.o) {
      if (used.has(o)) continue;
      if (!byH.has(o.header)) byH.set(o.header, []);
      byH.get(o.header).push(o);
    }
    const left2 = [];
    for (const n of left) {
      const q = byH.get(n.header);
      const o = q && q.length && keysOf(q[0]) !== keysOf(n) ? q.shift() : null;
      if (o) { used.add(o); used.add(n); pairs.push([o, n]); } else left2.push(n);
    }
    // 3. same keys, any header: moved, unchanged
    const byK = new Map();
    for (const o of g.o) {
      if (used.has(o)) continue;
      const k = keysOf(o);
      if (!byK.has(k)) byK.set(k, []);
      byK.get(k).push(o);
    }
    const left3 = [];
    for (const n of left2) {
      const q = byK.get(keysOf(n));
      if (q && q.length) { used.add(q.shift()); used.add(n); } else left3.push(n);
    }
    // 4. other keys: changed when the previous or the next code line is the same for both (nearest first)
    const rest = g.o.filter((o) => !used.has(o));
    const byPrev = new Map();
    const byNext = new Map();
    for (const o of rest) {
      if (o.prev !== null) { if (!byPrev.has(o.prev)) byPrev.set(o.prev, []); byPrev.get(o.prev).push(o); }
      if (o.next !== null) { if (!byNext.has(o.next)) byNext.set(o.next, []); byNext.get(o.next).push(o); }
    }
    for (const n of left3.filter((x) => !used.has(x))) {
      const cand = [...(n.prev !== null ? byPrev.get(n.prev) || [] : []), ...(n.next !== null ? byNext.get(n.next) || [] : [])];
      let best = null;
      for (const o of cand) {
        if (used.has(o)) continue;
        if (!best || Math.abs(o.line - n.line) < Math.abs(best.line - n.line)) best = o;
      }
      if (best) { used.add(best); used.add(n); pairs.push([best, n]); }
    }
    // 5. one old and one new line still unused, and the skeleton is specific: changed (a line wrapped in a guard)
    const lastO = g.o.filter((o) => !used.has(o));
    const lastN = g.n.filter((n) => !used.has(n));
    if (lastO.length === 1 && lastN.length === 1 && specific(g.n[0].skel)) {
      used.add(lastO[0]); used.add(lastN[0]); pairs.push([lastO[0], lastN[0]]);
    }
  }
  const out = [];
  for (const [o, n] of pairs) {
    const count = Math.min(o.values.length, n.values.length);
    for (let i = 0; i < count; i += 1) {
      const a = o.values[i];
      const b = n.values[i];
      if (a.key === b.key) continue;
      out.push({ line: n.line, oldRaw: a.raw, newRaw: b.raw, oldKey: a.key, newKey: b.key, code: n.code });
    }
  }
  out.sort((x, y) => x.line - y.line);
  return out;
}

const norm = (p) => String(p == null ? '' : p).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
const SKIP_NAME = /\.tmp\.|\.min\.|\.generated\.|\.g\.dart$|_pb2\.py$/;
const SKIP_DIR = /(^|\/)(dist|build|node_modules|vendor|generated)\//;
const GENERATED = /@generated|do not edit|auto-?generated/i;

function codePath(p) {
  if (!p || path.isAbsolute(p) || p.split('/').some((s) => s === '..' || s === '')) return false;
  if (!CODE.test(p)) return false;
  if (isTestPath(p) || isTmpTest(p) || SKIP_NAME.test(p) || SKIP_DIR.test(p)) return false;
  return true;
}

/** Text of a file that can be compared: no binary, no minified line, not generated. null = skip. */
function readable(buf) {
  if (!buf || buf.length > MAX_FILE_BYTES || buf.includes(0)) return null;
  const text = buf.toString('utf8');
  if (text.split('\n').some((l) => l.length > MAX_LINE)) return null;
  if (text.split('\n').slice(0, 5).some((l) => GENERATED.test(l))) return null;
  return text;
}

/** The list of files with changed values for these edits: [{path, entries, table}]. Never throws. */
function filesWithChanges(edits, workspace, taskText) {
  const root = typeof workspace.root === 'function' ? workspace.root() : null;
  if (!root) return [];
  const task = String(taskText() || '');
  const taskNums = numberKeysOf(task);
  const taskBits = numberKeysOf((task.match(/0[xXbB][0-9a-fA-F_]+/g) || []).join(' '));
  // the task asks for the new value; "Tab 2" in it does not name a register value 0x02
  const asked = (c) => (/^[-+]?0[xXbB]/.test(c.newRaw) && /^-?\d$/.test(c.newKey) ? taskBits : taskNums).has(c.newKey);
  const first = new Map();
  for (const e of edits || []) {
    const p = norm(e && e.path);
    if (!p || first.has(p)) continue;
    first.set(p, e.id);
  }
  const out = [];
  for (const [p, id] of first) {
    if (!codePath(p)) continue;
    const orig = typeof workspace.originalOf === 'function' ? workspace.originalOf(id) : null;
    if (!orig || !orig.bytes) continue; // no checkpoint, or a new file
    const abs = path.join(root, p);
    let cur;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      cur = fs.readFileSync(abs);
    } catch {
      continue;
    }
    const oldText = readable(orig.bytes);
    const newText = readable(cur);
    if (oldText === null || newText === null) continue;
    const entries = diffValues(oldText, newText, p).filter((c) => !asked(c));
    if (!entries.length) continue;
    out.push({ path: p, entries, table: entries.length > TABLE_MIN - 1 });
  }
  return out;
}

/**
 * The checks for one run. askBack(edits, reply): the text that sends the agent back once, or ''.
 * report(edits, language): one line for the report, or ''.
 */
function createChangedValues({ workspace, taskText }) {
  let asked = false;

  function askBack(edits, reply) {
    try {
      if (asked) return '';
      const files = filesWithChanges(edits, workspace, taskText);
      const paragraphs = String(reply || '').split(/\n\s*\n/).map((t) => ({ text: t, keys: numberKeysOf(t) }));
      const list = [];
      for (const f of files) {
        if (f.table) continue;
        const base = path.basename(f.path);
        for (const c of f.entries) {
          const idents = (c.code.match(/[A-Za-z_$][\w$]{2,}/g) || []);
          const named = paragraphs.some((p) => p.keys.has(c.oldKey) && p.keys.has(c.newKey)
            && (p.text.includes(base) || idents.some((id) => p.text.includes(id))));
          if (!named) list.push({ path: f.path, c });
        }
      }
      if (!list.length) return '';
      asked = true;
      const lines = list.slice(0, SHOWN_ASK).map(({ path: p, c }) => `${p}:${c.line}  ${c.oldRaw} -> ${c.newRaw}  ${c.code}`);
      if (list.length > SHOWN_ASK) lines.push(`and ${list.length - SHOWN_ASK} more`);
      return [
        'You changed values in existing code that the task does not name:',
        ...lines,
        'Put back each one the task does not need; for the rest say in the report the old value, the new value and why.',
      ].join('\n');
    } catch {
      return '';
    }
  }

  function report(edits, language) {
    try {
      const files = filesWithChanges(edits, workspace, taskText);
      if (!files.length) return '';
      const t = TEXT[language] || TEXT.English;
      const items = []; // {text, values}
      for (const f of files) {
        if (f.table) items.push({ text: t.table(f.path, f.entries.length), values: f.entries.length });
        else for (const c of f.entries) items.push({ text: `${f.path}: ${c.oldRaw} -> ${c.newRaw}`, values: 1 });
      }
      const shown = items.slice(0, SHOWN_REPORT).map((x) => x.text).join('; ');
      const rest = items.slice(SHOWN_REPORT).reduce((n, x) => n + x.values, 0);
      const more = rest ? `; ${t.more(rest)}` : '';
      return `${t.head}: ${shown}${more}.`;
    } catch {
      return '';
    }
  }

  return { askBack, report };
}

module.exports = { createChangedValues, diffValues };
