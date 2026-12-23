'use strict';
// Project map: walks a project folder, parses code and docs (mapparse), keeps the result as a JSON map,
// renders short texts (overview, folder view, symbol search) inside a token budget.
// Symlinks are never opened or walked. Secret-looking files are never read.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { langOf, parseSource, resolveImports, isTest } = require('./mapparse');
const { SKIP_DIRS, SECRET_FILE } = require('./workspace');
const { estimateTokens } = require('./context');
const { redact } = require('./secrets');
const { NAME } = require('./memory');

const VERSION = 2;
const OPEN_FLAGS = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
const IGN_MAX_BYTES = 64 * 1024;
const IGN_MAX_RULES = 500;
const IGN_MAX_PATTERN = 300;
const BIN_PROBE = 8192;
const DOC_LINE_MAX = 80;

// Extra secret-looking names on top of SECRET_FILE (which is applied as-is to the relative path).
const EXTRA_NAME = /^(?:[a-z0-9]+[-_.])*(?:tokens?|secrets?|passwords?)(?:\.(?:txt|json|yml|yaml|toml|ini|conf))?$/i;
const EXTRA_EXT = /\.(?:kdbx|ppk|ovpn)$/i;
const EXTRA_KEY = /^id_(?:rsa|ed25519|ecdsa)/i;
const RULE_WORDS = /rule|правил|нельзя|never|must|важно|запрет|don't/i;

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const byStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const tok = (s) => estimateTokens([{ content: s }]);
const clean = (s) => redact(String(s)).replace(/[\u0000-\u001f\u007f]/g, ' ');
const yieldNow = () => new Promise((r) => setImmediate(r));

function isSecretName(rel, name) {
  return SECRET_FILE.test(rel) || EXTRA_NAME.test(name) || EXTRA_EXT.test(name) || EXTRA_KEY.test(name);
}

function skipDirName(name) {
  if (SKIP_DIRS.has(name) || name === 'target' || name === 'secrets') return true;
  return name.startsWith('.') && name !== '.github' && name !== '.localhub';
}

// ---------- .gitignore ----------

const escRe = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// Glob to regex source. Never throws: every char is escaped unless it is a glob operator.
function globToRe(p) {
  let out = '^';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        const atStart = i === 0 || p[i - 1] === '/';
        if (atStart && p[i + 2] === '/') { out += '(?:.*/)?'; i += 2; continue; }
        out += '.*';
        i += 1;
        continue;
      }
      out += '[^/]*';
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const j = p.indexOf(']', i + 2);
      if (j > i + 1) {
        let body = p.slice(i + 1, j);
        if (body[0] === '!') body = '^' + body.slice(1);
        out += '[' + body.replace(/\\/g, '\\\\') + ']';
        i = j;
      } else {
        out += '\\[';
      }
    } else if (c === '\\' && i + 1 < p.length) {
      i++;
      out += escRe(p[i]);
    } else {
      out += escRe(c);
    }
  }
  return out + '$';
}

function compileRule(line) {
  let s = String(line).trim();
  if (!s || s[0] === '#' || s.length > IGN_MAX_PATTERN) return null;
  let neg = false;
  if (s[0] === '!') { neg = true; s = s.slice(1); }
  let dirOnly = false;
  if (s.endsWith('/')) { dirOnly = true; s = s.slice(0, -1); }
  const anchored = s.includes('/');
  if (s[0] === '/') s = s.slice(1);
  if (!s) return null;
  s = s.replace(/\*{3,}/g, '**');
  try {
    return { neg, dirOnly, anchored, re: new RegExp(globToRe(s)) };
  } catch {
    return null;
  }
}

function compileIgnore(lines) {
  const out = [];
  for (const line of lines) {
    if (out.length >= IGN_MAX_RULES) break;
    const r = compileRule(line);
    if (r) out.push(r);
  }
  return out;
}

// sets: [{pre, base, rules}] from the top down; the last matching rule of all sets wins.
// pre: path of the project root inside the folder of the set ('' for the project's own folders, else e.g. 'spike').
function isIgnored(sets, rel, isDir) {
  let out = false;
  for (const set of sets) {
    const p = set.pre ? set.pre + '/' + rel : rel;
    if (set.base && !p.startsWith(set.base + '/')) continue;
    const relIn = set.base ? p.slice(set.base.length + 1) : p;
    const name = relIn.slice(relIn.lastIndexOf('/') + 1);
    for (const rule of set.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.re.test(rule.anchored ? relIn : name)) out = !rule.neg;
    }
  }
  return out;
}

