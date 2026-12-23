'use strict';
// rules for working with data. When the folder has tables (csv/tsv) and the task is about them,
// the agent gets a few rules, and the hub asks once about the date columns it did not use.
// Pure code: no model calls, only reads files. Any error means "inactive": every function returns ''.
const fs = require('fs');
const path = require('path');
const { twoSources } = require('./twosources');

const RULES_PREFIX = '[Rules for working with data]';
const RULES_BODY = [
  'Rules:',
  '- A request or belief of the person is a hypothesis. Before you agree, look in the data for what speaks against it, and say what you found.',
  '- Use every date column, or say why it is not needed. With two date columns, compute the difference before you judge recent periods: recent rows may not have finished yet.',
  '- When two sources count the same thing, compare them for the same periods, before and after every date the person names.',
  '- Do not build a conclusion or advice on numbers you have found to be wrong. A doubt about the data goes first in every report, also in the one for an outside reader; mark each conclusion that rests on such data as uncertain, and make checking the count one of the first steps you advise.',
  '- Say how many cases each conclusion rests on. A few cases are not a trend.',
  '- Separate what the data shows from what you assume.',
].join('\n');

// dirs that are never walked (the names starting .hub- are skipped too)
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage', '__pycache__', '.venv', 'venv']);
// test dirs: code in them is counted, tables in them are not taken
const TEST_DIRS = new Set(['test', 'tests', 'fixtures', '__fixtures__', 'testdata', 'spec']);
const MAX_FILES = 3000;
const MAX_TABLE_BYTES = 5 * 1024 * 1024;
const MAX_COLUMNS = 60;
const MAX_TABLES = 12;
const MAX_EDIT_BYTES = 1024 * 1024;
const SHOWN_MAX = 12;
const CODE_RE = /\.([cm]?[jt]sx?|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|dart|swift|lua|vue|svelte)$/i;
const TABLE_RE = /\.(csv|tsv)$/i;
const DATE_RE = /^(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{4}-\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?.*)?$/;
const NUM_RE = /^[-+]?\d+(?:[.,]\d+)?$/;
const ID_RE = /(^|[^\p{L}])(id|uid|uuid|name|full ?name|comment|note|notes|description|title|email|phone)($|[^\p{L}])|_id$|имя|ім'я|назв|комментар|коментар|примеч|примітк|описан|опис|фио|піб|номер|код|телефон/iu;
// camel case: orderId yes, paid no; case-sensitive, so it is kept out of ID_RE (which has the i flag)
const ID_CAMEL_RE = /[a-z]Id$/;
const FIX_RE = /(?<!\p{L})(fix|debug|repair|refactor|implement|почини|исправ|пофикс|виправ|полагод|не работает|не працює|broken|bug)/iu;
const WRITE_RE = /(?<!\p{L})(write|add|create|change|update|rewrite|напиш|напис|добав|додай|созда|створи|измен|змін|допиш|доработ|доопрац|реализ|реаліз)/giu;
const CODE_NOUN_RE = /(?<!\p{L})(code|script|function|parser|test|module|class|program|endpoint|код|скрипт|функц|парсер|тест|модул|программ|програм|приложен|застосун|apps?(?!\p{L}))/iu;
// positional access: a row is read by its number, not by its column name
const POSITIONAL = [
  /\b(row|r|line|l|parts|cols|columns|fields|rec|record|values|vals|arr|cells|x|item|data)\s*\[\s*-?\d+\s*\]/i,
  /\]\s*\[\s*\d+\s*\]/,
  /split\([^)]*\)\s*\[\s*\d+\s*\]/,
  /\bcut\b[^\n|]*\s-[a-zA-Z]*f\s*\d/,
  /\bsort\b[^\n|]*\s-k\s*\d/,
  /\.iloc\s*\[/,
  /usecols\s*=\s*\[\s*\d/,
  /(\[[^\]\n]*,[^\]\n]*\]|[A-Za-z_]\w*(\s*,\s*[A-Za-z_]\w*)+)\s*=[^=\n]*\.split\(/,
];

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// split / csv.reader script: a field is read by its number, e.g. p[3]
const SPLIT_RE = /\.split\(|csv\.reader|\.reader\(/;
const INDEX_RE = /\b[A-Za-z_]\w*\s*\[\s*-?\d+\s*\]/;

// split into lines: marked as .LINES(), so a line split alone is not a "split" for the checks below
const NL_SPLIT_RE = /\.split\(\s*(?:(['"])(?:\\r)?\\n\1|\/\\r\?\\n\/|\/\\n\/)\s*\)/g;
const NL_CALL_RE = /\.(?:splitlines|readlines)\(\s*\)/g;

/** Mark the line splits; index 0 of a list of lines (lines[0], rows[0]) is the header, not a column,
 * so it is removed too. rows[0][3] keeps its index (the next [ is kept). */
function linesMarked(s) {
  return s.replace(NL_SPLIT_RE, '.LINES()')
    .replace(NL_CALL_RE, '.LINES()')
    .replace(/\.LINES\(\)\s*\[\s*0\s*\](?!\s*\[)/g, '.LINES()')
    .replace(/\b(lines|rows)\s*\[\s*0\s*\](?!\s*\[)/g, '$1');
}

/** Positional access: a row is read by its number. */
function positional(s) {
  const t = linesMarked(s);
  if (POSITIONAL.some((re) => re.test(t))) return true;
  if (t.includes('awk') && /\$[1-9]\d*/.test(t)) return true;
  return SPLIT_RE.test(t) && INDEX_RE.test(t);
}

/** Table name in a text: file name with extension, any case, no letter, digit or _ right before it. */
function nameRe(base) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${esc(base.toLowerCase())}`, 'iu');
}
const namesTable = (text, t) => t.nameRe.test(text);

/** True when the task asks to fix or write code (not a report). */
function codeRequest(text) {
  const s = String(text ?? '');
  if (FIX_RE.test(s)) return true;
  for (const sentence of s.split(/[!?\n]|\.\s/)) {
    for (const m of sentence.matchAll(WRITE_RE)) {
      const from = m.index + m[0].length;
      if (CODE_NOUN_RE.test(sentence.slice(from, from + 60))) return true;
    }
  }
  return false;
}

// a script task (a need word near a script/program/page/tool word, or a code file name that is not in the folder)
// is a code task: the rules stay off
const NEED_WORDS = 'нужен|нужна|нужно|нужны|потрібен|потрібна|потрібно|потрібні|needs?';
const SCRIPT_WORDS = 'скрипт|программ|програм|страниц|страничк|сторінк|утилит|утиліт|script|program|page|tool';
const WORD_SRC = '[\\p{L}\\p{N}_.\\-]+';
// need word, up to 3 words, script word
const NEED_FIRST_RE = new RegExp(`(?<!\\p{L})(?:${NEED_WORDS})(?!\\p{L})(?:\\s+${WORD_SRC}){0,3}\\s+(?:${SCRIPT_WORDS})`, 'iu');
// script word, up to 2 words, need word
const NEED_LAST_RE = new RegExp(`(?<!\\p{L})(?:${SCRIPT_WORDS})\\p{L}*(?:\\s+${WORD_SRC}){0,2}\\s+(?:${NEED_WORDS})(?!\\p{L})`, 'iu');
const CODE_IGNORE = new Set(['node.js', 'vue.js', 'next.js']);

/** True when the task asks for a script, program, page or tool. */
function wantsScript(text) {
  return NEED_FIRST_RE.test(text) || NEED_LAST_RE.test(text);
}

/** True when the task names a code file (e.g. otchet.py) that is not in the folder. */
function namesMissingCode(text, codeNames) {
  for (const tok of String(text).split(/[\s,;:()"'`«»<>[\]{}]+/)) {
    const t = tok.replace(/[.,;:!?]+$/, '');
    if (!CODE_RE.test(t)) continue;
    const base = t.split(/[\\/]/).pop().toLowerCase();
    if (CODE_IGNORE.has(base)) continue;
    if (!codeNames.has(base)) return true;
  }
  return false;
}

/** Split text into rows of fields; quotes "..." with "" escapes; null when a quote is not closed.
 * firstOnly: stop after the first line (used to pick the delimiter). */
function parseTable(text, delim, firstOnly = false) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStart = true;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"' && fieldStart) { inQuotes = true; fieldStart = false; continue; }
    if (c === delim) { row.push(field); field = ''; fieldStart = true; continue; }
    if (c === '\r' && text[i + 1] === '\n') continue;
    if (c === '\n' || c === '\r') {
      row.push(field); rows.push(row); row = []; field = ''; fieldStart = true;
      if (firstOnly) break;
      continue;
    }
    field += c;
    fieldStart = false;
  }
  if (inQuotes && !firstOnly) return null;
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/** Delimiter from the first line only: the most fields wins, ',' on a tie. */
function pickDelim(text) {
  let best = ',';
  let bestCount = -1;
  for (const delim of [',', ';', '\t']) {
    const rows = parseTable(text, delim, true);
    const count = rows.length ? rows[0].length : 0;
    if (count > bestCount) { best = delim; bestCount = count; }
  }
  return best;
}

function looksHeader(fields) {
  if (fields.length < 2) return false;
  const t = fields.map((f) => f.trim());
  if (t.some((f) => NUM_RE.test(f) || DATE_RE.test(f))) return false;
  return t.filter((f) => f === '').length <= 1;
}

/** One file: { rel, base, header, cols, rows } or null (not a table). Throws when the file is broken. */
function readTable(abs, rel) {
  const size = fs.statSync(abs).size;
  if (size > MAX_TABLE_BYTES) throw new Error('table too big');
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new Error('NUL byte');
  let text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const rows = parseTable(text, pickDelim(text));
  if (rows === null) throw new Error('unterminated quote');
  if (!rows.length || !looksHeader(rows[0])) return null;
  const headerRow = rows[0];
  if (headerRow.length > MAX_COLUMNS) throw new Error('too many columns');
  const width = headerRow.length;
  const data = rows.slice(1).map((r) => r.map((v) => v.trim()));
  const nonEmpty = data.filter((r) => r.some((v) => v !== ''));
  const bad = nonEmpty.filter((r) => r.length !== width).length;
  if (bad * 10 > nonEmpty.length) throw new Error('field counts differ');
  const header = headerRow.map((h) => h.trim());
  const cols = header.map((h, j) => {
    const vals = data.map((r) => r[j] ?? '').filter((v) => v !== '');
    const distinct = new Set(vals).size;
    const dates = vals.filter((v) => DATE_RE.test(v)).length;
    const isDate = vals.length > 0 && dates >= 0.8 * vals.length;
    const idLike = ID_RE.test(h) || ID_CAMEL_RE.test(h);
    const skipped = h === '' || distinct <= 1 || (!isDate && distinct === vals.length && idLike);
    return { name: h, norm: norm(h), isDate, skipped, example: (vals[0] ?? '').slice(0, 40) };
  });
  const base = path.basename(rel); // file name with extension
  return { rel, base, nameRe: nameRe(base), header, cols, data };
}

// ---- facts about the time between date columns (computed by the hub, not by the model) ----
const DAY_MS = 86400000;
const FACT_PAIRS_MAX = 6;
const FACT_MIN_ROWS = 8;
const RULES_MAX = 2600;
const FACTS_HEAD = 'Facts about time between date columns (computed by the hub):';
const FACTS_TAIL = 'The later event of the most recent rows may simply not have happened yet; do not compare such recent rows with older ones as if they were finished.';
const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]\d{1,2}:\d{2}.*)?$/;
const DOT_DATE_RE = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})(?:[ T]\d{1,2}:\d{2}.*)?$/;
const SLASH_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:[ T]\d{1,2}:\d{2}.*)?$/;

