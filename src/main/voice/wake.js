'use strict';
// Детектор слова активации по тексту расшифровки. Чистая функция: без сети, без зависимостей.

const DEFAULT = require('./wake-words.json');

const FILLERS = new Set(['эй', 'ну', 'hey', 'окей', 'ok']);
const SEP = /^[,.:;!?\-–—\s]+/;
const TOKEN = /[\p{L}\p{M}\p{N}]+/gu;
const PUNCT = /[^\p{L}\p{M}\p{N}\s]+/gu;

function normWake(text) {
  if (typeof text !== 'string') return '';
  return text.toLowerCase().replace(/ё/g, 'е').replace(PUNCT, ' ').replace(/\s+/g, ' ').trim();
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// words: полный объект {words, notWake}, массив слов или undefined (берём данные из wake-words.json).
function resolveCfg(words) {
  if (words == null) return { list: DEFAULT.words, notWake: DEFAULT.notWake };
  if (Array.isArray(words)) return { list: words, notWake: DEFAULT.notWake };
  return {
    list: Array.isArray(words.words) ? words.words : [],
    notWake: Array.isArray(words.notWake) ? words.notWake : [],
  };
}

function compile(words) {
  const cfg = resolveCfg(words);
  const list = [];
  for (const w of cfg.list) {
    if (!w || typeof w.canon !== 'string') continue;
    const canon = normWake(w.canon);
    if (!canon) continue;
    const variants = (Array.isArray(w.variants) ? w.variants : []).map(normWake).filter(Boolean);
    list.push({ raw: w.canon.trim(), forms: [canon, ...variants] });
  }
  const not = new Set(cfg.notWake.map(normWake).filter(Boolean));
  return { list, not };
}

function findExact(key, list) {
  for (const w of list) if (w.forms.includes(key)) return w;
  return null;
}

// Допуск Левенштейна берём по длине сравниваемой формы: < 7 букв — 1, иначе 2.
function findFuzzy(key, list) {
  for (const w of list) {
    for (const f of w.forms) {
      if (levenshtein(key, f) <= (f.length < 7 ? 1 : 2)) return w;
    }
  }
  return null;
}

function detectWake(text, words) {
  const NO = { matched: false };
  if (typeof text !== 'string') return NO;
  const { list, not } = compile(words);

  const toks = [];
  for (const m of text.matchAll(TOKEN)) {
    toks.push({ norm: normWake(m[0]), end: m.index + m[0].length });
  }

  // Пропускаем до двух ведущих «эй/ну/hey/окей/ok» подряд.
  let i = 0;
  let skipped = 0;
  while (i < toks.length && skipped < 2 && FILLERS.has(toks[i].norm)) {
    i++;
    skipped++;
  }
  if (i >= toks.length) return NO;

  // Кандидаты: первое слово и склейка первых двух слов. notWake отсекает кандидата до сравнения.
  const cands = [{ key: toks[i].norm, last: i }];
  if (i + 1 < toks.length) cands.push({ key: toks[i].norm + toks[i + 1].norm, last: i + 1 });
  const ok = cands.filter((c) => c.key && !not.has(c.key));

  let hit = null;
  for (const c of ok) {
    const w = findExact(c.key, list);
    if (w) { hit = { w, c }; break; }
  }
  if (!hit) {
    for (const c of ok) {
      const w = findFuzzy(c.key, list);
      if (w) { hit = { w, c }; break; }
    }
  }
  if (!hit) return NO;

  const rest = text.slice(toks[hit.c.last].end).replace(SEP, '');
  return { matched: true, word: hit.w.raw, rest };
}

function createWake(words) {
  return (text) => detectWake(text, words);
}

// Словарь команд для подсказки whisper: глаголы и русские имена программ/сайтов.
const COMMAND_VERBS = ['открой', 'запусти', 'закрой', 'найди', 'прокрути', 'назад', 'стоп'];
const PROMPT_MAX = 600; // ≈200 токенов whisper

const cyrillic = (t) => /[а-яё]/i.test(t) && !/[a-z]/i.test(t);

function commandVocabulary() {
  const { ALIASES } = require('../operator');
  const sites = require('../quick/sites.json');
  const out = [...COMMAND_VERBS];
  // Пишем как в словаре (без склейки і/и), только в нижнем регистре.
  for (const list of Object.values(ALIASES)) for (const a of list) if (cyrillic(a)) out.push(a.toLowerCase());
  for (const s of sites) for (const n of s.names) if (cyrillic(n)) out.push(n.toLowerCase());
  return [...new Set(out)];
}

function whisperPrompt(words) {
  const { list } = compile(words);
  if (!list.length) return '';
  const names = list.map((w) => w.raw.charAt(0).toUpperCase() + w.raw.slice(1));
  // Слова активации целиком, затем команды: в строку — только целые слова, до лимита.
  let out = names.join(', ');
  for (const word of commandVocabulary()) {
    if (names.includes(word.charAt(0).toUpperCase() + word.slice(1))) continue;
    const next = out + ', ' + word;
    if (next.length + 1 > PROMPT_MAX) break;
    out = next;
  }
  return out + '.';
}

module.exports = { detectWake, normWake, levenshtein, createWake, whisperPrompt };