// Nearest folder from real (itself included) that has a '.git' entry; only lstat, never read inside. null if none.
function findGitRoot(real) {
  let d = real;
  for (;;) {
    try {
      fs.lstatSync(path.join(d, '.git'));
      return d;
    } catch {
      /* no .git here */
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

// .gitignore files from the git root down to the parent of root (only when the git root is above root).
// Nothing else outside root is read. Rules of a folder are relative to that folder, so pre = root path inside it.
function parentIgnoreSets(real) {
  const gitRoot = findGitRoot(real);
  if (!gitRoot || gitRoot === real) return [];
  const chain = [];
  for (let d = path.dirname(real); ; d = path.dirname(d)) {
    chain.unshift(d);
    if (d === gitRoot) break;
  }
  const sets = [];
  for (const folder of chain) {
    const rules = readIgnoreFile(path.join(folder, '.gitignore'));
    if (!rules.length) continue;
    const pre = path.relative(folder, real).split(path.sep).join('/');
    sets.push({ pre, base: '', rules });
  }
  return sets;
}

function readCapped(abs, limit) {
  const fd = fs.openSync(abs, OPEN_FLAGS);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { special: true };
    if (st.size > limit) return { big: true };
    // One buffer sized from fstat (+1 to see growth); grows only if the file got bigger meanwhile.
    let buf = Buffer.allocUnsafe(st.size + 1);
    let total = 0;
    for (;;) {
      if (total === buf.length) {
        if (buf.length > limit) return { big: true };
        const nb = Buffer.allocUnsafe(Math.min(Math.max(buf.length * 2, 65536), limit + 1));
        buf.copy(nb, 0, 0, total);
        buf = nb;
      }
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > limit) return { big: true };
    return { buf: buf.subarray(0, total) };
  } finally {
    fs.closeSync(fd);
  }
}

function readIgnoreFile(abs) {
  try {
    const fd = fs.openSync(abs, OPEN_FLAGS);
    let text;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return [];
      const buf = Buffer.alloc(Math.min(st.size, IGN_MAX_BYTES));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    return compileIgnore(text.split(/\r?\n/));
  } catch {
    return [];
  }
}

// ---------- records ----------

// Same count as splitting on \r\n|\r|\n: terminators + 1, minus 1 when the text ends with one.
function countLines(text) {
  if (!text) return 0;
  let terms = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || (c === 13 && text.charCodeAt(i + 1) !== 10)) terms++;
  }
  const last = text.charCodeAt(text.length - 1);
  return last === 10 || last === 13 ? terms : terms + 1;
}

function validRec(r) {
  return !!r && typeof r === 'object' && typeof r.s === 'number' && typeof r.m === 'number' && typeof r.c === 'number'
    && typeof r.h === 'string' && typeof r.lang === 'string' && typeof r.kind === 'string' && typeof r.lines === 'number'
    && Array.isArray(r.sym) && Array.isArray(r.imp) && typeof r.desc === 'string';
}

function copyRec(prev, base, test) {
  return {
    ...base,
    h: prev.h,
    kind: prev.kind,
    lines: prev.lines,
    sym: prev.sym.filter(Array.isArray),
    imp: prev.imp.filter((x) => typeof x === 'string'),
    desc: prev.desc,
    deps: [],
    test,
  };
}

// ---------- buildMap ----------

/**
 * buildMap(root, opts) -> map. Breadth-first walk, incremental against opts.prev.
 * opts: {prev, ignore:[gitignore lines], maxFiles=20000, maxDirFiles=1000, maxCodeBytes=1048576, maxDocBytes=4194304, verify=false}
 */