/** Day number (days since 1970-01-01, UTC), or null for an impossible date or a year outside 1970..2100. */
function dayOf(year, month, day) {
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1) return null;
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return Math.floor(ms / DAY_MS);
}

/** Two-digit year: 00-69 is 20yy, 70-99 is 19yy. Four digits are taken as they are. */
function fullYear(y) {
  const n = Number(y);
  if (y.length === 4) return n;
  return n < 70 ? 2000 + n : 1900 + n;
}

/** Days of every value of one column (null for an empty or unparsed value), or null when the column
 * is not a date column: less than 80% of the filled values parse, or the slash dates have no clear order. */
function columnDays(values) {
  let dmFlag = false; // some slash value has a first part > 12: day/month
  let mdFlag = false; // some slash value has a second part > 12: month/day
  let slashes = 0;
  for (const v of values) {
    const m = SLASH_DATE_RE.exec(v);
    if (!m) continue;
    slashes += 1;
    if (Number(m[1]) > 12) dmFlag = true;
    if (Number(m[2]) > 12) mdFlag = true;
  }
  if (slashes && dmFlag === mdFlag) return null; // neither or both: ambiguous
  let nonEmpty = 0;
  let parsed = 0;
  const days = values.map((v) => {
    if (v === '') return null;
    nonEmpty += 1;
    let m = ISO_DATE_RE.exec(v);
    let day = null;
    if (m) {
      day = dayOf(Number(m[1]), Number(m[2]), Number(m[3]));
    } else if ((m = DOT_DATE_RE.exec(v))) {
      day = dayOf(fullYear(m[3]), Number(m[2]), Number(m[1]));
    } else if ((m = SLASH_DATE_RE.exec(v))) {
      day = dmFlag
        ? dayOf(fullYear(m[3]), Number(m[2]), Number(m[1]))
        : dayOf(fullYear(m[3]), Number(m[1]), Number(m[2]));
    }
    if (day !== null) parsed += 1;
    return day;
  });
  if (!nonEmpty || 10 * parsed < 8 * nonEmpty) return null;
  return days;
}

