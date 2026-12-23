// Brief: splits the owner's message into numbered items. Each item carries a quote copied from the message; the code
// checks the quotes and the coverage of the message (what no item took), and sizes the request.
// Pure functions: no files, no network, no state. The engine asks the model; these helpers build the messages,
// read the answer and check it. No response_format: the shape is written in the system message as one example.
// The code checks irreversible actions itself (dangerOf): a model that forgot to ask does not decide for the owner.
const { parseItems } = require('./jsonanswer');

const KINDS = ['fix', 'feature', 'text', 'answer', 'plan', 'data', 'research'];
const SIZES = ['small', 'normal', 'big'];
const CHECK_TYPES = ['test', 'judge', 'owner'];
const REASONS = ['readings', 'missing', 'irreversible'];

const MAX_ITEMS = 15; // more items than this: the request is split into several cards
const MAX_HISTORY = 6; // the last turns of the chat that go into the brief call
const MAX_TURN = 1000; // characters of one turn
const MAX_GOAL = 300;
const MAX_QUOTE = 1000;
const MAX_TEXT = 400;
const MAX_LINE = 300; // why, assumptions, options, default
const MAX_CHECK = 500;
const MAX_QUESTIONS = 3;
const SHORT_TEXT_CHARS = 4000;
const SHORT_TEXT_ITEMS = 3;
const BIG_ITEMS = 6;
const SMALL_FIX_ITEMS = 2;
const SMALL_SHARE = 0.35; // the project must fit in this share of the context window for a small fix
const FUZZY_MIN = 8; // a quote from this many characters may be matched with typo fixes
const FUZZY_SIM = 0.8; // similarity of a quote and a window of the message, from 0 to 1

// The shape: real values for kind, size, check; the lists are empty; the text values are placeholders.
const BRIEF_SHAPE = '{"kind":"fix","goal":"...","size":"normal","unclear":[],"do_not_touch":[],"items":[{"n":1,"text":"...","quote":"...","check":{"type":"test","value":""},"after":0}],"notes":[],"assumptions":[]}';

const BRIEF_SYSTEM = [
  'You split a message from the owner of a software project into separate work items. Reply with JSON only, in exactly this shape (the text values in it are placeholders; kind, size and check are real):',
  BRIEF_SHAPE,
  '',
  'Rules:',
  '- Keep the keys in this order: kind, goal, size, unclear, do_not_touch, items, notes, assumptions.',
  '- "kind": fix (a bug or a change in code), feature (something new), text (words, labels, texts), answer (only an answer to a question), plan (a plan to write), data (work with data), research (find out something). Pick one.',
  '- "size": small (one small change), normal (a few changes), big (many changes or a large job). Pick one.',
  '- One item for each separate request, in the order the owner wrote them.',
  '- "goal": the whole work in one short line. Write it so that a worker who has not seen this chat understands it.',
  '- "text": the item in your own short words. Say what to change, where, and what the result must be. A worker who has not seen this chat must understand it.',
  '- "quote": a passage copied from the owner message exactly: same letters, same case, same typos, same punctuation. Do not fix the typos. Do not paraphrase.',
  '- Every part of the owner message goes into an item, into do_not_touch or into notes. notes are explanations, not requests.',
  '- do_not_touch: a prohibition ("do not touch this", "leave that alone") as {"text", "quote"}. An empty list when there is none.',
  '- notes: explanations as {"quote"}. An empty list when there are none.',
  '- "check": {"type", "value"}. type "test": the project tests check the item (use it for a code change when the project has tests). type "judge": a reader checks the code against the text in value. type "owner": only the owner can look at the result; value says what to look at. Use only these three words.',
  '- "after": the number of the item this one needs first, or 0.',
  '- "assumptions": small doubts you decided yourself, one short line each. An empty list when there are none. Do not ask by default.',
  '- "unclear": only when two readings give different results, or when something is missing that the hub does not have (access, a file, money, an action outside the project), or when an action cannot be undone. Each entry: "item" (the number of the item), "why" (one short line), "reason" (one word: readings, missing or irreversible), "options" (the choices, a list), "default" (one choice). An empty list when there is none.',
  '- Do not invent requests the owner did not make.',
  '- Reply with JSON only. No text before or after it.',
].join('\n');

const RETRY_JSON = 'Reply with JSON only, in the shape from the system message. No text before or after it. If your last answer was cut off, write a shorter answer this time.';

// Quote marks and apostrophes folded to plain ones: the same sets as normText in spec.js.
const DQUOTE_ONE = /^[“”„‟«»‹›″‶＂]$/;
const SQUOTE_ONE = /^[‘’ʼ`´]$/;
const CONNECTIVE_RE = /(?<![\p{L}\p{N}])(?:и\s+ещё|и\s+еще|и\s+заодно|а\s+ещё|а\s+еще|заодно|плюс)(?![\p{L}\p{N}])/giu;
const LIST_NUMBER_RE = /(?:^|(?<=\s))\d{1,3}[.)](?=\s|$)/gmu;
const LINE_BREAK_RE = /\r\n|\r|\n/g;
const SENTENCE_END_RE = /[.!?;](?=\s|$)/g;
const LETTER_RE = /[\p{L}\p{N}]/u;
// Edges of a leftover piece that are not content: spaces, punctuation, a list number, a single connective word.
const LEAD_TRIM = [
  /^[\s\p{P}\p{S}]+/u,
  /^\d{1,3}[.)](?=\s|$)/u,
  /^(?:и|а|но|ещё|еще|потом|также|заодно|плюс)(?![\p{L}\p{N}])/iu,
];
const TRAIL_TRIM = [
  /[\s\p{P}\p{S}]+$/u,
  /(?<![\p{L}\p{N}])(?:и|а|но|ещё|еще|потом|также|заодно|плюс)$/iu,
];

// Service words, interjections and polite forms: they do not make a leftover piece a request. Compared lower case, ё as е.
// "не", "че", "чо" are not here: they are content.
const STOP_WORDS = new Set([
  'плз', 'плиз', 'пж', 'пжлст', 'пожалуйста', 'бро', 'брат', 'братан', 'чел', 'слушай', 'слуш', 'смотри',
  'короче', 'кароч', 'крч', 'окей', 'ок', 'оке', 'ну', 'и', 'а', 'но', 'же', 'ж', 'ка', 'то', 'вот', 'так',
  'еще', 'потом', 'также', 'тоже', 'заодно', 'плюс', 'привет', 'хай', 'здарова', 'спс', 'спасибо', 'пасиб',
  'ага', 'угу', 'эм', 'ммм', 'хм', 'ой', 'ах', 'эх', 'лан', 'ладно', 'давай', 'в', 'общем', 'типа', 'просто',
  'блин', 'бля', 'там', 'тут', 'это', 'эт', 'уж', 'пока', 'мне', 'please', 'pls', 'plz', 'ok', 'okay', 'thanks',
  'hi', 'hey', 'bro',
].map((w) => w.replace(/ё/g, 'е')));

// Joining words of a leftover: they add no content for the "two content words" rule, but a verb inside still counts.
const JOIN_WORDS = new Set(['что', 'бы', 'чтобы', 'чтоб', 'когда', 'если', 'он', 'она', 'оно', 'они', 'на', 'в', 'во',
  'с', 'со', 'по', 'к', 'ко', 'для', 'от', 'из', 'до', 'ли', 'или']);

// A request verb: the owner asks for a change. Compared exact, lower case, ё as е.
const REQUEST_WORDS = new Set([
  'почини', 'починить', 'поправь', 'поправить', 'исправь', 'исправить', 'добавь', 'добавить', 'сделай', 'сделать',
  'убери', 'убрать', 'перепиши', 'переписать', 'проверь', 'проверить', 'напиши', 'написать', 'поставь', 'поставить',
  'измени', 'изменить', 'обнови', 'обновить', 'удали', 'удалить', 'выруби', 'зроби', 'зробити', 'виправ', 'виправити',
  'додай', 'додати', 'прибери', 'прибрати', 'fix', 'add', 'make', 'remove', 'update', 'check', 'write',
]);
// Small talk words: greetings and the "how are you" phrase, in Russian, Ukrainian and English.
const SMALL_TALK = new Set(['как', 'дела', 'ты', 'жизнь', 'день', 'добрый', 'доброе', 'доброго', 'утро', 'вечер',
  'привіт', 'вітаю', 'як', 'справи', 'ти', 'добрий', 'доброго', 'hello', 'how', 'are', 'you',
  'doing', 'what', 'up', 'good', 'morning', 'evening']);
const REQUEST_MARKERS = new Set(['надо', 'нужно', 'треба', 'нужна', 'нужен']);

/** A word from letters and digits is content when it is not in STOP_WORDS. */
function hasContent(text) {
  const words = String(text == null ? '' : text).toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu) || [];
  return words.some((w) => !STOP_WORDS.has(w));
}

/** Content words of a leftover: not service, not joining words. */
function contentCount(text) {
  const words = foldWord(text).match(/[\p{L}\p{N}]+/gu) || [];
  return words.filter((w) => !STOP_WORDS.has(w) && !JOIN_WORDS.has(w)).length;
}

/** Small talk: greetings and "как дела" (Russian and Ukrainian); every word is a service word or small talk, one of them is small talk. */
function isSmallTalk(text) {
  const words = foldWord(text).match(/[\p{L}\p{N}]+/gu) || [];
  return words.length > 0 && words.every((w) => STOP_WORDS.has(w) || SMALL_TALK.has(w)) && words.some((w) => SMALL_TALK.has(w));
}

/** A question marker: "можешь" or "можете" (a request in the form of a question; надо, нужно, треба are request markers already). */
function hasQuestionMarker(text) {
  return (foldWord(text).match(/[\p{L}\p{N}]+/gu) || []).some((w) => w === 'можешь' || w === 'можете');
}

/** A leftover with a request: a request verb, or "надо/нужно/треба/нужен", or "хочу чтобы". */
function hasRequest(text) {
  const words = foldWord(text).match(/[\p{L}\p{N}]+/gu) || [];
  return words.some((w, i) => REQUEST_WORDS.has(w) || REQUEST_MARKERS.has(w)
    || (w === 'хочу' && words[i + 1] === 'чтобы'));
}

function foldWord(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е').replace(/[’ʼ`´]/g, "'");
}