async function buildMap(root, opts = {}) {
  const o = opts || {};
  const maxFiles = num(o.maxFiles, 20000);
  const maxDirFiles = num(o.maxDirFiles, 1000);
  const maxCodeBytes = num(o.maxCodeBytes, 1048576);
  const maxDocBytes = num(o.maxDocBytes, 4194304);
  const verify = !!o.verify;

  let real;
  try {
    real = fs.realpathSync(String(root));
    if (!fs.statSync(real).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new Error('project folder not found or not a folder: ' + root);
  }

  const prevOk = o.prev && typeof o.prev === 'object' && o.prev.v === VERSION && o.prev.root === real
    && o.prev.files && typeof o.prev.files === 'object';
  const prevFiles = prevOk ? o.prev.files : null;

  const files = Object.create(null);
  const dirs = Object.create(null);
  const skipped = { links: 0, secret: 0, special: 0, ignored: 0, overDir: 0, unreadable: 0, dirs: 0 };
  const stats = { total: 0, parsed: 0, reused: 0, removed: 0 };
  const ignoreLines = Array.isArray(o.ignore) ? o.ignore.map(String) : [];
  const rootSets = parentIgnoreSets(real).concat([{ pre: '', base: '', rules: compileIgnore(ignoreLines) }]);
  let truncated = false;
  let accepted = 0;
  let seenFiles = 0;
  let seenDirs = 0;

  // Same as path.join(dir, name) for a normalized folder and a plain entry name, without the normalizing work.
const childAbs = (dir, name) => (dir.endsWith(path.sep) ? dir + name : dir + path.sep + name);

// One file -> record, or null when it is not a regular file.
  const fileRecord = (abs, rel) => {
    const lang = langOf(rel);
    const test = isTest(rel);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      skipped.unreadable++;
      return null;
    }
    if (!st.isFile()) { skipped.special++; return null; }
    const base = { s: st.size, m: st.mtimeMs, c: st.ctimeMs, lang };
    const make = (extra) => ({ ...base, h: '', kind: 'text', lines: 0, sym: [], imp: [], desc: '', deps: [], test, ...extra });
    const prev = prevFiles && hasOwn(prevFiles, rel) && validRec(prevFiles[rel]) ? prevFiles[rel] : null;
    if (prev && !verify && prev.s === st.size && prev.m === st.mtimeMs && prev.c === st.ctimeMs) {
      stats.reused++;
      return copyRec(prev, base, test);
    }
    const limit = lang === 'markdown' ? maxDocBytes : maxCodeBytes;
    if (st.size > limit) return make({ kind: 'big' });
    let r;
    try {
      r = readCapped(abs, limit);
    } catch {
      skipped.unreadable++;
      return make({ kind: 'unreadable' });
    }
    if (r.special) { skipped.special++; return null; }
    if (r.big) return make({ kind: 'big' });
    const buf = r.buf;
    const h = crypto.createHash('sha1').update(buf).digest('hex');
    if (buf.subarray(0, BIN_PROBE).includes(0)) return make({ h, kind: 'binary' });
    if (prev && prev.kind === 'text' && prev.h === h) {
      stats.reused++;
      return copyRec(prev, base, test);
    }
    const text = buf.toString('utf8');
    const parsed = parseSource(text, lang);
    stats.parsed++;
    return make({
      h,
      kind: 'text',
      lines: countLines(text),
      sym: parsed.symbols.map((x) => [clean(x.n), x.k, x.l, x.d || 0, x.x ? 1 : 0]),
      imp: parsed.imports.map((x) => clean(x)),
      desc: clean(parsed.desc),
    });
  };

  const queue = [{ abs: real, rel: '', sets: rootSets }];
  for (let qi = 0; qi < queue.length && !truncated; qi++) {
    const dir = queue[qi];
    if (++seenDirs % 50 === 0) await yieldNow();
    let entries;
    try {
      entries = fs.readdirSync(dir.abs, { withFileTypes: true });
    } catch {
      skipped.unreadable++;
      continue;
    }
    entries.sort((a, b) => byStr(a.name, b.name));
    if (dir.rel !== '' && entries.some((e) => e.name === 'CACHEDIR.TAG' && e.isFile())) {
      skipped.dirs++;
      continue;
    }
    let sets = dir.sets;
    const gi = entries.find((e) => e.name === '.gitignore' && e.isFile());
    if (gi) {
      const rules = readIgnoreFile(path.join(dir.abs, '.gitignore'));
      if (rules.length) sets = sets.concat([{ base: dir.rel, rules }]);
    }
    let dirCount = 0;
    for (const e of entries) {
      const rel = dir.rel ? dir.rel + '/' + e.name : e.name;
      if (e.isSymbolicLink()) { skipped.links++; continue; }
      if (e.isDirectory()) {
        if (skipDirName(e.name)) { skipped.dirs++; continue; }
        if (isIgnored(sets, rel, true)) { skipped.ignored++; continue; }
        queue.push({ abs: childAbs(dir.abs, e.name), rel, sets });
        continue;
      }
      if (!e.isFile()) { skipped.special++; continue; }
      if (isSecretName(rel, e.name)) { skipped.secret++; continue; }
      if (e.name.startsWith('.')) continue;
      if (!langOf(rel)) continue;
      if (isIgnored(sets, rel, false)) { skipped.ignored++; continue; }
      if (++seenFiles % 200 === 0) await yieldNow();
      if (accepted >= maxFiles) { truncated = true; break; }
      if (dirCount >= maxDirFiles) {
        skipped.overDir++;
        if (!hasOwn(dirs, dir.rel)) dirs[dir.rel] = { more: 0 };
        dirs[dir.rel].more++;
        continue;
      }
      const rec = fileRecord(childAbs(dir.abs, e.name), rel);
      if (rec) {
        files[rel] = rec;
        accepted++;
        dirCount++;
      }
    }
  }

  const entries = readEntries(real, files);
  const list = [];
  for (const rel of Object.keys(files)) {
    const rec = files[rel];
    if (rec.kind === 'text') list.push({ p: rel, lang: rec.lang, imports: rec.imp });
  }
  const deps = resolveImports(list);
  for (const rel of Object.keys(files)) files[rel].deps = deps.get(rel) || [];

  if (prevFiles) {
    for (const rel of Object.keys(prevFiles)) if (!hasOwn(files, rel)) stats.removed++;
  }
  stats.total = Object.keys(files).length;
  return { v: VERSION, root: real, files, dirs, skipped, truncated, stats, entries };
}