const cut40 = (s) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 40);
const TWO_TAIL = 'One of them may be counting wrongly from that day; find out which before you use its numbers, and do not compare periods before and after that day by it.';

/** Facts for one pair of date columns (c1 before c2 in the header), or null when the pair is not used. */
function pairFacts(t, c1, c2) {
  const both = [];
  for (let i = 0; i < c1.days.length; i += 1) {
    if (c1.days[i] !== null && c2.days[i] !== null) both.push(i);
  }
  const n = both.length;
  if (n < FACT_MIN_ROWS) return null;
  let up = 0;
  let down = 0;
  let zero = 0;
  for (const i of both) {
    const d = c2.days[i] - c1.days[i];
    if (d > 0) up += 1;
    else if (d < 0) down += 1;
    else zero += 1;
  }
  // the direction is the majority; at least 90% of the rows must go that way (zero fits both)
  if (10 * (Math.max(up, down) + zero) < 9 * n) return null;
  const flip = down > up;
  const a = flip ? c2 : c1; // the earlier column
  const b = flip ? c1 : c2; // the later column
  const diffs = [];
  for (const i of both) {
    const d = b.days[i] - a.days[i];
    if (d >= 0) diffs.push(d);
  }
  if (!diffs.length) return null;
  if (diffs.every((d) => d === diffs[0])) return null; // constant difference: nothing to say
  diffs.sort((p, q) => p - q);
  const m = diffs.length;
  const median = m % 2 ? diffs[(m - 1) / 2] : (diffs[m / 2 - 1] + diffs[m / 2]) / 2;
  const p90 = diffs[Math.ceil((9 * m) / 10) - 1];
  const max = diffs[m - 1];
  let last = null; // latest day of the earlier column in the whole table
  for (const v of a.days) if (v !== null && (last === null || v > last)) last = v;
  if (last === null) return null;
  let recent = 0;
  let recentEmpty = 0;
  for (let i = 0; i < a.days.length; i += 1) {
    const v = a.days[i];
    if (v !== null && v >= last - p90) {
      recent += 1;
      if (b.values[i] === '') recentEmpty += 1;
    }
  }
  return {
    file: t.rel, from: a.name, to: b.name, pairs: m, median, p90, max,
    lastFrom: new Date(last * DAY_MS).toISOString().slice(0, 10), recent, recentEmpty,
  };
}

