// the size of a written text file against the limit the task sets (pages, words, chars, lines), and the
// points of the audit that a ban on changing the code makes unfair. No model calls. Pure, except reads of project files.
const fs = require('fs');
const path = require('path');
const { isTestPath, isTmpTest } = require('./agentboost');
const audit = require('./audit');

const TEXT_FILE = /\.(md|txt|rst|adoc)$/i;
const MAX_FILE_BYTES = 1024 * 1024;
const PAGE_LINES = 57; // lines on a page
const PAGE_CHARS = 95; // characters in one line of a page
const PAGE_SLACK = 1.1; // the 10% margin, pages only

const NUM_DIGITS = '\\d{1,3}(?:[ \\u00a0]\\d{3})+|\\d+';
const NUM_WORDS = 'одной|одну|одна|одній|однієї|one|a|двух|двох|две|дві|two|трёх|трьох|три|three'; // pages only
const WORD_NUM = { одной: 1, одну: 1, одна: 1, одній: 1, однієї: 1, one: 1, a: 1, двух: 2, двох: 2, две: 2, дві: 2, two: 2, трёх: 3, трьох: 3, три: 3, three: 3 };
const UNIT = {
  page: '(?:страниц|страничк|сторін|page)\\p{L}*',
  words: '(?:words?|слов|слів)\\p{L}*',
  chars: '(?:знак\\p{L}*|символ\\p{L}*|characters?|chars?)',
  lines: '(?:строк\\p{L}*|рядк\\p{L}*|lines?)',
};
const ALL_UNITS = `(${UNIT.page}|${UNIT.words}|${UNIT.chars}|${UNIT.lines})`;
const UNIT_RE = Object.fromEntries(Object.entries(UNIT).map(([k, v]) => [k, new RegExp(`^${v}$`, 'iu')]));
const BOUND = 'не\\s+длиннее|не\\s+больше|не\\s+более|максимум|до|уложись\\s+в|не\\s+довше|не\\s+довші|не\\s+більше(?:\\s+ніж)?|щонайбільше|no\\s+longer\\s+than|no\\s+more\\s+than|at\\s+most|up\\s+to|under|max(?:imum)?';
// "не длиннее 2 страниц", "до 200 слов", "no longer than one page"
const PREFIX = new RegExp(`(?<!\\p{L})(${BOUND})(?!\\p{L})\\s+(?:(${NUM_DIGITS}|${NUM_WORDS})\\s+)?${ALL_UNITS}(?!\\p{L})(?!\\s+(?:из|із|з|кода|коду|from|of)(?!\\p{L}))`, 'giu'); // "3 lines of the log" is not the size of the file
// "200 words max"
const POSTFIX = new RegExp(`(?<![\\p{L}\\d.])(${NUM_DIGITS})\\s+${ALL_UNITS}\\s+max(?!\\p{L})`, 'giu');
const SCOPE_WORDS = /кажд|кожн|each|every|заголов|title|headline|абзац|раздел|розділ|section|paragraph|пункт|цитат|quote/iu;
const LINE_WORDS = /строк|рядок|рядк|line/iu;
const REPLY_WORDS = /ответ|відповід|в чате|у чаті|reply|answer|response|коммит|commit|сообщени|повідомлен/iu;
// a file name with an extension: "otchet.md", "docs/otchet.md", "./a.txt"
const NAME_RE = /(?<![\p{L}\d_\-/.\\])((?:\.{1,2}\/|[\p{L}\d_\-]+\/)*[\p{L}\d_\-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?![\p{L}\d_])/gu;
const WRITE_VERB = /(напиш\p{L}*|созда\p{L}*|запиш\p{L}*|сделай\p{L}*|положи\p{L}*|обнови\p{L}*|склади\p{L}*|створи\p{L}*|write|create|save|update|produce)/giu;
const WRITE_GAP = 80;

const BAN_PHRASES = [
  'код\\s+не\\s+меняй(?:те)?', 'не\\s+меняй(?:те)?\\s+код', 'код\\s+не\\s+трогай', 'не\\s+трогай\\s+код', 'код\\s+менять\\s+нельзя',
  'ничего\\s+не\\s+меняй(?:те)?', 'код\\s+не\\s+чіпай', 'не\\s+чіпай\\s+код', 'код\\s+не\\s+змінюй', 'нічого\\s+не\\s+змінюй',
  'do\\s+not\\s+change\\s+the\\s+code', "don['’]t\\s+modify\\s+the\\s+code", 'do\\s+not\\s+touch\\s+any\\s+code', 'do\\s+not\\s+change\\s+anything', 'no\\s+code\\s+changes',
];
// after the phrase: the end of the sentence or line, a punctuation mark, or "только/просто/лише/тільки/only/just"
const BAN_RE = new RegExp(`(?<!\\p{L})(?:${BAN_PHRASES.join('|')})(?=\\s*(?:$|\\n|[.,;:!?)\\u2014\\u2013]|(?:только|просто|лише|тільки|only|just)(?!\\p{L})))`, 'iu');
const BAN_EXCEPT = /кроме|крім|except|other than/iu;

const TEXT = {
  Russian: (h) => (h.unit === 'page'
    ? `Объём больше заданного: ${h.path}: около ${h.value} строк на листе при странице в ${PAGE_LINES}.`
    : `Объём больше заданного: ${h.path}: ${{ words: 'слов', chars: 'знаков', lines: 'строк' }[h.unit]} ${h.value} при пределе ${h.n}.`),
  Ukrainian: (h) => (h.unit === 'page'
    ? `Обсяг більший за заданий: ${h.path}: близько ${h.value} рядків на аркуші при сторінці в ${PAGE_LINES}.`
    : `Обсяг більший за заданий: ${h.path}: ${{ words: 'слів', chars: 'знаків', lines: 'рядків' }[h.unit]} ${h.value} при межі ${h.n}.`),
  English: (h) => (h.unit === 'page'
    ? `The size is over the task: ${h.path}: about ${h.value} lines on the page, a page is ${PAGE_LINES}.`
    : `The size is over the task: ${h.path}: ${h.value} ${h.unit} against the limit of ${h.n}.`),
};

/** Path as the hub compares it: forward slashes, no leading ./ */
function normPath(p) {
  return String(p == null ? '' : p).trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

/** The sentences: pieces between blank lines and after [.!?] plus a space or a line break. A single line break does not split. */
function sentencesOf(text) {
  const out = [];
  for (const para of String(text || '').replace(/\r/g, '').split(/\n\s*\n/)) {
    for (const s of para.split(/(?<=[.!?])\s+/)) {
      const t = s.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

/** The file names of one sentence with their places in it. */
function namesAt(sentence) {
  const out = [];
  for (const m of String(sentence).matchAll(NAME_RE)) {
    out.push({ name: normPath(m[1]), index: m.index, end: m.index + m[1].length });
  }
  return out;
}

function unitOf(str) {
  for (const k of Object.keys(UNIT_RE)) if (UNIT_RE[k].test(str)) return k;
  return null;
}

// the bound words after which a page without a number is not a limit ("до страницы настроек", "up to page titles")
const NO_NUM_BOUNDS = new Set(['до', 'under', 'up to']);

/** One limit from a number and a unit word; a page without a number is one page, unless the bound is "до"/"under"/"up to"; other units need a number. */
function limitOf(numStr, unitStr, bound) {
  const unit = unitOf(unitStr);
  if (!unit) return null;
  let n;
  if (numStr === undefined) {
    if (unit !== 'page') return null;
    if (bound !== undefined && NO_NUM_BOUNDS.has(bound.toLowerCase().replace(/\s+/g, ' '))) return null;
    n = 1;
  } else if (/^\d/.test(numStr)) {
    n = Number(numStr.replace(/[ \u00a0]/g, ''));
  } else {
    if (unit !== 'page') return null;
    n = WORD_NUM[numStr.toLowerCase()];
  }
  if (!Number.isFinite(n) || n < 1) return null;
  return { unit, n };
}

function limitsIn(sentence) {
  const found = new Map();
  for (const m of sentence.matchAll(PREFIX)) {
    const lim = limitOf(m[2], m[3], m[1]);
    if (lim) found.set(`${lim.unit}:${lim.n}`, lim);
  }
  for (const m of sentence.matchAll(POSTFIX)) {
    const lim = limitOf(m[1], m[2], undefined);
    if (lim) found.set(`${lim.unit}:${lim.n}`, lim);
  }
  return [...found.values()];
}

/** The upper limits of the task: [{unit, n, names, scoped}]. Only the upper bound; a scoped limit cannot be checked on the file. */
function parseLimits(taskText) {
  const out = [];
  for (const sentence of sentencesOf(taskText)) {
    const names = [...new Set(namesAt(sentence).map((x) => x.name))];
    const scopeHit = SCOPE_WORDS.test(sentence);
    for (const lim of limitsIn(sentence)) {
      const scoped = scopeHit || (lim.unit === 'chars' && LINE_WORDS.test(sentence)) || (!names.length && REPLY_WORDS.test(sentence));
      out.push({ unit: lim.unit, n: lim.n, names, scoped });
    }
  }
  return out;
}

/** The size of a text in the unit of the limit. */
function measure(text, unit) {
  const t = String(text == null ? '' : text).replace(/\r/g, '').replace(/(?:\n[ \t]*)+$/, '');
  if (!t) return 0;
  if (unit === 'page') return t.split('\n').reduce((s, line) => s + Math.max(1, Math.ceil([...line].length / PAGE_CHARS)), 0);
  if (unit === 'words') return t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  if (unit === 'chars') return [...t.replace(/\n/g, '')].length;
  if (unit === 'lines') return t.split('\n').filter((l) => l.trim() !== '').length;
  return 0;
}

function limitValue(lim) {
  return lim.unit === 'page' ? Math.floor(PAGE_LINES * lim.n * PAGE_SLACK) : lim.n;
}

/** The file a limit is about: the one named in its sentence, or the only changed file; otherwise none (silent). */
function targetOf(lim, files) {
  if (lim.names.length) {
    const want = lim.names.map((x) => x.toLowerCase());
    const hits = files.filter((f) => want.includes(f.path.toLowerCase()) || want.includes(path.basename(f.path).toLowerCase()));
    return hits.length === 1 ? hits[0] : null;
  }
  return files.length === 1 ? files[0] : null;
}

function askText(h) {
  if (h.unit === 'page') {
    const pages = h.n === 1 ? '1 page' : `${h.n} pages`;
    return `${h.path} is longer than the task allows (${pages}): it takes about ${h.value} lines on the page, a page is about ${PAGE_LINES} lines of ${PAGE_CHARS} characters. Shorten the file, keeping what the task asks for, then report.`;
  }
  return `${h.path} is longer than the task allows: ${h.value} ${h.unit}, the limit is ${h.n}. Shorten the file, keeping what the task asks for, then report.`;
}

/** Whether a ban on changing the code is in the task: a full ban, not "except" and not "the code of the tests". */
function codeBan(taskText) {
  try {
    return sentencesOf(taskText).some((s) => BAN_RE.test(s) && !BAN_EXCEPT.test(s));
  } catch {
    return false;
  }
}

/** The names of the files the task asks to write, as lowercase paths and basenames. */
function writeTargets(taskText) {
  const out = new Set();
  try {
    for (const sentence of sentencesOf(taskText)) {
      const names = namesAt(sentence);
      if (!names.length) continue;
      for (const v of sentence.matchAll(WRITE_VERB)) {
        const vs = v.index;
        const ve = v.index + v[0].length;
        for (const nm of names) {
          const gap = nm.index >= ve ? nm.index - ve : nm.end <= vs ? vs - nm.end : 0;
          if (gap > WRITE_GAP) continue;
          out.add(nm.name.toLowerCase());
          out.add(path.basename(nm.name).toLowerCase());
        }
      }
    }
  } catch {
    // no names: nothing is written by name
  }
  return out;
}

/**
 * The size checks of one run. askBack(edits): the text that sends the agent back once, or ''.
 * report(edits, language): one line for the report, or ''.
 */
function createTextLimits({ workspace, taskText }) {
  let asked = false;

  /** The changed text files of the run that can be read: [{path, text}]. */
  function candidates(edits) {
    const root = workspace.root();
    const seen = new Set();
    const out = [];
    for (const e of Array.isArray(edits) ? edits : []) {
      const p = normPath(e && e.path);
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (!TEXT_FILE.test(p) || isTestPath(p) || isTmpTest(p)) continue;
      if (path.isAbsolute(p) || p.split('/').includes('..')) continue;
      let text;
      try {
        const abs = path.join(root, p);
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      out.push({ path: p, text });
    }
    return out;
  }

  /** The first limit that the file breaks: {path, unit, n, value, limit}, or null. */
  function exceeding(edits) {
    const files = candidates(edits);
    if (!files.length) return null;
    for (const lim of parseLimits(taskText())) {
      if (lim.scoped) continue;
      const target = targetOf(lim, files);
      if (!target) continue;
      const value = measure(target.text, lim.unit);
      const limit = limitValue(lim);
      if (value > limit) return { path: target.path, unit: lim.unit, n: lim.n, value, limit };
    }
    return null;
  }

  function askBack(edits) {
    try {
      if (asked) return '';
      const hit = exceeding(edits);
      if (!hit) return '';
      asked = true;
      return askText(hit);
    } catch {
      return '';
    }
  }

  function report(edits, language) {
    try {
      const hit = exceeding(edits);
      if (!hit) return '';
      const t = TEXT[language] || TEXT.English;
      return t(hit);
    } catch {
      return '';
    }
  }

  return { askBack, report };
}

/**
 * The check of the audit is not a fair reason to send the agent back, or to report "not done", when the task bans
 * changes to the code and the point is about a file the task does not write and this run did not change.
 * Returns (item) => boolean. Never throws.
 */
function createExempt({ taskText, edits }) {
  return (item) => {
    try {
      if (!item || item.status !== 'violated') return false;
      const code = normPath(item.code_file);
      if (!code) return false;
      const text = taskText();
      if (!codeBan(text)) return false;
      const targets = writeTargets(text);
      if (targets.has(code.toLowerCase()) || targets.has(path.basename(code).toLowerCase())) return false;
      const list = edits();
      const editPaths = new Set((Array.isArray(list) ? list : []).map((e) => normPath(e && e.path)));
      if (editPaths.has(code)) return false;
      if (audit.isReportRule(item)) return false;
      return true;
    } catch {
      return false;
    }
  };
}

module.exports = { parseLimits, measure, createTextLimits, codeBan, writeTargets, createExempt };