// Entry paths from <root>/package.json (main, bin): only files that are in the map. Other paths are dropped.
const PKG_MAX_BYTES = 256 * 1024;
const ENTRY_MAX = 20;

// 'src/x.js' ok; absolute, '..' or empty -> ''
function entryRel(v) {
  const s0 = String(v).replace(/\\/g, '/');
  if (s0.startsWith('/')) return '';
  const s = path.posix.normalize(s0).replace(/^\.\//, '');
  if (!s || s === '.' || s === '..' || s.startsWith('../')) return '';
  return s;
}

function readEntries(real, files) {
  let pkg;
  try {
    const r = readCapped(path.join(real, 'package.json'), PKG_MAX_BYTES);
    if (!r.buf) return [];
    pkg = JSON.parse(r.buf.toString('utf8'));
  } catch {
    return [];
  }
  if (!pkg || typeof pkg !== 'object') return [];
  const vals = [];
  if (typeof pkg.main === 'string') vals.push(pkg.main);
  if (typeof pkg.bin === 'string') vals.push(pkg.bin);
  else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
    for (const k of Object.keys(pkg.bin).sort(byStr)) if (typeof pkg.bin[k] === 'string') vals.push(pkg.bin[k]);
  }
  const out = [];
  for (const v of vals) {
    const rel = entryRel(v);
    if (rel && hasOwn(files, rel) && !out.includes(rel)) out.push(rel);
    if (out.length >= ENTRY_MAX) break;
  }
  return out;
}

// ---------- save / load ----------

function checkMap(m) {
  if (!m || typeof m !== 'object' || m.v !== VERSION || typeof m.root !== 'string') return null;
  if (!m.files || typeof m.files !== 'object' || Array.isArray(m.files)) return null;
  if (!m.dirs || typeof m.dirs !== 'object' || !m.skipped || typeof m.skipped !== 'object') return null;
  const entries = Array.isArray(m.entries) ? m.entries.filter((x) => typeof x === 'string') : [];
  if (typeof m.truncated !== 'boolean' || !m.stats || typeof m.stats !== 'object') return null;
  const files = Object.create(null);
  for (const k of Object.keys(m.files)) {
    const r = m.files[k];
    if (!validRec(r) || !Array.isArray(r.deps)) return null;
    files[k] = r;
  }
  const dirs = Object.create(null);
  for (const k of Object.keys(m.dirs)) {
    const d = m.dirs[k];
    if (!d || typeof d !== 'object' || typeof d.more !== 'number') return null;
    dirs[k] = d;
  }
  return { ...m, files, dirs, entries };
}