/** Facts for all tables: at most FACT_PAIRS_MAX pairs, the largest median first. */
function dateLags(tables) {
  const out = [];
  for (const t of Array.isArray(tables) ? tables : []) {
    const cols = [];
    t.header.forEach((name, j) => {
      const values = t.data.map((r) => r[j] ?? '');
      const days = columnDays(values);
      if (days) cols.push({ name, days, values });
    });
    for (let x = 0; x < cols.length; x += 1) {
      for (let y = x + 1; y < cols.length; y += 1) {
        const f = pairFacts(t, cols[x], cols[y]);
        if (f) out.push(f);
      }
    }
  }
  out.sort((p, q) => (q.median - p.median) || (q.p90 - p.p90));
  return out.slice(0, FACT_PAIRS_MAX);
}

function factLine(p) {
  return `${cut40(p.file)}: ${cut40(p.from)} -> ${cut40(p.to)}: ${p.pairs} rows with both, median ${p.median} days, `
    + `90th percentile ${p.p90}, max ${p.max}; latest ${cut40(p.from)} ${p.lastFrom}; `
    + `${p.recent} rows have ${cut40(p.from)} in the last ${p.p90} days, ${p.recentEmpty} of them with ${cut40(p.to)} still empty.`;
}

/** One line about two tables that count the same thing per day, until a day they differ. */
function twoLine(f) {
  return `${cut40(f.fileA)}: column ${cut40(f.colA)} and ${cut40(f.fileB)}: column ${cut40(f.colB)} count about the same per day `
    + `until ${f.date} (sums ${f.a1} and ${f.b1}); from ${f.date} they differ (sums ${f.a2} and ${f.b2}).`;
}

