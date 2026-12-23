// the claims check by code. Line numbers and quotes are checked against the sources; counts the model
// did in its head become a request to recount. Pure functions: no files, no network, no state.

const MIN_QUOTE = 6; // a quote shorter than this is plain text
const BEFORE = ' (before the change)';

function norm(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/\\(["'/])/g, '$1')
    .replace(/\\n/g, ' ')
    .replace(/[“”„‟«»‹›″‶＂]/g, '"')
    .replace(/[‘’ʼ`´′]/g, "'")
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The quote without the quote marks and the dots the model puts around it. */
const trimQuote = (q) => norm(q).replace(/^(?:["']|\.\.\.|…)+|(?:["']|\.\.\.|…|[.,;:])+$/g, '').trim();

const stripTags = (s) => String(s)
  .replace(/<[^>]*?\b(?:content|alt|title|placeholder|aria-label)\s*=\s*"([^"]*)"[^>]*>/gi, ' $1 ')
  .replace(/<\/?[A-Za-z!][^>]*>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/[ \t]+/g, ' ')
  .trim();

// ---- A. quotes and references to lines ----

// the first form is taken first; inside a form other quote marks are text
const QUOTE_FORMS = [/`([^`]+)`/g, /«([^»]+)»/g, /“([^”]+)”/g, /„([^“]+)“/g, /"([^"]+)"/g];

/** The quotes of a text (start, end, text) and the text with them blanked out (same length). */
function findQuotes(s) {
  let masked = String(s == null ? '' : s);
  const quotes = [];
  for (const form of QUOTE_FORMS) {
    masked = masked.replace(form, (m, inner, at) => {
      if (inner.trim().length < MIN_QUOTE) return m;
      quotes.push({ text: inner, start: at, end: at + m.length });
      return ' '.repeat(m.length);
    });
  }
  quotes.sort((a, b) => a.start - b.start);
  return { quotes, masked };
}

const NUM = '\\d+(?:\\s*[-–—]\\s*\\d+)?';
const LIST = `${NUM}(?:\\s*(?:,|и|та|і|and)\\s*${NUM})*`;
const WORD_REF = new RegExp(`(?<![\\p{L}\\d_])(?:строка|строки|строке|строкой|стр\\.|рядок|рядка|рядку|рядки|рядком|lines|line)\\s*(${LIST})(?![\\p{L}\\d])`, 'giu');
const FILE_REF = /(?<![\p{L}\d_.\-])([\p{L}\d_][\p{L}\d_\-]*(?:\.[\p{L}\d_\-]+)*\.\p{L}[\p{L}\d]*):(\d+)(?:\s*[-–—]\s*(\d+))?(?!\d)/giu;
const FILE_WORD = /(?<![\p{L}\d_.\-])[\p{L}\d_][\p{L}\d_\-]*(?:\.[\p{L}\d_\-]+)*\.\p{L}[\p{L}\d]*/gu;

const linesOf = (list) => [...list.matchAll(/(\d+)(?:\s*[-–—]\s*(\d+))?/g)].map((m) => ({ a: Number(m[1]), b: m[2] ? Number(m[2]) : null }));

/** The references to lines in the masked text: {start, end, file, numText, lines}. */
function findRefs(masked) {
  const refs = [];
  for (const m of masked.matchAll(WORD_REF)) {
    refs.push({ start: m.index, end: m.index + m[0].length, file: null, numText: m[1], lines: linesOf(m[1]) });
  }
  for (const m of masked.matchAll(FILE_REF)) {
    refs.push({ start: m.index, end: m.index + m[0].length, file: m[1], numText: m[2] + (m[3] ? `–${m[3]}` : ''), lines: [{ a: Number(m[2]), b: m[3] ? Number(m[3]) : null }] });
  }
  return refs.sort((a, b) => a.start - b.start);
}

const isFileName = (t) => /^[\p{L}\d_][\p{L}\d_\-]*(?:\.[\p{L}\d_\-]+)*\.\p{L}[\p{L}\d]*$/u.test(t);

/** What may stand between a quote and a reference: spaces, marks, brackets, "см.", "в", a file name. {file} or null. */
function gapOk(gap) {
  let file = null;
  for (const raw of gap.split(/[\s,;:!?()[\]{}«»"'`“”„‘’]+/u)) {
    const t = raw.replace(/^\.+|\.+$/g, '');
    if (!/[\p{L}\d]/u.test(t)) continue;
    const w = t.toLowerCase();
    if (w === 'см' || w === 'в') continue;
    if (isFileName(t)) { file = t; continue; }
    return null;
  }
  return { file };
}

/** The quotes, the references and the pairs (quote + reference). A reference with no quote next to it is unpaired. */
function analyse(text) {
  const s = String(text == null ? '' : text);
  const { quotes, masked } = findQuotes(s);
  const refs = findRefs(masked);
  const pairs = [];
  const unpaired = [];
  for (const r of refs) {
    const before = quotes.filter((q) => q.end <= r.start).pop();
    const b = before ? gapOk(s.slice(before.end, r.start)) : null;
    const after = quotes.find((q) => q.start >= r.end);
    const a = !b && after ? gapOk(s.slice(r.end, after.start)) : null;
    if (b) pairs.push({ qStart: before.start, quote: before.text, file: r.file || b.file, numText: r.numText, lines: r.lines });
    else if (a) pairs.push({ qStart: after.start, quote: after.text, file: r.file || a.file, numText: r.numText, lines: r.lines });
    else unpaired.push(r);
  }
  return { quotes, masked, refs, pairs, unpaired };
}

// ---- B. a pair against the sources ----

/** The line holds the quote; "..." inside the quote: its parts go in the line in order. */
function hasParts(line, qn) {
  const parts = qn.split(/\.\.\.|…/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return false;
  let pos = 0;
  for (const p of parts) {
    const i = line.indexOf(p, pos);
    if (i < 0) return false;
    pos = i + p.length;
  }
  return true;
}

/** Lines of the sources with the quote: {si, line (1-based), text}. The normalized quote first, then the trimmed one. */
function matchLines(quote, cands) {
  for (const qn of [norm(quote), trimQuote(quote)]) {
    const hits = [];
    cands.forEach((s, si) => String(s.text).split('\n').forEach((text, i) => {
      if (hasParts(norm(text), qn)) hits.push({ si, line: i + 1, text });
    }));
    if (hits.length) return hits;
  }
  return [];
}

/** Pair verdict: 'ok', 'moved' (the quote is in the sources, not in the named lines) or 'absent'. */
function checkPair(pair, sources) {
  const named = pair.file ? sources.filter((s) => base(s.path) === pair.file.toLowerCase()) : [];
  const cands = named.length ? named : sources;
  const hits = matchLines(pair.quote, cands);
  if (!hits.length) return { verdict: 'absent' };
  const required = pair.lines.flatMap((l) => (l.b == null ? [l.a] : [l.a, l.b]));
  for (let si = 0; si < cands.length; si += 1) {
    const got = new Set(hits.filter((h) => h.si === si).map((h) => h.line));
    if (required.every((n) => got.has(n))) return { verdict: 'ok' };
  }
  const first = hits[0];
  return {
    verdict: 'moved',
    nums: hits.filter((h) => h.si === first.si).map((h) => h.line).slice(0, 3),
    file: base(cands[first.si].path, true),
    text: first.text,
  };
}

function base(p, original = false) {
  const name = String(p).replace(/^.*[\\/]/, '');
  return original ? name : name.toLowerCase();
}

// ---- C. a note about line numbers only ----

const CLOSED = new Set([
  'строка', 'строки', 'строке', 'строкой', 'строку', 'строк', 'рядок', 'рядка', 'рядку', 'рядки', 'рядком', 'line', 'lines',
  'номер', 'номером', 'номера', 'number', 'стоит', 'стоят', 'под', 'это', 'эта', 'эти', 'це', 'ця',
  'а', 'не', 'и', 'та', 'і', 'обе', 'обидва', 'обидві', 'имеет', 'имеют', 'має', 'мають',
  'цитата', 'цитируется', 'цитуется', 'есть', 'є', 'но', 'але', 'верна', 'верно', 'вірно', 'совпадает', 'збігається',
  'по', 'файлу', 'файле', 'файл', 'журнал', 'журнала', 'журнале', 'журналу', 'журналі', 'в', 'у', 'около', 'близько',
  'неверен', 'неверно', 'неверна', 'первое', 'такое', 'сообщение', 'интервал', 'диапазон', 'указан', 'указана', 'указаны', 'указано',
  'is', 'not', 'at', 'the', 'quote', 'correct', 'actually', 'this', 'it', 'on',
]);
const LINE_WORD = /^(строк|рядок|рядк|line|номер|number)/;
const words = (s) => s.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean);

/** True when the note (quotes aside) says only about a line number: a line word and only closed words and numbers. */
function noteOnlyLines(note) {
  const toks = words(findQuotes(note).masked);
  if (!toks.some((w) => LINE_WORD.test(w))) return false;
  return toks.every((w) => /^\d+$/.test(w) || CLOSED.has(w));
}

/** The note without its clauses about line numbers. Clauses: cut by ";" and by . ! ? with a space after; quotes are not cut. */
function stripLineClauses(note) {
  const s = String(note == null ? '' : note);
  const m = findQuotes(s).masked;
  const parts = [];
  let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = m[i];
    const cut = ch === ';' || ((ch === '.' || ch === '!' || ch === '?') && (i + 1 >= s.length || /\s/.test(m[i + 1])));
    if (cut) {
      parts.push(s.slice(start, i + 1));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts.filter((p) => p.trim() && !noteOnlyLines(p)).join('').replace(/\s{2,}/g, ' ').trim();
}

// ---- D. the claim is only quotes ----

const ONLY_WORDS = new Set(['и', 'а', 'та', 'і', 'см', 'в', 'у', 'из', 'з', 'на', 'журнал', 'журнала', 'журнале', 'журналу', 'затем', 'далее', 'in', 'at', 'and', 'log', 'file']);

/** True when the claim is quotes, references to lines and file names, and only linking words around them. */
function onlyQuotes(claim) {
  const { masked, refs } = analyse(claim);
  let t = masked;
  for (const r of refs) t = `${t.slice(0, r.start)}${' '.repeat(r.end - r.start)}${t.slice(r.end)}`;
  t = t.replace(FILE_WORD, ' ');
  return words(t).every((w) => !/\d/.test(w) && ONLY_WORDS.has(w));
}

// ---- E. numbers ----

const NUM_WORDS = new Map([
  ['два', 2], ['две', 2], ['двух', 2], ['дві', 2], ['двома', 2],
  ['три', 3], ['трёх', 3], ['трех', 3], ['трьох', 3], ['трьома', 3], ['тремя', 3],
  ['четыре', 4], ['чотири', 4], ['пять', 5], ["п'ять", 5], ['шесть', 6], ['шість', 6],
  ['семь', 7], ['сім', 7], ['восемь', 8], ['вісім', 8], ['девять', 9], ["дев'ять", 9], ['десять', 10],
  ['вдвое', 2], ['вдвічі', 2], ['двічі', 2], ['втрое', 3], ['втричі', 3], ['тричі', 3], ['вчетверо', 4], ['вшестеро', 6],
]);

/** The numbers of a text as values: digits (spaces of thousands glued, comma = point) and number words. */
function numbersOf(s) {
  const t = String(s == null ? '' : s);
  const out = new Set();
  for (const m of t.matchAll(/(?<![\p{L}\d_.,])\d+(?:[ \u00a0]\d{3}(?!\d))*(?:[.,]\d+)?/gu)) {
    out.add(Number(m[0].replace(/[ \u00a0]/g, '').replace(',', '.')));
  }
  for (const w of t.toLowerCase().replace(/[’ʼ]/g, "'").match(/[\p{L}']+/gu) || []) {
    const v = NUM_WORDS.get(w.replace(/^'+|'+$/g, ''));
    if (v !== undefined) out.add(v);
  }
  return out;
}

/** The numbers of a source quote: the comma as a decimal point and as a separator, both readings. */
const sourceNumbers = (q) => {
  const s = String(q == null ? '' : q);
  return new Set([...numbersOf(s), ...numbersOf(s.replace(/,/g, ' '))]);
};

/** "а не 55", "а не в 55", "not 55", "а не 242 и 244": the numbers after the words (the masked note). */
const NOT_NUMS = /(?<![\p{L}\d])(?:а не|not)\s+(?:в\s+)?(\d+(?:[.,]\d+)?(?:\s*(?:и|или|or|and|,)\s*\d+(?:[.,]\d+)?)*)/giu;

/** The last number of a text by position (digits only), undefined if there is none. */
const lastNumberBefore = (text) => {
  let last;
  for (const m of String(text).matchAll(/(?<![\p{L}\d_.,])\d+(?:[ \u00a0]\d{3}(?!\d))*(?:[.,]\d+)?/gu)) last = Number(m[0].replace(/[ \u00a0]/g, '').replace(',', '.'));
  return last;
};

// ---- F. the verdict on a difference ----

const inText = (q, text) => {
  const t = norm(text);
  return hasParts(t, norm(q)) || hasParts(t, trimQuote(q));
};

/**
 * A difference the model made (status differs): {action: 'keep' | 'drop' | 'recount', reason, note, sources?}.
 * keep: note (and sources) may be replaced. drop: not a finding. recount: the model's own count is disputed.
 */
function judge({ claim, note, sourceQuote, sourceQuote2, sources }) {
  const c = String(claim == null ? '' : claim);
  const srcs = (sources || []).filter((s) => !String(s.path).endsWith(BEFORE));
  let n = String(note == null ? '' : note);
  const { quotes, pairs, unpaired } = analyse(c);
  const checks = pairs.map((p) => ({ p, ...checkPair(p, srcs) }));
  const keep = (reason, extra = {}) => ({ action: 'keep', reason, note: n, ...extra });
  const drop = (reason) => ({ action: 'drop', reason, note: n });

  if (checks.some((k) => k.verdict === 'absent')) return keep('absent');

  const moved = checks.filter((k) => k.verdict === 'moved');
  if (moved.length) {
    const lineCheck = moved.map((k) => `line check by code: "${k.p.quote}" is on line ${k.nums.join(', ')} of ${k.file}, not line ${k.p.numText}`).join('; ');
    const rest = stripLineClauses(n);
    return keep('moved', { note: rest ? `${lineCheck} ${rest}` : lineCheck, sources: [moved[0].text.trim().slice(0, 200)] });
  }

  if (checks.length && !unpaired.length && checks.every((k) => k.verdict === 'ok')) {
    const loose = quotes.filter((q) => !pairs.some((p) => p.qStart === q.start));
    if (loose.every((q) => srcs.some((s) => inText(q.text, s.text)))) {
      if (onlyQuotes(c)) return drop('lines-ok: only quotes and line numbers');
      if (noteOnlyLines(n)) return drop('lines-ok: the note is about line numbers only');
      n = stripLineClauses(n);
    }
  }

  if (!pairs.length && !unpaired.length && quotes.length && onlyQuotes(c)) {
    const verbatim = [sourceQuote, sourceQuote2].some((t) => t && quotes.every((q) => inText(q.text, t)));
    if (verbatim) return drop('quote-ok: the claim is a verbatim quote of the source');
  }

  const claimNums = numbersOf(c);
  const masked = findQuotes(n).masked;
  const noteNums = numbersOf(masked);
  const srcNums = new Set([...sourceNumbers(sourceQuote), ...sourceNumbers(sourceQuote2)]);
  // "а не Y" with Y in the claim: X, the number just before it, is the checker's own count if the source does not have it
  const own = new Set();
  for (const m of masked.matchAll(NOT_NUMS)) {
    const y = numbersOf(m[1]);
    if (![...y].some((v) => claimNums.has(v))) continue;
    const x = lastNumberBefore(masked.slice(0, m.index));
    if (x !== undefined && !srcNums.has(x) && !y.has(x)) own.add(x);
  }
  const foreign = [...noteNums].filter((x) => (!claimNums.has(x) || own.has(x)) && !srcNums.has(x));
  // what the note says stays, the numbers the checker made up do not
  const hidden = n.replace(/(?<![\p{L}\d_.,])\d+(?:[ \u00a0]\d{3}(?!\d))*(?:[.,]\d+)?/gu, (m) => ([...numbersOf(m)].some((v) => foreign.includes(v)) ? '?' : m));
  if (claimNums.size && foreign.length) return { action: 'recount', reason: `recount: note has its own numbers ${foreign.join(', ')}`, note: hidden };

  return keep('kept');
}

module.exports = { norm, trimQuote, stripTags, findQuotes, analyse, checkPair, noteOnlyLines, stripLineClauses, onlyQuotes, numbersOf, judge };