/** saveMap(map, file): temp file next to the target, then rename. */
function saveMap(map, file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.map-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.tmp');
  try {
    fs.writeFileSync(tmp, JSON.stringify(map));
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
    throw e;
  }
}

/** loadMap(file) -> map, or null when the file is missing, broken, another version or not the right shape. */
function loadMap(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  return checkMap(m);
}

/** mapFile(dataDir, project) -> <dataDir>/projects/<project>/map.json */
function mapFile(dataDir, project) {
  if (typeof project !== 'string' || !NAME.test(project)) throw new Error('bad project name: ' + project);
  return path.join(dataDir, 'projects', project, 'map.json');
}

// ---------- rendering helpers ----------

// Keeps whole lines while the text fits the token budget. moreFn(n) gives the line for n dropped lines.
// The result is always within budget ('' when even the first line does not fit).
function fitText(lines, budget, moreFn) {
  const n = lines.length;
  const make = (k) => {
    const arr = lines.slice(0, k);
    if (k < n && moreFn) arr.push(moreFn(n - k));
    return arr.join('\n');
  };
  if (tok(make(0)) > budget) return '';
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tok(make(mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return make(lo);
}

function normRel(rel) {
  let s = String(rel == null ? '' : rel).replace(/\\/g, '/');
  for (;;) {
    const next = s.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (next === s) break;
    s = next;
  }
  return s === '.' ? '' : s;
}

function keysOf(obj) {
  return Object.keys(obj).sort(byStr);
}

function usersIndex(files) {
  const users = new Map();
  for (const p of keysOf(files)) {
    for (const d of files[p].deps) users.set(d, (users.get(d) || 0) + 1);
  }
  return users;
}

function folderOf(rel) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? '' : rel.slice(0, i);
}

function baseOf(rel) {
  return rel.slice(rel.lastIndexOf('/') + 1);
}

const isDocName = (name) => /\.md$/i.test(name);
const isCode = (rec) => rec.lang !== 'markdown';

// ---------- overview ----------

const DOC_FIXED = new Map([['AGENTS.md', 0], ['CLAUDE.md', 1], ['.localhub/rules.md', 2]]);

function docRank(rel, rec) {
  if (DOC_FIXED.has(rel)) return [0, DOC_FIXED.get(rel), 0];
  if (rec.lang !== 'markdown') return null;
  const lower = baseOf(rel).toLowerCase();
  let g = -1;
  if (lower.startsWith('readme')) g = 1;
  else if (lower.startsWith('rules')) g = 2;
  else if (lower.startsWith('brief')) g = 3;
  else if (lower.startsWith('devlog')) g = 4;
  if (g < 0) return null;
  return [g, rel.split('/').length, 0];
}

function cmpRank(a, b, rel1, rel2) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return byStr(rel1, rel2);
}

function docLines(files, budget) {
  const docs = [];
  for (const rel of keysOf(files)) {
    const rank = docRank(rel, files[rel]);
    if (rank) docs.push({ rel, rank });
  }
  docs.sort((a, b) => cmpRank(a.rank, b.rank, a.rel, b.rel));
  const lines = [];
  for (const { rel } of docs) {
    const heads = files[rel].sym.filter((s) => s[1] === 'heading');
    const ruled = heads.filter((s) => RULE_WORDS.test(s[0]));
    const rest = heads.filter((s) => !RULE_WORDS.test(s[0]));
    const pick = ruled.concat(rest).slice(0, 6);
    const shown = clean(rel);
    lines.push(pick.length
      ? shown + ': ' + pick.map((s) => `L${s[2]} ${clean(s[0]).slice(0, DOC_LINE_MAX)}`).join('; ')
      : shown);
  }
  return fitText(lines, budget);
}