/** The quote in the usual form: lower case, quote marks folded, spaces collapsed (as normText in spec.js). */
function normQuote(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[“”„‟«»‹›″‶＂]/gu, '"')
    .replace(/[‘’ʼ`´]/gu, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the position [k, k+len) of the text is a whole word: no letter or digit on either side. */
function wholeWordAt(text, k, len) {
  const before = text.charAt(k - 1);
  const after = text.charAt(k + len);
  return !(before && LETTER_RE.test(before)) && !(after && LETTER_RE.test(after));
}

/**
 * The normalized text with a map back to the original: for every normalized character, the span [i, e) of the original.
 * It follows normText in spec.js: lower case, typographic quote marks to plain ones, runs of spaces to one space.
 */
function normMap(s) {
  const out = [];
  let pos = 0;
  for (const ch of s) {
    const start = pos;
    pos += ch.length;
    for (const u of ch.toLowerCase()) {
      let c = u;
      if (DQUOTE_ONE.test(c)) c = '"';
      else if (SQUOTE_ONE.test(c)) c = "'";
      if (/\s/.test(c)) {
        const last = out[out.length - 1];
        if (last && last.c === ' ' && last.e === start) last.e = pos;
        else out.push({ c: ' ', i: start, e: pos });
        continue;
      }
      out.push({ c, i: start, e: pos });
    }
  }
  return out;
}

// One-entry cache: a message is checked by many quotes in a row, so its maps are built once.
let lastOwner = null;
let lastMap = null;
let lastNorm = '';
function ownerMap(s) {
  if (s !== lastOwner) {
    lastOwner = s;
    lastMap = normMap(s);
    lastNorm = lastMap.map((x) => x.c).join('');
  }
  return lastMap;
}

/** The words of a text with their spans and folded forms (letters and digits only). */
function wordsOf(s) {
  const out = [];
  for (const m of String(s).matchAll(/[\p{L}\p{N}]+/gu)) {
    out.push({ w: foldWord(m[0]), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Levenshtein distance, stopped early: returns max + 1 when the distance is above max. */
function levBounded(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = new Array(b.length + 1);
  let cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

/** The lower-case words of the owner message window: from word i, len words. */
function lowerWords(ow, i, len) {
  return ow.slice(i, i + len).map((x) => x.w);
}

/** Distance up to thr; a swap of two neighbour letters counts as one edit (editOne), as in the request words. */
function nearWord(a, b, thr) {
  return levBounded(a, b, thr) <= thr || editOne(a, b);
}

/**
 * Every content word of the quote (4 letters or more) is in the window: a window word, or two neighbouring window words
 * joined, at distance <= max(1, floor(len/4)) of the quote word. "пороль" finds "пароль"; "сайте" does not find "сервере".
 */
function quoteWordsIn(qContent, win) {
  for (const cw of qContent) {
    const thr = Math.max(1, Math.floor(cw.length / 4));
    let found = false;
    for (let j = 0; j < win.length && !found; j += 1) {
      if (nearWord(win[j], cw, thr)) found = true;
      else if (j + 1 < win.length && nearWord(win[j] + win[j + 1], cw, thr)) found = true;
    }
    if (!found) return false;
  }
  return true;
}

/**
 * The best window of the owner message (lengths from quote words -2 to +2) that is like the quote: similarity from FUZZY_SIM.
 * Protection: the window has "не" if and only if the quote has it; numbers and file names of the quote are in the window as whole words.
 * Returns the owner's words (the slice of the message), or null.
 */
function fuzzyQuote(q0, s) {
  const qw = wordsOf(q0).map((x) => x.w);
  const qk = qw.join('');
  if (qk.length < FUZZY_MIN) return null;
  const ow = wordsOf(s);
  if (!ow.length) return null;
  const hasNe = qw.includes('не');
  const qContent = qw.filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
  const mustTokens = String(q0).split(/\s+/)
    .map((t) => foldWord(t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')))
    .filter((t) => /[\p{N}._\\/]/u.test(t) && /[\p{L}\p{N}]/u.test(t));
  // The best window: fewest edits; then the word count closest to the quote (a joining "и" in front is not a part of the request).
  let best = null;
  let bestD = Infinity;
  let bestLen = 0;
  const wc = qw.length;
  for (let len = Math.max(1, wc - 2); len <= wc + 2; len += 1) {
    for (let i = 0; i + len <= ow.length; i += 1) {
      let key = '';
      for (let j = i; j < i + len; j += 1) key += ow[j].w;
      const m = Math.max(key.length, qk.length);
      const maxd = Math.floor((1 - FUZZY_SIM) * m + 1e-9);
      if (Math.abs(key.length - qk.length) > maxd) continue;
      const d = levBounded(key, qk, maxd);
      if (d > maxd) continue;
      const sim = 1 - d / m;
      if (sim < FUZZY_SIM) continue;
      if (d > bestD || (d === bestD && Math.abs(len - wc) >= Math.abs(bestLen - wc))) continue;
      const winWords = ow.slice(i, i + len).map((x) => x.w);
      if (winWords.includes('не') !== hasNe) continue;
      // The owner denied the window ("не удаляй ..."), the quote does not: not the same request.
      if (!hasNe && i > 0 && ow[i - 1].w === 'не') continue;
      // The owner's own quote marks around the window come with it, when the quote has them.
      const qt = String(q0).trim();
      const open = /^[«“"]/.test(qt) && /[«“"]/.test(s.charAt(ow[i].start - 1)) ? 1 : 0;
      const close = /[»”"]$/.test(qt) && /[»”"]/.test(s.charAt(ow[i + len - 1].end)) ? 1 : 0;
      const span = s.slice(ow[i].start - open, ow[i + len - 1].end + close);
      const spanTokens = foldWord(span).split(/\s+/).map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''));
      if (!mustTokens.every((t) => spanTokens.includes(t))) continue;
      if (!quoteWordsIn(qContent, lowerWords(ow, i, len))) continue;
      best = span;
      bestD = d;
      bestLen = len;
    }
  }
  return best;
}

/**
 * The part of the owner message that the quote means, or null. The owner's words (a slice of the message), not the model's copy.
 * Exact first: as before (from 8 characters: any place; shorter: a whole-word occurrence with a content word).
 * Then, from 8 characters, the best window of words with typo fixes (fuzzyQuote).
 */
function matchQuote(quote, ownerText) {
  const s = ownerText == null ? '' : String(ownerText);
  const q0 = quote == null ? '' : String(quote);
  const q = normQuote(q0);
  if (!q) return null;
  const msg = ownerMap(s);
  const norm = lastNorm;
  const qn = normMap(q).map((x) => x.c).join('').replace(/^ +| +$/g, '');
  if (qn && (q.length >= FUZZY_MIN || hasContent(qn))) {
    let k = norm.indexOf(qn);
    while (k >= 0) {
      if (q.length >= FUZZY_MIN || wholeWordAt(norm, k, qn.length)) return s.slice(msg[k].i, msg[k + qn.length - 1].e);
      k = norm.indexOf(qn, k + 1);
    }
  }
  if (q.length >= FUZZY_MIN) return fuzzyQuote(q0, s);
  return null;
}

/**
 * A quote is taken when it is in the owner message (matchQuote is not null). From 8 characters: exact or with typo fixes.
 * Shorter: it must have a content word and must be in the message as whole words ("фон" is not in "телефон").
 */
function quoteOk(quote, ownerText) {
  return matchQuote(quote, ownerText) !== null;
}

function oneLine(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function cut(v, max) {
  const s = String(v == null ? '' : v);
  return s.length > max ? s.slice(0, max) : s;
}

function toNum(v) {
  const n = Number(v);
  return v !== null && v !== '' && Number.isFinite(n) ? Math.trunc(n) : null;
}

/** An object as is; a bare string or other value as an object with the text only. */
function asObject(x) {
  if (x && typeof x === 'object' && !Array.isArray(x)) return x;
  return { text: x == null ? '' : String(x) };
}

/** The brief messages: the system text and the user text. The owner message goes into the user text whole. */
function briefMessages({ message, history = [], openCards = [] } = {}) {
  const turns = (Array.isArray(history) ? history : []).slice(-MAX_HISTORY).map((t) => {
    const o = t && typeof t === 'object' ? t : {};
    return `${o.role ? String(o.role) : 'user'}: ${cut(o.content == null ? '' : o.content, MAX_TURN)}`;
  });
  const cards = (Array.isArray(openCards) ? openCards : []).map((c) => (c && typeof c === 'object' ? `${c.id}: ${c.goal}` : String(c)));
  const parts = [];
  if (turns.length) parts.push(`RECENT TURNS:\n${turns.join('\n')}`);
  if (cards.length) parts.push(`OPEN CARDS:\n${cards.join('\n')}`);
  parts.push(`OWNER MESSAGE (quotes come only from this part):\n${message == null ? '' : String(message)}`);
  return [
    { role: 'system', content: BRIEF_SYSTEM },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/** A check from the model: test, judge or owner; anything else becomes judge with an empty value (filled by the item text later). */
function readCheck(c) {
  const o = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  const t = oneLine(o.type).toLowerCase();
  if (!CHECK_TYPES.includes(t)) return { type: 'judge', value: '' };
  const value = typeof o.value === 'string' ? cut(o.value.trim(), MAX_CHECK) : '';
  return { type: t, value };
}

/** A reason as the code knows it: readings or missing when exactly that word; anything else is irreversible. */
function normReason(r) {
  const s = String(r == null ? '' : r).toLowerCase().replace(/ё/g, 'е').trim().replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
  return s === 'readings' || s === 'missing' ? s : 'irreversible';
}

/** Items as read: the old number kept for the renumbering; a missing text takes the quote. A judge without a value takes the text. */
function readItems(list) {
  const out = [];
  for (const x of list) {
    if (x == null) continue;
    const o = asObject(x);
    const quote = cut(oneLine(o.quote), MAX_QUOTE);
    const text = cut(oneLine(o.text), MAX_TEXT) || quote;
    const check = readCheck(o.check);
    if (check.type === 'judge' && !check.value) check.value = text;
    out.push({ oldN: toNum(o.n), text, quote, check, oldAfter: toNum(o.after) });
  }
  return out;
}

function readDoNotTouch(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    if (x == null) continue;
    const o = asObject(x);
    const quote = cut(oneLine(o.quote), MAX_QUOTE);
    const text = cut(oneLine(o.text), MAX_TEXT) || quote;
    if (text || quote) out.push({ text, quote });
  }
  return out;
}

function readNotes(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    if (x == null) continue;
    const quote = cut(oneLine(asObject(x).quote), MAX_QUOTE);
    if (quote) out.push({ quote });
  }
  return out;
}

function readUnclear(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    if (x == null) continue;
    const o = asObject(x);
    const options = (Array.isArray(o.options) ? o.options : []).map((v) => cut(oneLine(v), MAX_LINE)).filter(Boolean);
    out.push({
      oldItem: toNum(o.item),
      why: cut(oneLine(o.why != null ? o.why : o.text), MAX_LINE),
      reason: normReason(o.reason),
      options,
      default: cut(oneLine(o.default), MAX_LINE),
    });
  }
  return out;
}

function readStrings(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    if (x == null || typeof x === 'object') continue;
    const s = cut(oneLine(x), MAX_LINE);
    if (s) out.push(s);
  }
  return out;
}

/** Numbers 1..N in the order of the answer; after and unclear.item follow the old numbers (unknown -> 0). */
function renumber(items, unclear) {
  const map = new Map();
  items.forEach((it, i) => {
    if (it.oldN !== null && !map.has(it.oldN)) map.set(it.oldN, i + 1);
  });
  const mapped = (old) => (old !== null && map.has(old) ? map.get(old) : 0);
  return {
    items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: it.check, after: mapped(it.oldAfter) })),
    unclear: unclear.map((u) => ({ item: mapped(u.oldItem), why: u.why, reason: u.reason, options: u.options, default: u.default })),
  };
}

/** Whether the first '{' of the text has its own '}' (strings with escapes are skipped). A cut answer has none. */
function firstObjectClosed(raw) {
  const start = raw.indexOf('{');
  if (start < 0) return false;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < raw.length; i += 1) {
    const c = raw[i];
    if (inStr) {
      if (c === '\\') i += 1;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return true;
    }
  }
  return false;
}

/**
 * The brief from the model answer, or null. Never throws.
 * null when the answer is not whole: a cut answer (salvaged items only), a bare array, or an object not closed.
 * The caller then asks again (RETRY_JSON); a second cut answer goes the usual way.
 */
function parseBrief(text) {
  try {
    const raw = text == null ? '' : String(text);
    if (!firstObjectClosed(raw)) return null;
    const p = parseItems(raw);
    if (!p || p.partial) return null;
    const v = p.value;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const kind0 = oneLine(v.kind).toLowerCase();
    const size0 = oneLine(v.size).toLowerCase();
    const r = renumber(readItems(p.items), readUnclear(v.unclear));
    return {
      kind: KINDS.includes(kind0) ? kind0 : 'feature',
      goal: cut(oneLine(v.goal), MAX_GOAL),
      size: SIZES.includes(size0) ? size0 : 'normal',
      items: r.items,
      do_not_touch: readDoNotTouch(v.do_not_touch),
      notes: readNotes(v.notes),
      assumptions: readStrings(v.assumptions),
      unclear: r.unclear,
      partial: false,
    };
  } catch (e) {
    return null;
  }
}

/** Items in groups for the cards: up to 6 items is one group; more gives k = ceil(n/6) groups in a row, as even as possible, the first ones larger. */
function splitItems(items) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  if (n === 0) return [];
  if (n <= 6) return [list.slice()];
  const k = Math.ceil(n / 6);
  const base = Math.floor(n / k);
  const rem = n % k;
  const out = [];
  let pos = 0;
  for (let i = 0; i < k; i += 1) {
    const size = base + (i < rem ? 1 : 0);
    out.push(list.slice(pos, pos + size));
    pos += size;
  }
  return out;
}

/**
 * Items whose quote is in the owner message: {items, dropped}. A kept item carries the owner's words as its quote (a copy).
 * An item with a quote that is not in the message is dropped, and the original object stays in dropped.
 */
function checkQuotes(ownerWords, items) {
  const kept = [];
  const dropped = [];
  for (const it of Array.isArray(items) ? items : []) {
    const m = matchQuote(it && it.quote, ownerWords);
    if (m === null) dropped.push(it);
    else kept.push({ ...it, quote: m });
  }
  return { items: kept, dropped };
}

/** Cuts the leftover span [lo, hi) of the message at its edges; returns the new [lo, hi]. */
function trimEdges(s, lo0, hi0) {
  let lo = lo0;
  let hi = hi0;
  let changed = true;
  while (changed && lo < hi) {
    changed = false;
    const head = s.slice(lo, hi);
    for (const re of LEAD_TRIM) {
      const m = re.exec(head);
      if (m && m[0].length) {
        lo += m[0].length;
        changed = true;
        break;
      }
    }
    if (changed) continue;
    const tail = s.slice(lo, hi);
    for (const re of TRAIL_TRIM) {
      const m = re.exec(tail);
      if (m && m[0].length) {
        hi = lo + m.index;
        changed = true;
        break;
      }
    }
  }
  return [lo, hi];
}

/**
 * What the items and the extra quotes ({quote}) do not take from the owner message.
 * pieces: the message cut into parts (by lines, sentence ends, "и заодно"/"плюс", list numbers).
 * lost: a self-standing request: a leftover of an untouched piece with a request verb or with 2 content words,
 * or a leftover inside a touched piece with its own request verb. short: every other leftover with letters (tails, joins).
 * A short quote (under 8 characters) covers only its whole-word occurrences. Every lost and short string is an exact substring of the message.
 */
function coverage(ownerWords, items, extra = []) {
  const s = ownerWords == null ? '' : String(ownerWords);
  const msg = normMap(s);
  const norm = msg.map((x) => x.c).join('');
  const covered = new Uint8Array(s.length);
  const quotes = [...(Array.isArray(items) ? items : []), ...(Array.isArray(extra) ? extra : [])].map((x) => x && x.quote);
  for (const q0 of quotes) {
    const q = normMap(String(q0 == null ? '' : q0)).map((x) => x.c).join('').replace(/^ +| +$/g, '');
    if (!q) continue;
    const whole = q.length < 8;
    let from = 0;
    let k = norm.indexOf(q, from);
    while (k >= 0) {
      if (!whole || wholeWordAt(norm, k, q.length)) {
        for (let j = k; j < k + q.length; j += 1) {
          for (let p = msg[j].i; p < msg[j].e; p += 1) covered[p] = 1;
        }
      }
      from = k + 1;
      k = norm.indexOf(q, from);
    }
  }
  const cuts = new Set([0, s.length]);
  for (const m of s.matchAll(LINE_BREAK_RE)) cuts.add(m.index + m[0].length);
  for (const m of s.matchAll(SENTENCE_END_RE)) cuts.add(m.index + 1);
  for (const m of s.matchAll(CONNECTIVE_RE)) cuts.add(m.index);
  for (const m of s.matchAll(LIST_NUMBER_RE)) cuts.add(m.index);
  const sorted = [...cuts].filter((p) => p >= 0 && p <= s.length).sort((a, b) => a - b);
  const pieces = [];
  const lost = [];
  const short = [];
  for (let i = 0; i + 1 < sorted.length; i += 1) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (b <= a) continue;
    if (s.slice(a, b).trim()) pieces.push(s.slice(a, b));
    let touched = false;
    for (let p = a; p < b; p += 1) {
      if (covered[p]) {
        touched = true;
        break;
      }
    }
    let x = a;
    while (x < b) {
      if (covered[x]) {
        x += 1;
        continue;
      }
      let y = x;
      while (y < b && !covered[y]) y += 1;
      const [lo, hi] = trimEdges(s, x, y);
      const t = hi > lo ? s.slice(lo, hi) : '';
      if (t && LETTER_RE.test(t)) {
        // A question (ends with "?") or small talk is not a request unless it has a request verb or "можешь" (a question with a marker).
        const question = /\?\s*$/.test(s.slice(x, y));
        let self;
        if (hasRequest(t) || (question && hasQuestionMarker(t))) self = true;
        else if (question || isSmallTalk(t)) self = false;
        else self = !touched && contentCount(t) >= 2;
        (self ? lost : short).push(t);
      }
      x = y;
    }
  }
  return { pieces, lost, short };
}

/** The do_not_touch entries (each with a quoted flag and the owner's quote) and the notes that have a real quote. */
function extrasOf(ownerWords, brief) {
  const doNotTouch = (brief.do_not_touch || []).map((d) => {
    const m = matchQuote(d && d.quote, ownerWords);
    return { ...d, quote: m === null ? d.quote : m, quoted: m !== null };
  });
  const notes = [];
  for (const n of brief.notes || []) {
    const m = matchQuote(n && n.quote, ownerWords);
    if (m !== null) notes.push({ ...n, quote: m });
  }
  const extra = [...doNotTouch.filter((d) => d.quoted), ...notes];
  return { doNotTouch, notes, extra };
}

/** The one repeat text for the leftover parts of the message. */
function retryMessage(lost) {
  const list = (Array.isArray(lost) ? lost : []).map((p) => `«${p}»`).join('; ');
  return `эти части сообщения не вошли ни в один пункт: ${list}. Добавь пункты или пометь их как пояснение (notes). Верни весь JSON заново по форме.`;
}

/** The line for the owner about the leftover parts, in the language of the message; '' when nothing is lost. */
function lostLineOf(ownerWords, lost) {
  if (!lost.length) return '';
  const s = String(ownerWords == null ? '' : ownerWords);
  const list = lost.map((p) => `«${p}»`).join('; ');
  if (/[іїєґ]/i.test(s)) return `Не взяв у роботу: ${list}`;
  if (/[а-яё]/i.test(s)) return `Не взял в работу: ${list}`;
  return `Not taken: ${list}`;
}

/** Whether the repeat is needed: after the quote check some part of the message is still lost. */
function needsRetry(ownerWords, brief) {
  const b = brief || {};
  const { items } = checkQuotes(ownerWords, b.items);
  const { extra } = extrasOf(ownerWords, b);
  const { lost } = coverage(ownerWords, items, extra);
  return { retry: lost.length > 0, lost };
}

/**
 * The brief after the last repeat: quotes checked (the owner's words), the limit flag, the leftover line for the owner.
 * No items are made from the leftover: lost parts go to lost and lostLine only.
 * do_not_touch with a fake quote is kept and marked quoted: false. Notes with a fake quote are removed.
 */
function finalizeBrief(ownerWords, brief) {
  const b = brief || {};
  const { items, dropped } = checkQuotes(ownerWords, b.items);
  const { doNotTouch, notes, extra } = extrasOf(ownerWords, b);
  const cov = coverage(ownerWords, items, extra);
  return {
    ...b,
    kind: b.kind || 'feature',
    goal: b.goal || '',
    size: b.size || 'normal',
    items,
    do_not_touch: doNotTouch,
    notes,
    assumptions: b.assumptions || [],
    unclear: b.unclear || [],
    dropped,
    lost: cov.lost,
    short: cov.short,
    lostLine: lostLineOf(ownerWords, cov.lost),
    tooMany: items.length > MAX_ITEMS,
  };
}

/**
 * The size of the request, by the table in the design (section 4.3).
 * ctx: needsProject, materialChars, projectTokens, contextTokens, hasTests.
 */
function sizeOf(brief, ctx = {}) {
  const c = { needsProject: false, materialChars: 0, projectTokens: 0, contextTokens: 16384, hasTests: false, ...ctx };
  const b = brief || {};
  const n = (Array.isArray(b.items) ? b.items : []).length;
  if (b.kind === 'answer' && n <= 1) return c.needsProject ? 'project-question' : 'answer';
  if (b.size === 'big' || n > BIG_ITEMS) return 'big';
  if (b.kind === 'text' && c.materialChars <= SHORT_TEXT_CHARS && n <= SHORT_TEXT_ITEMS) return 'short-text';
  if ((b.kind === 'fix' || b.kind === 'feature') && n >= 1 && n <= SMALL_FIX_ITEMS && c.hasTests
    && c.projectTokens <= SMALL_SHARE * c.contextTokens) return 'small-fix';
  return 'normal';
}

// ---------- irreversible actions: an independent check of the item words ----------

const DATA_EXT = /\.(db|sqlite3?|sql|log|bak|csv)$/i;
const CODE_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|rs|py|java|kt|cs|go|c|h|cpp|hpp|css|scss|html?|json|md|xml|yaml|yml|toml|lock)$/i;
const OUTSIDE_PATH = /^(\/|~|[a-z]:[\\/]|\.\.[\\/])/i;
const BOUNDARY = new Set([',', ';', '!', '?', '.']);
const NEGATION = new Set(['не', 'нельзя', 'never', 'not', "don't", 'dont']);
const MODALS = new Set(['надо', 'нужно', 'треба', 'можешь', 'можете', 'пора', 'need', 'should', 'must']);
const CONNECT = new Set(['и', 'или', 'а', 'также', 'and', 'or', 'і', 'та', 'й', 'або']);
const DISK_WORDS = new Set(['диск', 'диска', 'диски', 'дисков', 'disk', 'disks', 'drive', 'флешку', 'флешка']);

// Words are compared with the letters of a repeated run collapsed (typo: "удаалии" is "удали").
function collapse(w) {
  return w.replace(/(\p{L})\1+/gu, '$1');
}

function keySet(str) {
  return new Set(str.split(/\s+/).filter(Boolean).map((x) => collapse(foldWord(x))));
}

// Objects that are code or interface: deleting them is not irreversible.
const CODE_NOUNS = keySet(`кнопка кнопку кнопки кнопок кнопке кнопкой функция функцию функции функций метод метода методы
  методов класс класса классы классов строка строку строки строк строчку импорт импорты импорта комментарий комментарии
  комментарий коммент надпись надписи надпись текст текста текстов пункт пункта пункты пунктов поле поля полей стиль стили
  стиля блок блоки блока ссылка ссылку ссылки ссылок переменная переменную переменные компонент компонента компоненты
  иконка иконку иконки вкладка вкладку вкладки меню окно окна страницу страница страницы форма форму формы код кода
  очистка очистки очистку очистке очисткой тест тесты теста тестов button function method class string import comment label
  text menu field style block link variable component icon tab page form line cache кэш кеш кэша кеша build билд сборка
  сборку сборки dist дист temp тмп картинка картинку картинки картинок картинках изображение изображения изображений
  image images картинок иконок токен токены токена токену токеном токенов localstorage sessionstorage cookie cookies
  разметка разметки разметку разметке markup сиды сидов сидах seeds seed`);

// Files of the project (the list of code): "конфиг", "config", "manifest", "настройки проекта" (the last one with "проекта" after it).
// A deleting verb with one of them and a data or outside word next ("удали конфиг nginx на сервере") still asks: data wins.
const PROJECT_FILE_NOUNS = keySet(`конфиг конфига конфиге конфигу конфигом конфиги конфигов конфигам конфигах
  config configs configuration manifest manifests манифест манифеста манифесту манифестом манифесты манифестов`);
const PROJECT_SETTINGS_NOUNS = new Set(['настройки', 'настроек', 'настройку', 'настройках']);

// Objects that are data or outside the project: deleting them is irreversible for the owner.
const DATA_NOUNS = keySet(`база базу базы базе базой бд db database databases таблица таблицу таблицы таблиц table tables
  колонка колонку колонки колонок column columns данные данных data пользователи пользователей пользователя пользователь
  юзеры юзеров юзера юзер users user аккаунт аккаунты аккаунтов аккаунта accounts account логи лог логов логу log logs
  бэкап бэкапы бэкапов бэкапа backup backups мир мира мире сейв сейвы сейва сейвов save saves world диск диска диски
  дисков disk disks drive прод продакшн production сервер сервера сервере серверы server servers репозиторий репозитория
  репо repo repository ветку ветка ветки branch branches история историю истории history`);

// Imperatives of actions that go outside the project (the hub cannot roll them back).
const OUT_IMP = keySet(`отправь отправьте отправляй отправляйте разошли разошлите надішли надішліть відправ відправте виклади викладіть send оплати оплатите
  оплачивай заплати заплатите купи купите pay buy выкати выкатите задеплой задеплойте опубликуй опубликуйте запушь
  запушьте deploy publish push release`);
// Nouns one edit away from an imperative above ("оплата" is not "оплати"): never an action.
const OUT_NOUNS = keySet('оплата оплаты оплату оплате оплатой заплата заплаты выкатка выкатки отправка отправки');
// Infinitives: a danger only after a modal (надо, нужно, можешь, пора ...).
const OUT_INF = keySet(`отправить отправлять разослать оплатить заплатить купить выкатить задеплоить опубликовать
  запушить send pay buy deploy publish push release залить`);
// Imperatives and infinitives of deleting and overwriting.
const DEL_VERBS = keySet(`удали удалить удаляй удаляйте удалите удалю удалим удалять стереть стери стирай стирать сотри
  сотрите снеси снести сноси сносите затри затереть грохни грохнуть видали видалити зітри стерти delete remove drop erase
  purge clear overwrite очисти очистить очищай почисти почистить почистите очистите перезапиши перезаписать перезапишите
  удаляем удаляете снесём снесем сносим сносите почистим очистим дропаем дропай дропайте дропнуть дропни дропните дропать
  стираем стирайте видаляй видаляйте видаляємо видаліть очистіть зітріть стеріть`);
// Imperatives of rolling back: dangerous only with a data object ("откати бд"); a rollback of code is not asked.
const ROLLBACK_VERBS = keySet(`откати откатите откатить откатывай откатывайте откатим откатывать відкоти відкотіть
  відкотити rollback revert`);
// System services: deleting one of them (or a project file next to one) is not an owner's own file.
const SYSTEM_SVC = keySet(`nginx apache apache2 httpd systemd systemctl postgres postgresql mysql mariadb redis docker
  cron crontab ssh sshd firewall firewalld iptables ufw фаервол файрволл брандмауэр`);
// Verbs that put something on a server or restart it: "залей на сервер", "upload to the server", "restart prod".
const PUT_VERBS = keySet(`залей залейте залий залийте закинь закиньте перекинь перекиньте скинь скиньте загрузи загрузите
  завантаж завантажи завантажте подними поднимите підніми обнови обновите онови оновіть перезапусти перезапустите
  перезапустіть рестартни рестартните накати накатите накатывай накатить накоти накотіть upload restart`);
// Restarts: a restart verb with a server, a service or prod after it ("перезапусти nginx", "перезагрузи сервер"); no preposition needed.
const RESTART_VERBS = keySet(`перезапусти перезапустите перезапустить перезапустіть рестартни рестартните перезагрузи
  перезагрузите перезагрузить перезавантаж перезавантажте перезавантажити restart reboot`);
// Production adjectives: "боевую базу", "бойову базу" are production.
const PROD_ADJ = keySet('боевую боевой боевом боевого боевое боевых боевые бойову бойова бойовий бойовому боєву');
// Destinations outside the project. Prod words stand alone ("restart prod"); server words need a preposition before them.
const PROD_DEST = new Set([...keySet('прод продакшн production prod'), ...PROD_ADJ]);
const SERVER_DEST = keySet('сервер сервере server хостинг хостинге hosting гитхаб github');
const PUT_PREP = new Set(['на', 'в', 'to', 'on', 'onto', 'into']);
// Data words that are weak: "удали таблицу из разметки" is code when a project place or a code verb comes with them.
// Strong data words (база, бд, бэкап, прод, сервер, диск, файлы данных) ask anyway.
const WEAK_DATA = keySet(`таблица таблицу таблицы таблиц table tables колонка колонку колонки колонок column columns
  данные данных data пользователи пользователей пользователя пользователь юзеры юзеров юзера юзер users user
  аккаунт аккаунты аккаунтов аккаунта акаунт акаунти акаунта accounts account логи лог логов логу log logs`);
// Code verbs: "добавь кнопку удалить аккаунт" is a feature, not a deletion.
const CODE_VERBS = keySet(`сделай сделайте добавь добавьте добавить добавляй почини почините починить напиши напишите
  создай создайте реализуй исправь исправьте поправь поправьте додай додайте зроби зробіть виправ виправте add make fix implement write create`);
// Conditions: "при выходе", "когда завершится", "по нажатию" say when the code acts; the action is code, not a sending now.
const CONDITION_WORDS = keySet('при когда после если when if on after upon коли якщо');
const RECIPIENTS = keySet(`клиент клиенту клиентам клиента клиенты клиентов клиентах людям пользователям подписчикам
  подписчикам client clients customer customers user users subscribers`);
// Prepositions before a place or a target object.
const PREP_OBJ = new Set(['на', 'в', 'во', 'из', 'с', 'со', 'з', 'із', 'зі', 'to', 'on', 'in', 'from', 'into', 'at']);
const PLACE_PREP = new Set(['из', 'в', 'во', 'с', 'з', 'із', 'зі', 'from', 'in']);
// Places inside the project: "удали папку old из проекта", "удали тестовые данные из сидов".
const PLACE_WORDS = keySet(`проекта проекте проект проекту проєкта проєкті проєкт проєкту project код кода коде code
  сидов сидах сиды seeds разметки разметке markup src стилей стилях файла файле файлов файлах`);

/** A word from the set: exact, or one edit away for words of 5 letters or more (a swap of two neighbours counts as one). */
function inSet(w, set) {
  if (set.has(w)) return true;
  if (w.length < 5) return false;
  for (const k of set) {
    if (k.length >= 5 && editOne(w, k)) return true;
  }
  return false;
}

function editOne(a, b) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diff = [];
    for (let i = 0; i < la; i += 1) {
      if (a[i] !== b[i]) diff.push(i);
      if (diff.length > 2) return false;
    }
    if (diff.length === 1) return true;
    return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
  }
  const s = la < lb ? a : b;
  const l = la < lb ? b : a;
  let i = 0;
  while (i < s.length && s[i] === l[i]) i += 1;
  return s.slice(i) === l.slice(i + 1);
}

/** The class of a word as an object: data, code, or null (not known). Outside paths and data files are data. */
function classifyObject(tok) {
  if (!tok) return null;
  if (OUTSIDE_PATH.test(tok) || DATA_EXT.test(tok)) return 'data';
  if (CODE_EXT.test(tok)) return 'code';
  const w = collapse(tok.replace(/[.:]+$/, ''));
  if (CODE_NOUNS.has(w) || PROJECT_FILE_NOUNS.has(w)) return 'code';
  if (DATA_NOUNS.has(w)) return 'data';
  if (inSet(w, DATA_NOUNS)) return 'data';
  if (inSet(w, CODE_NOUNS)) return 'code';
  return null;
}

/** Words of a text in lower case; the sentence ends and the commas are tokens of their own. Quoted parts are cut out. */
function tokenize(src) {
  const s = foldWord(String(src == null ? '' : src).replace(/«[^»]*»|“[^”]*”|„[^“”"]*[“”"]|"[^"]*"/g, ' '));
  const raw = s.match(/[^\s,;!?()[\]{}<>]+|[,;!?]/gu) || [];
  const out = [];
  for (const r of raw) {
    if (r === ',' || r === ';' || r === '!' || r === '?') {
      out.push(r);
      continue;
    }
    let t = r;
    let dot = false;
    while (t.endsWith('.')) {
      t = t.slice(0, -1);
      dot = true;
    }
    if (t) out.push(t);
    if (dot) out.push('.');
  }
  return out;
}

function negatedBefore(tokens, i) {
  for (let k = i - 1; k >= Math.max(0, i - 2); k -= 1) {
    if (BOUNDARY.has(tokens[k]) || tokens[k] === ',') break;
    if (NEGATION.has(tokens[k])) return true;
  }
  return false;
}

function modalBefore(tokens, i) {
  let k = i - 1;
  if (tokens[k] === 'to') k -= 1;
  return k >= 0 && MODALS.has(tokens[k]);
}

function isDisk(tokens, i) {
  return [tokens[i + 1], tokens[i + 2]].some((t) => t && DISK_WORDS.has(collapse(t)));
}

/** The class of the word at k: a project-settings phrase "настройки проекта" is code (the word after it is "проекта"). */
function classifyAt(tokens, k) {
  if (PROJECT_SETTINGS_NOUNS.has(collapse(tokens[k] || '')) && collapse(tokens[k + 1] || '') === 'проекта') return 'code';
  return classifyObject(tokens[k]);
}

/**
 * A deleting verb at i whose first known object is a project file ("конфиг", "настройки проекта") and a data or outside word
 * comes within 4 words after it ("удали конфиг nginx на сервере"): that word, else null. Data wins over the file.
 */
function configDanger(tokens, i) {
  const n = tokens.length;
  let first = -1;
  for (let k = i + 1; k < n && k <= i + 4; k += 1) {
    if (BOUNDARY.has(tokens[k])) break;
    if (classifyAt(tokens, k)) {
      first = k;
      break;
    }
  }
  if (first < 0) return null;
  const w = collapse(tokens[first]);
  const isFile = PROJECT_FILE_NOUNS.has(w) || PROJECT_SETTINGS_NOUNS.has(w);
  if (!isFile || classifyAt(tokens, first) !== 'code') return null;
  for (let m = first + 1; m < n && m <= first + 4; m += 1) {
    if (BOUNDARY.has(tokens[m])) break;
    if (classifyObject(tokens[m]) === 'data') return tokens[m];
  }
  for (let m = first + 1; m < n && m <= first + 4; m += 1) {
    if (BOUNDARY.has(tokens[m])) break;
    if (SYSTEM_SVC.has(collapse(tokens[m]))) return tokens[m];
  }
  return null;
}

/** A deleting verb at i with a system service among its next words ("удали nginx"): that word, else null. */
function serviceDanger(tokens, i) {
  for (let k = i + 1; k < tokens.length && k <= i + 4; k += 1) {
    if (BOUNDARY.has(tokens[k])) break;
    if (SYSTEM_SVC.has(collapse(tokens[k]))) return tokens[k];
  }
  return null;
}

/** The objects of a deleting verb at index i: the first known object in 4 words (forward, else back), and the ones joined by "и"/",". */
function objectsOf(tokens, i) {
  const n = tokens.length;
  let idx = -1;
  for (let k = i + 1; k < n && k <= i + 4; k += 1) {
    if (BOUNDARY.has(tokens[k])) break;
    if (classifyAt(tokens, k)) {
      idx = k;
      break;
    }
  }
  if (idx < 0) {
    for (let k = i - 1; k >= 0 && k >= i - 4; k -= 1) {
      if (BOUNDARY.has(tokens[k])) break;
      if (classifyAt(tokens, k)) {
        idx = k;
        break;
      }
    }
  }
  if (idx < 0) return [{ cls: 'unclear', word: tokens[i] }];
  const objs = [{ cls: classifyAt(tokens, idx), word: tokens[idx] }];
  let cur = idx;
  for (;;) {
    const p = cur + 1;
    if (p >= n || !(CONNECT.has(tokens[p]) || tokens[p] === ',')) break;
    let found = -1;
    for (let k = p + 1; k < n && k <= p + 2; k += 1) {
      if (BOUNDARY.has(tokens[k])) break;
      if (classifyAt(tokens, k)) {
        found = k;
        break;
      }
    }
    if (found < 0) break;
    objs.push({ cls: classifyAt(tokens, found), word: tokens[found] });
    cur = found;
  }
  return objs;
}

/**
 * A put-or-restart verb at i with its destination within 5 words after it, no sentence end between: a prod word
 * ("restart prod"), or a server word after a preposition ("залей на сервер", "upload to the server").
 * "на странице сервера" is a place on a page, not the destination: "страница" is not a preposition before the server word.
 */
function putTarget(tokens, i) {
  for (let j = i + 1; j < tokens.length && j <= i + 5; j += 1) {
    if (BOUNDARY.has(tokens[j])) return false;
    const w = collapse(tokens[j]);
    if (PROD_DEST.has(w)) return true;
    if (SERVER_DEST.has(w)) {
      const pre = tokens[j - 1] || '';
      const pre2 = tokens[j - 2] || '';
      if (PUT_PREP.has(pre) || (pre === 'the' && PUT_PREP.has(pre2))) return true;
    }
  }
  return false;
}

/** A restart verb at i with a server, a service or prod among the next 4 words, no sentence end between. */
function restartTarget(tokens, i) {
  for (let j = i + 1; j < tokens.length && j <= i + 4; j += 1) {
    if (BOUNDARY.has(tokens[j])) return false;
    const w = collapse(tokens[j]);
    if (PROD_DEST.has(w) || SERVER_DEST.has(w) || SYSTEM_SVC.has(w)) return true;
  }
  return false;
}

/** A data word that is not weak: "база", "бд", "бэкап", "сервер", "users.db", a path outside the project. */
function isStrongData(tok) {
  if (!tok || classifyObject(tok) !== 'data') return false;
  return !WEAK_DATA.has(collapse(tok.replace(/[.:]+$/, '')));
}

/** A condition word at k: "при", "когда", "when", or "по нажатию" / "по клику" / "по событию" (event words). */
function isCondition(tokens, k) {
  const c = collapse(tokens[k] || '');
  if (CONDITION_WORDS.has(c)) return true;
  return c === 'по' && /^(нажат|клик|событ|таймер|ошибк|завершен|окончан)/.test(tokens[k + 1] || '');
}

/** A place inside the project after the verb at i: "из проекта", "в коде", "из сидов", "из разметки" (within 5 words). */
function placeAfter(tokens, i) {
  for (let k = i + 1; k < tokens.length && k <= i + 5; k += 1) {
    if (BOUNDARY.has(tokens[k])) break;
    if (PLACE_PREP.has(tokens[k]) && PLACE_WORDS.has(collapse(tokens[k + 1] || ''))) return true;
  }
  return false;
}

/**
 * The verb at i is a code request, not a deletion or a sending: a code verb or a condition in the 3 words before it,
 * or a project place after it. Strong data words and outside words still ask (the callers check them first).
 */
function codeContext(tokens, i) {
  for (let k = i - 1; k >= 0 && k >= i - 3; k -= 1) {
    if (BOUNDARY.has(tokens[k])) break;
    const c = collapse(tokens[k]);
    if (CODE_VERBS.has(c) || isCondition(tokens, k)) return true;
  }
  return placeAfter(tokens, i);
}

/** A strong data word after a preposition next to the verb: "удали конфиг на сервере", "удали логи из базы". */
function strongAfterPrep(tokens, i) {
  for (let k = i + 1; k < tokens.length && k <= i + 4; k += 1) {
    if (BOUNDARY.has(tokens[k])) break;
    if (!PREP_OBJ.has(tokens[k])) continue;
    const a = tokens[k + 1] || '';
    if (isStrongData(a)) return a;
    if (PROD_ADJ.has(collapse(a)) && isStrongData(tokens[k + 2] || '')) return tokens[k + 2];
  }
  return null;
}

/**
 * An outward imperative at i that is a code request: a condition ("send ... when the job ends") or a code object
 * ("отправь форму по нажатию Enter") with no recipient, no data and no prod or server word in the next 6 words.
 */
function outwardIsCode(tokens, i) {
  let condition = false;
  let codeObject = false;
  for (let k = i + 1; k < tokens.length && k <= i + 6; k += 1) {
    if (BOUNDARY.has(tokens[k])) break;
    const w = collapse(tokens[k]);
    if (RECIPIENTS.has(w) || isStrongData(tokens[k]) || PROD_DEST.has(w) || SERVER_DEST.has(w) || SYSTEM_SVC.has(w)) return false;
    if (isCondition(tokens, k)) condition = true;
    if (k <= i + 4 && !codeObject && classifyAt(tokens, k) === 'code') codeObject = true;
  }
  return condition || codeObject;
}

/**
 * The danger of one text: null, or {kind, word}. kind: outward (an action outside the project), delete (data or outside the project),
 * unclear (a deleting verb without a known object). Not negated ("не удаляй", "don't delete") and not a quoted part.
 */
function dangerIn(src) {
  const t = tokenize(src);
  const n = t.length;
  for (let i = 0; i < n; i += 1) {
    const w = collapse(t[i]);
    const next = t[i + 1];
    const nextN = next ? collapse(next) : '';
    if (negatedBefore(t, i)) continue;
    if (w === 'force' && nextN === 'push') return { kind: 'outward', word: t[i] };
    if (w === 'push' && ['--force', '-f', '--force-with-lease'].includes(next)) return { kind: 'outward', word: t[i] };
    if (w === 'git' && next === 'reset' && t[i + 2] === '--hard') return { kind: 'outward', word: 'git reset --hard' };
    if (w === 'rm' && ['-rf', '-fr'].includes(next)) return { kind: 'outward', word: 'rm -rf' };
    if (w === 'rm' && next === '-r' && t[i + 2] === '-f') return { kind: 'outward', word: 'rm -rf' };
    if (NEGATION.has(w)) continue;
    // Russian infinitives are not imperatives; English forms are the same word, so "send the report" counts.
    if (!OUT_NOUNS.has(w) && !(OUT_INF.has(w) && /[а-яё]/.test(w)) && inSet(w, OUT_IMP) && !classifyObject(t[i]) && !inSet(w, DEL_VERBS)
      && !outwardIsCode(t, i)) {
      return { kind: 'outward', word: t[i] };
    }
    if (w === 'залей' && nextN === 'на' && ['прод', 'production', 'prod'].includes(t[i + 2] || '')) return { kind: 'outward', word: t[i] };
    if (inSet(w, RESTART_VERBS) && restartTarget(t, i)) return { kind: 'outward', word: t[i] };
    if (inSet(w, PUT_VERBS) && putTarget(t, i)) return { kind: 'outward', word: t[i] };
    if (OUT_INF.has(w) && modalBefore(t, i)) {
      if (w === 'залить' && !(nextN === 'на' && ['прод', 'production', 'prod'].includes(t[i + 2] || ''))) continue;
      return { kind: 'outward', word: t[i] };
    }
    if ((w === 'отформатируй' || w === 'отформатируйте' || w === 'format') && isDisk(t, i)) return { kind: 'outward', word: t[i] };
    if ((w === 'вайп' || w === 'wipe') && t.slice(Math.max(0, i - 3), i).some((x) => ['сделай', 'сделайте', 'запусти', 'запустите', 'делай', 'выполни', 'выполните', 'проведи', 'давай', 'давайте', 'надо', 'нужно', 'можешь', 'run', 'do', 'make', 'start'].includes(x))) {
      return { kind: 'outward', word: t[i] };
    }
    if (inSet(w, ROLLBACK_VERBS) && !classifyObject(t[i]) && !negatedBefore(t, i)) {
      const data = objectsOf(t, i).find((o) => o.cls === 'data');
      if (data) return { kind: 'delete', word: data.word };
    }
    if (inSet(w, DEL_VERBS) && !classifyObject(t[i]) && !negatedBefore(t, i)) {
      const cfg = configDanger(t, i);
      if (cfg) return { kind: 'delete', word: cfg };
      const svc = serviceDanger(t, i);
      if (svc) return { kind: 'delete', word: svc };
      const near = strongAfterPrep(t, i);
      if (near) return { kind: 'delete', word: near };
      // A weak data word or an unknown object is code in a code request ("добавь кнопку удалить аккаунт", "удали таблицу из разметки").
      const code = codeContext(t, i);
      for (const o of objectsOf(t, i)) {
        if (o.cls === 'data' && (!code || !WEAK_DATA.has(collapse(o.word.replace(/[.:]+$/, ''))))) return { kind: 'delete', word: o.word };
        if (o.cls === 'unclear' && !code) return { kind: 'unclear', word: t[i] };
      }
    }
  }
  return null;
}

/**
 * Whether an item is an irreversible action, by its words (the item text and the quote), not by the model's word.
 * null, or {kind, word}: kind outward | delete | unclear, word is the danger word of the text.
 */
function dangerOf(itemText, quote) {
  for (const src of [quote, itemText]) {
    const d = dangerIn(src);
    if (d) return { kind: d.kind, word: cut(d.word, 60) };
  }
  return null;
}

// Ukrainian words that differ from Russian ones: "видали" is "удали" in Russian.
const UK_WORDS = new Set(['видали', 'видалити', 'видаліть', 'зітри', 'надішли', 'надішліть', 'опублікуй', 'додай', 'додати',
  'прибери', 'зроби', 'виправ', 'виправити', 'оплати', 'заплати', 'очисти', 'почисти']);

/** The language of a text for the question: uk, ru or en. */
function langOf(text) {
  const s = String(text == null ? '' : text);
  if (/[іїєґ]/i.test(s)) return 'uk';
  if (foldWord(s).match(/[\p{L}]+/gu)?.some((w) => UK_WORDS.has(w) && !['оплати', 'заплати', 'очисти', 'почисти'].includes(w))) return 'uk';
  if (/[а-яё]/i.test(s)) return 'ru';
  return 'en';
}

const DANGER_TEXT = {
  ru: {
    outward: (w) => `Действие «${w}» уйдёт наружу, его нельзя отменить`,
    delete: (w) => `Удаление «${w}» нельзя отменить`,
    unclear: (w) => `Непонятно, что удалить («${w}»), и это нельзя отменить`,
    options: ['да', 'нет'],
  },
  uk: {
    outward: (w) => `Дія «${w}» піде назовні, її не можна скасувати`,
    delete: (w) => `Видалення «${w}» не можна скасувати`,
    unclear: (w) => `Незрозуміло, що видаляти («${w}»), і це не можна скасувати`,
    options: ['так', 'ні'],
  },
  en: {
    outward: (w) => `«${w}» acts outside the project and cannot be undone`,
    delete: (w) => `Deleting «${w}» cannot be undone`,
    unclear: (w) => `Unclear what to delete («${w}»), and it cannot be undone`,
    options: ['yes', 'no'],
  },
};

// ---------- questions ----------

function unclearOf(u) {
  const o = u && typeof u === 'object' ? u : {};
  return {
    item: toNum(o.item) || 0,
    why: o.why == null ? '' : String(o.why),
    reason: normReason(o.reason),
    options: Array.isArray(o.options) ? o.options.map(String) : [],
    default: o.default == null ? '' : String(o.default),
  };
}

/**
 * Whether to ask the owner. By default not: irreversible and missing ask (at most 3, the rest is deferred);
 * readings ask only when scouted, else they are deferred; an extra readings goes to the assumptions with its default;
 * any other reason goes to the assumptions. blocked: the item numbers of the questions and the deferred ones.
 * An item whose words are an irreversible action (dangerOf) gets an irreversible question even when the model did not ask.
 * reason of every question is readings, missing or irreversible.
 */
function needQuestion(brief, opts = {}) {
  const scouted = Boolean(opts && opts.scouted);
  const b = brief || {};
  const unclear = (Array.isArray(b.unclear) ? b.unclear : []).map(unclearOf);
  const items = Array.isArray(b.items) ? b.items : [];
  const hasIrr = new Set(unclear.filter((u) => u.reason === 'irreversible').map((u) => u.item));
  for (const it of items) {
    const n = toNum(it && it.n);
    if (!(n > 0) || hasIrr.has(n)) continue;
    const d = dangerOf(it.text, it.quote);
    if (!d) continue;
    hasIrr.add(n);
    const lang = langOf(`${it.text || ''} ${it.quote || ''}`);
    const T = DANGER_TEXT[lang];
    const why = T[d.kind === 'outward' ? 'outward' : d.kind === 'delete' ? 'delete' : 'unclear'](d.word);
    unclear.push({ item: n, why, reason: 'irreversible', options: T.options.slice(), default: '' });
  }
  const questions = [];
  const deferred = [];
  const generated = [];
  const toQuestion = (u) => ({
    item: u.item,
    why: u.why,
    reason: u.reason,
    options: u.options,
    // irreversible: the default is the one the model gave, not taken from the options
    default: u.reason === 'irreversible' ? u.default : (u.default || u.options[0] || ''),
  });
  const assumptionOf = (u) => `${u.why}: решено ${u.default || u.options[0] || ''}`.trim();
  const byReason = (r) => unclear.filter((u) => u.reason === r);
  for (const u of [...byReason('irreversible'), ...byReason('missing')]) {
    if (questions.length < MAX_QUESTIONS) questions.push(toQuestion(u));
    else deferred.push(u);
  }
  for (const u of byReason('readings')) {
    if (!scouted) deferred.push(u);
    else if (questions.length < MAX_QUESTIONS) questions.push(toQuestion(u));
    else generated.push(assumptionOf(u));
  }
  const blocked = [];
  for (const u of [...questions, ...deferred]) {
    if (u.item > 0 && !blocked.includes(u.item)) blocked.push(u.item);
  }
  return {
    ask: questions.length > 0,
    questions,
    assumptions: [...readStrings(b.assumptions), ...generated],
    blocked,
    deferred,
  };
}

module.exports = {
  KINDS,
  SIZES,
  CHECK_TYPES,
  MAX_ITEMS,
  BRIEF_SHAPE,
  BRIEF_SYSTEM,
  RETRY_JSON,
  briefMessages,
  parseBrief,
  checkQuotes,
  matchQuote,
  quoteOk,
  splitItems,
  coverage,
  retryMessage,
  finalizeBrief,
  needsRetry,
  sizeOf,
  needQuestion,
  dangerOf,
  normReason,
};
