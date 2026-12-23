// Portions adapted from Freefall (src/freefall/instant.py, commit 8fc22dd), (c) 2026 Freefall contributors, MIT License. See docs/licenses/freefall-MIT.txt.
// Quick commands: short phrases in Russian, Ukrainian and English that become an intent with no model call.
// Anything else returns null and goes to the model. No dependencies. Nothing here runs anything: the caller acts on the intent.

const MAX_CHARS = 80;
const REPEAT_WINDOW_MS = 15000;
const MAX_NAME_WORDS = 3;
const MAX_REPEATS = 10; // "ещё" after one scroll: at most 10 times in a row

const { ALIASES, norm } = require('../operator');
const { levenshtein } = require('../voice/wake');
const SITES = require('./sites.json');

/** Lower case, Russian and Ukrainian letter variants folded together. */
const fold = (t) => String(t || '').toLowerCase().replace(/[іїи]/g, 'и').replace(/[єеё]/g, 'е').replace(/ґ/g, 'г');

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = (words) => '(?:' + words.map((w) => esc(norm(w))).join('|') + ')';

const NUM = new Map(Object.entries({
  'один': 1, 'одна': 1, 'одну': 1, 'одно': 1, a: 1, an: 1, one: 1,
  'два': 2, 'две': 2, 'дві': 2, two: 2, 'три': 3, three: 3, 'чотири': 4, 'четыре': 4, four: 4,
  'пять': 5, "п'ять": 5, five: 5, 'шесть': 6, 'шість': 6, six: 6, 'семь': 7, seven: 7,
  'восемь': 8, eight: 8, 'девять': 9, nine: 9, 'десять': 10, ten: 10,
}).map(([k, v]) => [norm(k), v]));

const OPEN_VERBS = ['открой', 'открыть', 'открывай', 'відкрий', 'відкрити', 'відкривай', 'запусти', 'запустим', 'откроем', 'открою', 'откроется', 'запустить', 'запускай', 'включи', 'включить', 'увімкни', 'увімкнути', 'open', 'launch', 'start'];
const CLOSE_VERBS = ['закрой', 'закрыть', 'закрывай', 'закрий', 'закрити', 'закривай', 'close'];
const SITE_NOUNS = ['сайт', 'site', 'website'];
// Глаголы «зайди на …» работают только для словаря сайтов (sites.json), для программ и файлов — нет.
const GO_VERBS = ['зайди на', 'зайди в', 'заходи на', 'зайти на', 'перейди на', 'зайди'];
const NEW_TAB_VERBS = ['открой', 'открыть', 'создай', 'создать', 'сделай', 'відкрий', 'створи', 'open', 'create', 'make'];
const SCROLL_VERBS = ['прокрути', 'прокрутить', 'прокрутити', 'пролистай', 'пролистать', 'пролистни', 'гортай', 'скролл', 'скроль', 'scroll', 'page'];
const DOWN = ['вниз', 'down'];
const UP = ['вверх', 'вгору', 'up'];
const BACK = ['назад', 'вернись назад', 'вернись', 'вернуться назад', 'повернися назад', 'поверніться назад', 'go back', 'back'];
const REPEAT = ['ещё', 'еще', 'ещё раз', 'еще раз', 'ще раз', 'чуть ещё', 'чуть еще', 'ещё немного', 'еще немного', 'more', 'another one', 'one more'];
const POLITE = alt(['пожалуйста', 'будь добр', 'будь добра', 'будь ласка', 'можешь', 'можете', 'давай', 'please', 'can you', 'could you']);
const CONNECTORS = new Set(['и', 'а', 'в', 'во', 'потом', 'затем', 'после', 'чтобы', 'and', 'then', 'to', 'in', 'into', 'on', 'with']);
const SEQUENCE = new Set(['потом', 'затем', 'then']);
const ARTICLE = /^(?:приложение|программу|программа|приложения|программы|the|app|application)(?:\s+|$)/;
// A word with a file extension is a file, not a site ("notes.txt").
const FILE_EXT = /\.(?:txt|pdf|docx?|xlsx?|pptx?|csv|json|md|png|jpe?g|gif|zip|rar|7z|exe|msi|bat|cmd|ps1|js|ts|py|mp3|mp4|mkv)$/;

const SCROLL_RE = new RegExp('^' + alt(SCROLL_VERBS) + '\\s+(' + alt(DOWN.concat(UP)) + ')'
  + '(?:\\s+(?:(?:на|for|by)\\s+)?(?:(' + alt([...NUM.keys()]) + '|\\d+)\\s+)?(?:страниц[а-я]*|pages?))?$');