function folderLines(files, users, budget) {
  const byFolder = new Map();
  for (const rel of keysOf(files)) {
    const f = folderOf(rel);
    if (!byFolder.has(f)) byFolder.set(f, []);
    byFolder.get(f).push(rel);
  }
  const cands = [];
  for (const [folder, rels] of byFolder) {
    const code = rels.filter((r) => isCode(files[r]));
    if (!code.length) continue;
    const nonTest = code.filter((r) => !files[r].test);
    const weight = nonTest.reduce((acc, r) => acc + files[r].s, 0);
    const langs = [...new Set(code.map((r) => files[r].lang))].sort(byStr);
    const readme = rels.find((r) => !isCode(files[r]) && /^readme/i.test(baseOf(r)));
    const top = code.slice().sort((a, b) => {
      const ta = files[a].test ? 1 : 0;
      const tb = files[b].test ? 1 : 0;
      if (ta !== tb) return ta - tb;
      const ua = users.get(a) || 0;
      const ub = users.get(b) || 0;
      if (ua !== ub) return ub - ua;
      return byStr(a, b);
    }).slice(0, 4).map((r) => clean(baseOf(r)));
    const desc = readme ? files[readme].desc : '';
    const label = (folder === '' ? './' : clean(folder) + '/');
    cands.push({
      folder,
      weight,
      line: `${label} (${code.length} files, ${langs.join(',')}): ${desc ? clean(desc) + ' — ' : ''}${top.join(', ')}`,
    });
  }
  if (!cands.length) return [];
  const byWeight = cands.slice().sort((a, b) => (b.weight - a.weight) || byStr(a.folder, b.folder));
  const render = (k) => {
    const chosen = byWeight.slice(0, k).sort((a, b) => byStr(a.folder, b.folder)).map((c) => c.line);
    if (k < cands.length) chosen.push(`+${cands.length - k} more folders (use ws_map <path>)`);
    return chosen;
  };
  let lo = 0;
  let hi = cands.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tok(render(mid).join('\n')) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return render(lo);
}

// Display order for short lists: exported first, then other symbols, constants last; line order inside a group.
const symRank = (s) => (s[1] === 'const' ? 2 : s[4] ? 0 : 1);
function orderedSyms(rec) {
  return rec.sym.slice().sort((a, b) => (symRank(a) - symRank(b)) || (a[2] - b[2]));
}

// Key files: entry paths, import-graph roots, files with most imports / symbols, main.rs and lib.rs.
// Sources are taken round-robin so the big files show up early. Code files only, no tests, no repeats.
const KEY_MAX = 12;
function keyLines(map, users, budget) {
  const files = map.files;
  const keys = keysOf(files);
  const ok = (p) => isCode(files[p]) && !files[p].test && files[p].kind === 'text';
  const nImp = (p) => files[p].deps.length;
  const nSym = (p) => files[p].sym.length;
  const byImp = (a, b) => (nImp(b) - nImp(a)) || byStr(a, b);
  const bySym = (a, b) => (nSym(b) - nSym(a)) || byStr(a, b);
  const cand = keys.filter(ok);
  const entries = (map.entries || []).filter((p) => ok(p) && hasOwn(files, p));
  const roots = cand.filter((p) => !(users.get(p) > 0)).sort(byImp);
  const mostImp = cand.slice().sort(byImp);
  const mostSym = cand.slice().sort(bySym);
  const mains = cand.filter((p) => /^(?:main|lib)\.rs$/.test(baseOf(p))).sort(bySym);
  const sources = [entries, roots, mostImp, mostSym, mains];
  const idx = sources.map(() => 0);
  const picked = [];
  const used = new Set();
  let progress = true;
  while (picked.length < KEY_MAX && progress) {
    progress = false;
    for (let k = 0; k < sources.length && picked.length < KEY_MAX; k++) {
      const list = sources[k];
      while (idx[k] < list.length && used.has(list[idx[k]])) idx[k]++;
      if (idx[k] < list.length) {
        const p = list[idx[k]++];
        used.add(p);
        picked.push(p);
        progress = true;
      }
    }
  }
  const lines = picked.map((p) => `${clean(p)} (imports ${nImp(p)}, used by ${users.get(p) || 0}, ${nSym(p)} symbols)`);
  return fitText(lines, budget);
}