/** The whole rules text. Date-lag pairs are dropped from the end first, then two-source lines, until the text
 * is at most RULES_MAX characters. */
function buildRules(pairs, sources = []) {
  const base = `${RULES_PREFIX}\n${RULES_BODY}`;
  const compose = (list, two) => {
    let text = base;
    if (list.length) text += `\n${FACTS_HEAD}\n${list.map(factLine).join('\n')}\n${FACTS_TAIL}`;
    if (two.length) text += `\n${two.map(twoLine).join('\n')}\n${TWO_TAIL}`;
    return text;
  };
  let list = pairs;
  let two = sources;
  for (;;) {
    const text = compose(list, two);
    if (text.length <= RULES_MAX) return text;
    if (list.length) list = list.slice(0, -1);
    else if (two.length) two = two.slice(0, -1);
    else return base;
  }
}

/** Walk the folder. Returns { tables, codeFiles, codeNames }. Throws when the module must be inactive. */
function scanFolder(root, priorSet) {
  let files = 0;
  let codeFiles = 0;
  const codeNames = new Set(); // lower-case base names of the code files
  const candidates = [];
  const visit = (dirRel, inTest) => {
    for (const e of fs.readdirSync(path.join(root, dirRel), { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.hub-')) continue;
        visit(rel, inTest || TEST_DIRS.has(e.name));
      } else if (e.isFile()) {
        files += 1;
        if (files > MAX_FILES) throw new Error('too many files');
        if (CODE_RE.test(e.name)) { codeFiles += 1; codeNames.add(e.name.toLowerCase()); }
        if (TABLE_RE.test(e.name) && !inTest && !priorSet.has(rel)) candidates.push({ rel, abs: path.join(root, rel) });
      }
    }
  };
  visit('', false);
  const tables = [];
  for (const c of candidates) {
    const t = readTable(c.abs, c.rel);
    if (t) tables.push(t);
  }
  if (tables.length > MAX_TABLES) throw new Error('too many tables');
  return { tables, codeFiles, codeNames };
}

function createDataRules({ root, taskText, priorFiles = [] } = {}) {
  let on = false;
  let rulesText = ''; // the rules with the facts, computed once
  let tables = [];
  let asked = false;
  let askedEdits = [];
  // text the agent wrote or ran: { text, script }. script is true for commands and code,
  // so only those can silence a table by positional access (prose with [1] does not)
  const chunks = [];
  try {
    const priorSet = new Set((Array.isArray(priorFiles) ? priorFiles : []).map((p) => String(p).replace(/\\/g, '/')));
    const folder = String(root());
    const scanned = scanFolder(folder, priorSet);
    tables = scanned.tables;
    const text = String(taskText() ?? '');
    const named = tables.some((t) => namesTable(text, t));
    on = tables.length > 0 && (named || tables.length >= scanned.codeFiles) && !codeRequest(text)
      && !wantsScript(text) && !namesMissingCode(text, scanned.codeNames);
  } catch {
    on = false;
  }
  if (on) {
    // the facts are optional: an error here keeps the rules without them
    let pairs = [];
    try {
      pairs = dateLags(tables);
    } catch {
      pairs = [];
    }
    // the two-source facts are optional too: an error here keeps the rules and the lag facts
    let sources = [];
    try {
      sources = twoSources(tables, columnDays);
    } catch {
      sources = [];
    }
    try {
      rulesText = buildRules(pairs, sources);
    } catch {
      rulesText = `${RULES_PREFIX}\n${RULES_BODY}`;
    }
  }

  // the files named by the edits, read now; tables and big or unreadable files are not read
  // script is true only for code files (CODE_RE)
  function editTexts(edits) {
    const out = [];
    for (const e of Array.isArray(edits) ? edits : []) {
      try {
        const p = String(e?.path ?? '');
        if (!p || TABLE_RE.test(p)) continue;
        const abs = path.resolve(String(root()), p);
        if (fs.statSync(abs).size > MAX_EDIT_BYTES) continue;
        out.push({ text: fs.readFileSync(abs, 'utf8'), script: CODE_RE.test(p) });
      } catch {
        // unreadable: skipped
      }
    }
    return out;
  }

  // the tables that are silent now: named by positional access in a script, or all of them
  function silentSet(sources) {
    const silent = new Set();
    let all = false; // positional access in a script that names no table: every table is silent
    for (const src of sources) {
      if (!src.script || !positional(src.text)) continue;
      const named = tables.filter((t) => namesTable(src.text, t));
      if (!named.length) all = true;
      for (const t of named) silent.add(t.rel);
    }
    return { silent, all };
  }

  // the date and other columns that the pool of text does not name
  function unused(edits, reply) {
    const files = editTexts(edits);
    const sources = [...chunks, ...files];
    const { silent, all } = silentSet(sources);
    const pool = norm([...sources.map((s) => s.text), String(reply ?? '')].join('\n'));
    const out = [];
    for (const t of tables) {
      if (all || silent.has(t.rel)) continue;
      for (const c of t.cols) {
        if (c.skipped) continue;
        const re = new RegExp(`(?<![\\p{L}\\p{N}_])${esc(c.norm)}(?![\\p{L}\\p{N}_])`, 'u');
        if (!re.test(pool)) out.push({ t, c });
      }
    }
    return out;
  }

  return {
    rules() {
      try {
        return on ? rulesText : '';
      } catch {
        return '';
      }
    },
    noteCall(name, args) {
      try {
        if (!on) return;
        const a = args && typeof args === 'object' ? args : {};
        if (name === 'ws_run' || name === 'ws_test' || name === 'ws_node') {
          const s = Object.values(a).filter((v) => typeof v === 'string').join('\n');
          if (s) chunks.push({ text: s, script: true });
        } else if (name === 'ws_write' || name === 'ws_edit') {
          const p = typeof a.path === 'string' ? a.path : '';
          if (TABLE_RE.test(p)) return;
          const s = Object.entries(a).filter(([k, v]) => k !== 'path' && typeof v === 'string').map(([, v]) => v).join('\n');
          if (s) chunks.push({ text: s, script: CODE_RE.test(p) });
        }
      } catch {
        // ignored
      }
    },
    askBack(edits, reply) {
      try {
        if (!on || asked) return '';
        askedEdits = Array.isArray(edits) ? edits : [];
        const list = unused(askedEdits, reply);
        if (!list.length) return '';
        list.sort((x, y) => Number(y.c.isDate) - Number(x.c.isDate));
        const lines = list.slice(0, SHOWN_MAX).map(({ t, c }) => `${t.rel}: ${c.name} (e.g. ${c.example})`);
        if (list.length > SHOWN_MAX) lines.push(`and ${list.length - SHOWN_MAX} more`);
        asked = true;
        return `These columns of the data were not used in your commands, scripts or report:\n${lines.join('\n')}\n`
          + 'For each: use it if it can change a conclusion, else one line in your answer to the person who gave the task on why it is not needed.';
      } catch {
        return '';
      }
    },
    report(reply, language, edits) {
      try {
        if (!on || !asked) return '';
        const list = unused(edits === undefined ? askedEdits : edits, reply).filter((x) => x.c.isDate);
        if (!list.length) return '';
        const head = language === 'Russian' ? 'Столбцы с датами не учтены в разборе: '
          : language === 'Ukrainian' ? 'Стовпці з датами не враховані в розборі: '
            : 'Date columns not used in the analysis: ';
        return `${head}${list.map(({ t, c }) => `${t.rel}: ${c.name}`).join('; ')}.`;
      } catch {
        return '';
      }
    },
  };
}

module.exports = { createDataRules, RULES_PREFIX, codeRequest, parseTable, readTable, dateLags, columnDays };