const OPEN_RE = new RegExp('^' + alt(OPEN_VERBS) + '\\s+(.+)$');
const GO_RE = new RegExp('^' + alt(GO_VERBS) + '\\s+(.+)$');
const CLOSE_RE = new RegExp('^' + alt(CLOSE_VERBS) + '\\s+(.+)$');
const SITE_RE = new RegExp('^' + alt(OPEN_VERBS) + '\\s+' + alt(SITE_NOUNS) + '\\s+(.+)$');
const NEW_TAB_RE = new RegExp('^(?:' + alt(NEW_TAB_VERBS) + '\\s+)?(?:(?:a\\s+)?new\\s+tab|нов(?:ая|ую|а|у)\\s+вкладк[ау])$');
const BACK_RE = new RegExp('^' + alt(BACK) + '$');
const REPEAT_RE = new RegExp('^' + alt(REPEAT) + '$');
const SEARCH_RES = [
  new RegExp('^' + alt(['найди', 'найти', 'поищи', 'поискать', 'ищи', 'знайди', 'пошукай'])
    + '\\s+(?:в\\s+)?(?:интернет\\S*|сети|гугл\\S*|google|яндекс\\S*|вебе|web)\\s+(.+)$'),
  new RegExp('^(?:загугли|погугли|гугли|google)\\s+(.+)$'),
  new RegExp('^search (?:the )?(?:web|internet|google) for (.+)$'),
  new RegExp('^search for (.+) on (?:the )?(?:web|internet)$'),
];
const POLITE_LEAD = new RegExp('^(?:' + POLITE + '(?:[\\s,]+|$))+', 'i');
const POLITE_TAIL = new RegExp('(?:^|[\\s,]+)' + POLITE + '[\\s.!,;:…]*$', 'i');

/** The request without polite words at the start or end, and without the final punctuation. */
function stripPolite(text) {
  let s = String(text ?? '').trim();
  for (let prev = null; prev !== s;) {
    prev = s;
    s = s.replace(POLITE_LEAD, '').replace(POLITE_TAIL, '').trim();
  }
  return s.replace(/[\s.!,;:…]+$/, '');
}

/** Russian inflection counts: "блокнота" is the same app as "блокнот". */
function sameApp(name, alias) {
  if (name === alias) return true;
  return !alias.includes(' ') && alias.length >= 5 && /[а-я]$/.test(alias)
    && name.startsWith(alias.slice(0, -1)) && name.length <= alias.length + 2;
}

function appOf(name) {
  for (const [key, list] of Object.entries(ALIASES)) {
    if (list.some((a) => sameApp(name, norm(a)))) return key;
  }
  return null;
}