function usedLines(files, users, budget) {
  const rels = keysOf(files).filter((p) => (users.get(p) || 0) > 0);
  rels.sort((a, b) => (users.get(b) - users.get(a)) || byStr(a, b));
  const lines = rels.map((p) => {
    const syms = orderedSyms(files[p]).filter((s) => s[1] !== 'heading').slice(0, 5).map((s) => `${clean(s[0])}:${s[2]}`);
    const head = `${clean(p)} (used by ${users.get(p)})`;
    return syms.length ? head + ': ' + syms.join(', ') : head;
  });
  return fitText(lines, budget);
}

/** overview(map, {budget=2000}) -> short project text. Deterministic for the same map. */
function overview(map, opts = {}) {
  const budget = num(opts && opts.budget, 2000);
  const files = map.files;
  const keys = keysOf(files);
  const langCount = Object.create(null);
  for (const p of keys) {
    const l = files[p].lang;
    if (l) langCount[l] = (langCount[l] || 0) + 1;
  }
  const langs = Object.keys(langCount).sort((a, b) => (langCount[b] - langCount[a]) || byStr(a, b));
  let head = `Project map: ${keys.length} files`;
  if (langs.length) head += ` (${langs.map((l) => `${l} ${langCount[l]}`).join(', ')})`;
  const lines = [head];

  const sk = map.skipped || {};
  const parts = [];
  if (map.truncated) parts.push('file limit reached, map is truncated');
  if (sk.overDir) parts.push(`${sk.overDir} files over the folder limit`);
  const skParts = ['links', 'secret', 'special', 'ignored', 'unreadable', 'dirs']
    .filter((k) => sk[k] > 0).map((k) => `${k} ${sk[k]}`);
  if (skParts.length) parts.push('skipped: ' + skParts.join(', '));
  if (parts.length) lines.push('Partial: ' + parts.join('; '));

  const keyBudget = Math.floor(budget * 0.25) - tok('Key files\n');
  const keyText = keyBudget > 0 ? keyLines(map, usersIndex(files), keyBudget) : '';
  if (keyText) lines.push('Key files', ...keyText.split('\n'));

  const rules = docLines(files, Math.floor(budget * 0.35) - tok('Rules and docs\n'));
  if (rules) lines.push('Rules and docs', ...rules.split('\n'));

  const users = usersIndex(files);
  const folders = folderLines(files, users, Math.floor(budget * 0.45) - tok('Folders\n'));
  if (folders.length) lines.push('Folders', ...folders);

  const restBudget = budget - tok(lines.join('\n')) - tok('Most used files\n');
  const used = usedLines(files, users, restBudget);
  if (used) lines.push('Most used files', ...used.split('\n'));

  return fitText(lines, budget);
}

// ---------- folder view ----------

function fileView(map, r, budget) {
  const rec = map.files[r];
  const lines = [`${clean(r)} (${rec.lines} lines, ${rec.lang}${rec.kind !== 'text' ? ', ' + rec.kind : ''})`];
  if (rec.desc) lines.push('desc: ' + clean(rec.desc));
  if (rec.kind !== 'text') lines.push('not parsed: ' + rec.kind);
  lines.push('uses: ' + (rec.deps.length ? rec.deps.map(clean).join(', ') : 'none'));
  const by = keysOf(map.files).filter((p) => map.files[p].deps.includes(r));
  lines.push('used by: ' + (by.length ? by.map(clean).join(', ') : 'none'));
  const tests = testsFor(map, r);
  lines.push('tests: ' + (tests.length ? tests.map(clean).join(', ') : 'none'));
  if (rec.sym.length) {
    lines.push('symbols:');
    for (const s of rec.sym) {
      const kind = s[1] === 'heading' ? '#'.repeat(s[3] || 1) : s[1];
      lines.push(`L${s[2]} ${kind} ${clean(s[0])}`);
    }
  }
  return fitText(lines, budget, (n) => `... ${n} more`);
}

function folderView(map, rel, opts = {}) {
  const budget = num(opts && opts.budget, 2000);
  const r = normRel(rel);
  const files = map.files;
  if (r !== '' && hasOwn(files, r)) return fileView(map, r, budget);
  const prefix = r === '' ? '' : r + '/';
  const direct = [];
  const subs = new Map();
  for (const p of keysOf(files)) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const i = rest.indexOf('/');
    if (i < 0) direct.push(p);
    else subs.set(rest.slice(0, i), (subs.get(rest.slice(0, i)) || 0) + 1);
  }
  if (r !== '' && !direct.length && !subs.size) {
    return fitText([`no such file or folder in the map: ${clean(normRel(rel) || rel)}`], budget);
  }
  if (r === '' && !direct.length && !subs.size) return fitText(['empty project map'], budget);
  const lines = [`folder ${r === '' ? './' : clean(r) + '/'}`];
  for (const name of [...subs.keys()].sort(byStr)) lines.push(`${clean(name)}/ (${subs.get(name)} files)`);
  for (const p of direct) {
    const rec = files[p];
    const syms = orderedSyms(rec).slice(0, 5).map((s) => `${clean(s[0])}:${s[2]}`);
    lines.push(`${clean(baseOf(p))} (${rec.lines} lines)` + (syms.length ? ': ' + syms.join(', ') : ''));
  }
  return fitText(lines, budget, (n) => `... ${n} more`);
}

// ---------- queries ----------

/** findSymbol(map, name, {max=20}) -> [{p,l,k,n}]: exact, then case-insensitive, then substring. */
function findSymbol(map, name, opts = {}) {
  const max = num(opts && opts.max, 20);
  const q = String(name == null ? '' : name).trim();
  if (!q) return [];
  const ql = q.toLowerCase();
  const tiers = [[], [], []];
  const files = map.files;
  for (const p of keysOf(files)) {
    const rec = files[p];
    for (const s of rec.sym) {
      const n = String(s[0]);
      const item = { p, l: s[2], k: s[1], n, t: rec.test ? 1 : 0 };
      if (n === q) tiers[0].push(item);
      else if (n.toLowerCase() === ql) tiers[1].push(item);
      else if (n.toLowerCase().includes(ql)) tiers[2].push(item);
    }
  }
  const out = [];
  for (const tier of tiers) {
    tier.sort((a, b) => (a.t - b.t) || byStr(a.p, b.p) || (a.l - b.l));
    for (const it of tier) {
      if (out.length >= max) return out;
      out.push({ p: it.p, l: it.l, k: it.k, n: it.n });
    }
  }
  return out;
}

/** usedBy(map, rel) -> sorted paths of files that import rel. */
function usedBy(map, rel) {
  const r = normRel(rel);
  return keysOf(map.files).filter((p) => map.files[p].deps.includes(r));
}

// Stem of a test file name (foo.test.js, test_foo.py, foo_test.rs, FooTest.java) -> source stem, or ''.
function testStem(name) {
  const base = name.replace(/\.[^.]*$/, '');
  if (/\.(test|spec)$/.test(base)) return base.replace(/\.(test|spec)$/, '');
  if (/^test_/.test(base)) return base.slice(5);
  if (/_test$/.test(base)) return base.slice(0, -5);
  if (/Tests?$/.test(base)) return base.replace(/Tests?$/, '');
  return '';
}

/** testsFor(map, rel) -> test files that use rel, plus tests with the same stem name. */
function testsFor(map, rel) {
  const r = normRel(rel);
  const set = new Set();
  for (const p of usedBy(map, r)) if (map.files[p].test) set.add(p);
  const stem = baseOf(r).replace(/\.[^.]*$/, '');
  if (stem) {
    for (const p of keysOf(map.files)) {
      if (p === r || !map.files[p].test) continue;
      if (testStem(baseOf(p)) === stem) set.add(p);
    }
  }
  set.delete(r);
  return [...set].sort(byStr);
}

/** fitsWhole(map, ctxTokens, share=0.35): the whole project text fits in share of the context. */
function fitsWhole(map, ctxTokens, share = 0.35) {
  if (map.truncated) return false;
  let sum = 0;
  for (const p of Object.keys(map.files)) {
    const rec = map.files[p];
    if (rec.kind === 'big') return false;
    if (rec.lang) sum += rec.s / 3.2;
  }
  return sum <= ctxTokens * share;
}

module.exports = {
  VERSION,
  buildMap,
  saveMap,
  loadMap,
  mapFile,
  overview,
  folderView,
  findSymbol,
  usedBy,
  testsFor,
  fitsWhole,
};