/** A name for an app or site, or null when it is empty, too long, or joins several tasks. Site names may hold connectors ("телеграм в браузере"). */
function cleanName(rest, { site = false } = {}) {
  let name = norm(rest).replace(/\s+/g, ' ').trim().replace(/^["'«“‘]+|["'»”’]+$/g, '').trim();
  name = name.replace(ARTICLE, '').trim();
  if (!name || /[,;:()"«»]/.test(name)) return null;
  const words = name.split(' ');
  if (words.length > MAX_NAME_WORDS || (!site && words.some((w) => CONNECTORS.has(w)))) return null;
  return name;
}

/** An https address when [rest] is a host with a real ending (or a full https link), else null. */
function urlOf(rest) {
  const r = rest.trim();
  if (/^https?:\/\/\S+$/.test(r)) return r;
  if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?$/.test(r) || FILE_EXT.test(r.split('/')[0])) return null;
  return 'https://' + r;
}

function numberOf(word) {
  if (NUM.has(word)) return NUM.get(word);
  return /^\d+$/.test(word) ? Number(word) : NaN;
}

// Site dictionary: normalised names -> url. Exact match, or one edit for a single word of 5+ letters.
const SITE_INDEX = SITES.flatMap((s) => s.names.map((n) => [norm(n), s.url]));

function siteOf(name) {
  if (!name) return null;
  const exact = SITE_INDEX.find(([k]) => k === name);
  if (exact) return exact[1];
  if (name.includes(' ') || name.length < 5) return null;
  const near = SITE_INDEX.find(([k]) => !k.includes(' ') && k.length >= 5 && levenshtein(name, k) <= 1);
  return near ? near[1] : null;
}

// Нечёткое открытие: только open, только короткая фраза (≤4 слов), токен близок к имени программы или сайта.
// Закрытие и опасное сюда не попадают: закрывающий глагол (и его искажение) отменяет нечёткий путь.
const single = (n) => !n.includes(' ') && n.length >= 4;
const APP_NAMES = Object.entries(ALIASES).flatMap(([key, list]) => list.map((a) => [norm(a), key]).filter(([n]) => single(n)));
const SITE_NAMES = SITES.flatMap((s) => s.names.map((n) => [norm(n), s.url]).filter(([n]) => single(n)));
const nearest = (words, verbs) => Math.min(...verbs.map((v) => levenshtein(words, v)));
const closeLike = (w) => { const dc = nearest(w, CLOSE_VERBS.map(norm)); return dc <= 2 && dc < nearest(w, OPEN_VERBS.map(norm)); };
const verbLike = (w) => nearest(w, OPEN_VERBS.map(norm)) <= 2;
const maxDist = (name) => (name.length >= 6 ? 2 : 1);
const candidates = (t) => { const out = []; for (let i = 0; i + 4 <= t.length; i++) out.push(t.slice(i)); return out; };
const near = (cands, name) => cands.some((c) => levenshtein(c, name) <= maxDist(name));

// verbless: без глагола точное имя слова не открывает (старое поведение «расскажи про блокнот» → null), открывает только искажённое.
function fuzzyOpen(n, { verbless = false } = {}) {
  const toks = String(n || '').split(/[^a-zа-я0-9]+/).filter(Boolean);
  if (!toks.length || toks.length > 4) return null;
  if (toks.some(closeLike)) return null;
  for (const t of toks) {
    if (verbLike(t)) continue;
    const cands = candidates(t);
    if (!cands.length) continue;
    const ok = (name) => !(verbless && t === name);
    const app = APP_NAMES.find(([name]) => ok(name) && near(cands, name));
    if (app) return { kind: 'open', name: t, app: app[1] };
    const site = SITE_NAMES.find(([name]) => ok(name) && near(cands, name));
    if (site) return { kind: 'site', url: site[1] };
  }
  return null;
}

function target(kind, rest) {
  const url = kind === 'open' ? urlOf(rest) : null;
  if (url) return { kind: 'site', url };
  const name = cleanName(rest);
  if (kind === 'open') {
    if (name && appOf(name)) return { kind, name, app: appOf(name) };
    const site = siteOf(cleanName(rest, { site: true }));
    if (site) return { kind: 'site', url: site };
  }
  return name ? { kind, name, app: appOf(name) } : null;
}

function siteIntent(rest) {
  const url = urlOf(rest);
  if (url) return { kind: 'site', url };
  const name = cleanName(rest);
  return name ? { kind: 'site', name } : null;
}

/** The matcher keeps the last scroll (for "ещё"). Each call returns an Intent or null. */
function createMatcher({ now = () => Date.now() } = {}) {
  let last = null; // { dir, amount, at, count }

  function match(text) {
    if (typeof text !== 'string') return null;
    const raw = text.trim();
    if (!raw || raw.length > MAX_CHARS || /[?？]/.test(raw)) return null;
    const s = stripPolite(raw);
    const f = fold(s).replace(/\s+/g, ' ').trim();
    if (!f) return null;
    const n = f.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (REPEAT_RE.test(n)) {
      if (!last || now() - last.at > REPEAT_WINDOW_MS) return null;
      if (last.count >= MAX_REPEATS) return null;
      last.count++;
      last.at = now(); // a repeat renews the window
      return { kind: 'repeat', dir: last.dir, amount: last.amount };
    }
    if (BACK_RE.test(n)) return { kind: 'back' };
    if (NEW_TAB_RE.test(n)) return { kind: 'newtab' };

    const scroll = SCROLL_RE.exec(n);
    if (scroll) {
      const amount = scroll[2] ? numberOf(scroll[2]) : 1;
      if (!(amount >= 1)) return null;
      const dir = DOWN.includes(scroll[1]) ? 'down' : 'up';
      last = { dir, amount, at: now(), count: 0 };
      return { kind: 'scroll', dir, amount };
    }

    for (const re of SEARCH_RES) {
      const m = re.exec(n);
      if (m) {
        const query = m[1].trim();
        if (query.split(' ').some((w) => SEQUENCE.has(w))) return null;
        return { kind: 'search', query };
      }
    }

    const site = SITE_RE.exec(f);
    if (site) return siteIntent(site[1]);
    const go = GO_RE.exec(f);
    if (go) {
      const url = siteOf(cleanName(go[1], { site: true }));
      return url ? { kind: 'site', url } : null;
    }
    const open = OPEN_RE.exec(f);
    if (open) {
      const t = target('open', open[1]);
      // Точного приложения нет: пробуем нечёткое, иначе — прежний результат
      if (t && t.kind === 'open' && !t.app) return fuzzyOpen(n) || t;
      return t;
    }
    const close = CLOSE_RE.exec(f);
    if (close) return target('close', close[1]);
    return fuzzyOpen(n, { verbless: true });
  }

  return { match };
}

module.exports = { createMatcher, stripPolite, norm, ALIASES };
