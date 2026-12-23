'use strict';
// Swarm loop (design 4.1-4.7). Flow: brief (one model call, checked by code) -> route -> optional scout ->
// questions -> cards -> one executor run at a time -> code checks -> checker -> verdict -> return / accept /
// rollback -> owner-facing lines (written by code only).
// Everything external comes in through deps. This file does not require engine.js.

const crypto = require('crypto');
const briefLib = require('./brief');
const cardLib = require('./card');
const cardcheck = require('./cardcheck');
const checkerLib = require('./checker');
const { createGuard } = require('./swarmguard');
const { detectLanguage } = require('./manager');

const DEFAULTS = {
  swarmMaxRounds: 2,
  swarmMaxMinutes: 120,
  swarmCardMaxMinutes: 40,
  swarmBriefReasoningBudget: 4000,
  swarmScout: false,
  swarmChecker: true,
  checkerBudgetTokens: 24000,
};
const MINUTE = 60000;
const LINE_MAX = 300;
const SCOUT_LINE_MAX = 200;
const NOTE_RETURNED = 'previous approach did not work, change it';
const EMPTY_SCOUT = Object.freeze({ summary: '', facts: [], paths: [] });
// Path-like tokens in do_not_touch texts: "a/b/c.js" or "file.ext".
const PATH_RE = /[\w.-]+(?:\/[\w.-]+)+|[\w-]+\.[A-Za-z0-9]{1,6}(?![\w])/g;
// Summary references "path:line".
const REF_RE = /([A-Za-z0-9_.\-/]+):(\d+)/g;

// Owner-facing and executor-facing phrases written by code, per language of the owner message.
const TEXTS = {
  Russian: {
    ask: 'Жду ответа', wait: 'ждёт ответа', point: 'п.', options: 'варианты', fallback: 'если не ответишь, сделаю',
    time: 'кончилось время', dep: 'зависит от проваленной или не начатой карточки', stop: 'остановлено',
    invalid: 'карточка не прошла проверку', notStarted: 'Не начинал', stoppedDuring: 'Остановлено во время работы',
    rolled: 'Откатил', kept: 'Не откатывал (после записи исполнителя файл изменили)', noOrig: 'Не откатывал (нет исходной копии)',
    side: 'Проверяющий заметил рядом', rolledBack: 'правки откачены', stillLeft: 'откатил часть', leftEdits: 'правки оставил', untracked: 'Изменено помимо правок, не откатывал', newCommit: 'Появился новый коммит git',
    guardYes: 'нужно ваше да: удалить/переписать', declined: 'Отменено, нет согласия', needYes: 'Без явного «да» не делаю', outside: 'Изменено не исполнителем либо его командой, проверьте',
    holdBack: 'Не делать без согласия владельца: ',
    partial: (x, y) => `Частично: ${x} из ${y} пунктов.`,
    interrupted: 'Прогон был прерван: откат этих файлов невозможен, проверьте', interruptedUnknown: 'Прогон был прерван: какие файлы изменились, неизвестно, откат их невозможен',
    nothingToGo: 'Продолжать нечего: в этом чате нет остановленной работы', restored: 'Вернул к началу карточки (принятая карточка тоже меняла): ',
    stoppedFiles: 'Изменено до остановки', noFiles: 'ничего', goOn: 'Чтобы продолжить, напишите «продолжай».',
  },
  Ukrainian: {
    ask: 'Чекаю відповіді', wait: 'чекає відповіді', point: 'п.', options: 'варіанти', fallback: 'якщо не відповіси, зроблю',
    time: 'закінчився час', dep: 'залежить від провалених або не початих карток', stop: 'зупинено',
    invalid: 'картка не пройшла перевірку', notStarted: 'Не починав', stoppedDuring: 'Зупинено під час роботи',
    rolled: 'Відкотив', kept: 'Не відкочував (після запису виконавця файл змінили)', noOrig: 'Не відкочував (немає вихідної копії)',
    side: 'Перевіряючий помітив поруч', rolledBack: 'правки відкочено', stillLeft: 'відкотив частину', leftEdits: 'правки залишив', untracked: 'Змінено поза правками, не відкочував', newCommit: 'З’явився новий коміт git',
    guardYes: 'потрібне ваше так: видалити/переписати', declined: 'Скасовано, немає згоди', needYes: 'Без явного «так» не роблю', outside: 'Змінено не виконавцем або його командою, перевірте',
    holdBack: 'Не робити без згоди власника: ',
    partial: (x, y) => `Частково: ${x} з ${y} пунктів.`,
    interrupted: 'Прогін перервано: відкат цих файлів неможливий, перевірте', interruptedUnknown: 'Прогін перервано: які файли змінились, невідомо, їх відкат неможливий',
    nothingToGo: 'Продовжувати нічого: у цьому чаті немає зупиненої роботи', restored: 'Повернув до початку картки (прийнята картка теж змінювала): ',
    stoppedFiles: 'Змінено до зупинки', noFiles: 'нічого', goOn: 'Щоб продовжити, напишіть «продовжуй».',
  },
  English: {
    ask: 'Waiting for your answer', wait: 'waiting for an answer', point: 'item', options: 'options', fallback: 'if no answer, I will',
    time: 'time is up', dep: 'depends on a failed or unstarted card', stop: 'stopped', invalid: 'card failed validation',
    notStarted: 'Not started', stoppedDuring: 'Stopped during work', rolled: 'Rolled back',
    kept: 'Not rolled back (the file was changed after the executor wrote it)', noOrig: 'Not rolled back (no original copy)',
    side: 'Checker noticed nearby', rolledBack: 'edits rolled back', stillLeft: 'rolled back part', leftEdits: 'edits left in place', untracked: 'Changed outside the edits, not rolled back', newCommit: 'A new git commit appeared',
    guardYes: 'your explicit yes is needed: delete/rewrite', declined: 'Cancelled, no consent', needYes: 'Without an explicit "yes" I do not do it', outside: 'Changed by someone other than the executor or its command, check',
    holdBack: "Do not do without the owner's consent: ",
    partial: (x, y) => `Partly: ${x} of ${y} items.`,
    interrupted: 'The run was interrupted: these files cannot be rolled back, check', interruptedUnknown: 'The run was interrupted: which files changed is unknown, they cannot be rolled back',
    nothingToGo: 'Nothing to continue: this chat has no stopped work', restored: 'Put back to the start of the card (an accepted card changed them too): ',
    stoppedFiles: 'Changed before the stop', noFiles: 'nothing', goOn: 'To continue, write «продолжай» (or "continue").',
  },
};

// The same keys for a run that works in a copy of the project (deps.inCopy): the owner's folder is not written until a card is carried.
// Only the keys that say something about files differ; the rest comes from TEXTS.
const COPY_TEXTS = {
  Russian: {
    rolled: 'Откатил в копии', kept: 'Не откатывал в копии (после записи исполнителя файл изменили в копии)', noOrig: 'Не откатывал в копии (нет исходной копии)',
    leftEdits: 'правки оставил в копии', untracked: 'Изменено в копии помимо правок, не откатывал', outside: 'Изменено в копии не исполнителем либо его командой, проверьте',
    guardYes: 'нужно ваше «да», чтобы выполнить', restored: 'Вернул в копии к началу карточки (принятая карточка тоже меняла): ',
    stoppedFiles: 'Изменено в копии до остановки (в вашу папку не перенесено, если не сказано иное)',
  },
  Ukrainian: {
    rolled: 'Відкотив у копії', kept: 'Не відкочував у копії (після запису виконавця файл змінили в копії)', noOrig: 'Не відкочував у копії (немає вихідної копії)',
    leftEdits: 'правки залишив у копії', untracked: 'Змінено в копії поза правками, не відкочував', outside: 'Змінено в копії не виконавцем або його командою, перевірте',
    guardYes: 'потрібне ваше «так», щоб виконати', restored: 'Повернув у копії до початку картки (прийнята картка теж змінювала): ',
    stoppedFiles: 'Змінено в копії до зупинки (у вашу папку не перенесено, якщо не сказано інше)',
  },
  English: {
    rolled: 'Rolled back in the copy', kept: 'Not rolled back in the copy (the file was changed in the copy after the executor wrote it)', noOrig: 'Not rolled back in the copy (no original copy)',
    leftEdits: 'edits left in the copy', untracked: 'Changed in the copy outside the edits, not rolled back', outside: 'Changed in the copy by someone other than the executor or its command, check',
    guardYes: 'your explicit "yes" is needed to do it', restored: 'Put back in the copy to the start of the card (an accepted card changed them too): ',
    stoppedFiles: 'Changed in the copy before the stop (not carried to your folder unless said otherwise)',
  },
};

// The texts of a run: TEXTS, with the copy wording when the run works in a copy (inCopy).
function textsFor(lang, inCopy) {
  const base = TEXTS[lang] || TEXTS.English;
  return inCopy ? { ...base, ...(COPY_TEXTS[lang] || COPY_TEXTS.English) } : base;
}

// Thrown when the owner stops the request. Caught only in runSwarm.
class Stop extends Error {
  constructor() {
    super('stopped by owner');
    this.name = 'Stop';
  }
}

// Words of the owner's answer to a question about an irreversible action (lower case, ё is е).
const NO_WORDS = new Set(['нет', 'не', 'ні', 'no', 'not', 'don', 'stop', 'отмена', 'отменить', 'скасуй', 'скасувати', 'cancel']);
const UNCLEAR_WORDS = new Set(['хз']);
const UNCLEAR_AFTER_NOT = new Set(['знаю', 'уверен', 'уверена']);
const CONSENT_VERBS = new Set(['роби', 'дозволяю', 'підтверджую', 'згоден']);
const YES_WORDS = new Set(['да', 'так', 'согласен', 'согласна', 'подтверждаю', 'делай', 'выполняй', 'разрешаю', 'ок', 'окей', 'yes', 'ok', 'confirm', 'confirmed', 'approve']);
const FILLER_WORDS = new Set(['давай', 'все', 'это', 'его', 'их', 'можно', 'пожалуйста', 'конечно', 'do', 'it', 'go', 'ahead', 'please', 'sure', 'роби', 'дозволяю', 'згоден', 'підтверджую']);

// A bare go-ahead: the whole message is one of these words, or "+". It is a yes when the chat has one live question.
const BARE_GO = new Set(['давай', 'ага', 'угу', 'ок', 'го', 'делай']);
function bareGoOf(answers) {
  const t = str(answers).trim().toLowerCase().replace(/ё/g, 'е').replace(/[.!]+$/, '').trim();
  return t === '+' || BARE_GO.has(t);
}

// 'yes' only for a clear consent; 'no' for a refusal; anything else (empty, unsure, a refusal next to a consent) is 'unclear'.
function consentOf(answers) {
  if (str(answers).includes('?')) return 'unclear';
  const words = str(answers).toLowerCase().replace(/ё/g, 'е').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return 'unclear';
  if (words.some((w) => UNCLEAR_WORDS.has(w)) || words.some((w, i) => w === 'не' && UNCLEAR_AFTER_NOT.has(words[i + 1]))) return 'unclear';
  const no = words.some((w) => NO_WORDS.has(w));
  const yes = words.some((w) => YES_WORDS.has(w));
  if (no) return yes ? 'unclear' : 'no';
  const consentWords = words.filter((w) => YES_WORDS.has(w));
  if (consentWords.length && consentWords.every((w) => w === 'так') && words.length > 1 && !words.some((w) => CONSENT_VERBS.has(w))) return 'unclear';
  if (yes && words.every((w) => YES_WORDS.has(w) || FILLER_WORDS.has(w))) return 'yes';
  return 'unclear';
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v === undefined || v === null ? '' : String(v));
const oneLine = (v) => str(v).replace(/\s+/g, ' ').trim();
const cutLine = (v, max = LINE_MAX) => {
  const t = oneLine(v);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const uniq = (arr) => [...new Set((Array.isArray(arr) ? arr : []).filter((x) => typeof x === 'string' && x !== ''))];
const numOf = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
const errText = (e) => oneLine(e && e.message ? e.message : e).slice(-400);

function nowOf(ctx) {
  return ctx.deps.now ? Number(ctx.deps.now()) : Date.now();
}

function stopped(ctx) {
  return !!(ctx.signal && ctx.signal.aborted);
}

function checkStop(ctx) {
  if (stopped(ctx)) throw new Stop();
}

// Events never break the flow: the status is kept in the result whatever the emitter does.
function emit(ctx, ev) {
  try {
    if (typeof ctx.deps.emit === 'function') ctx.deps.emit({ type: 'swarm', parent: ctx.parent, ...ev });
  } catch (e) {
    /* the emitter failed: the result still has the status */
  }
}

// A file as it is now. Undefined from a dep means "no file".
// A folder is not read as a file: its read fails with EISDIR, which counts as nothing here.
function readNow(ctx, p) {
  let v = null;
  try {
    v = ctx.deps.read(p);
  } catch (e) {
    if (!(e && e.code === 'EISDIR')) throw e;
  }
  return v === undefined ? null : v;
}

// What the path is in the project: 'file', 'dir' (a folder) or null (not there).
function entryOf(ctx, p) {
  let v = null;
  try {
    v = ctx.deps.read(p);
  } catch (e) {
    return e && e.code === 'EISDIR' ? 'dir' : null;
  }
  return v === undefined || v === null ? null : 'file';
}

// A signal for one call: the owner's stop, or the time limit (limitAt, ms) when that comes first. fired() says the limit
// came first; done() drops the timer and the listener.
function limitSignal(ctx, limitAt) {
  const ac = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    ac.abort();
  }, Math.max(0, limitAt - nowOf(ctx)));
  const onOwner = () => ac.abort();
  if (ctx.signal) {
    if (ctx.signal.aborted) ac.abort();
    else ctx.signal.addEventListener('abort', onOwner);
  }
  return {
    signal: ac.signal,
    fired: () => fired,
    done() {
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onOwner);
    },
  };
}

const LIMITED = Object.freeze({ limited: true });

// One call (fn gets its signal) under the owner's stop and the time limit limitAt. Returns {value}, or LIMITED when the
// limit came first (no Stop for that). A stop of the owner throws Stop; any other error is thrown as it is.
async function withLimit(ctx, limitAt, fn) {
  const lim = limitSignal(ctx, limitAt);
  let value;
  let err = null;
  try {
    value = await fn(lim.signal);
  } catch (e) {
    err = e;
  } finally {
    lim.done();
  }
  checkStop(ctx);
  if (lim.fired()) return LIMITED;
  if (err) throw err;
  return { value };
}

// One model call. A stop wins over any error and any reply.
async function chat(ctx, role, messages, reasoningBudget, signal = ctx.signal) {
  let r;
  try {
    r = await ctx.deps.chat({ role, messages, reasoningBudget, signal });
  } catch (e) {
    checkStop(ctx);
    throw e;
  }
  checkStop(ctx);
  if (typeof r === 'string') return r;
  return r && typeof r.content === 'string' ? r.content : '';
}

function legacy(reason) {
  return { path: 'legacy', status: null, parent: null, lines: [], quotes: [], cards: [], questions: [], reason };
}

// ---------- talk, questions without a request, cancel, negative options ----------

// Words that make a message a greeting, thanks, farewell or "how are you" (lower case, ё is е).
const TALK_PHRASES = ['как дела', 'как ты', 'как сам', 'как сама', 'как жизнь', 'как поживаешь', 'что нового', 'как оно', 'как ты там',
  'як справи', 'як ти', 'як життя', 'як ся маєш', 'how are you', 'how are you doing', 'how is it going', 'how s it going', 'what s up', 'whats up',
  'доброе утро', 'добрый день', 'добрый вечер', 'доброй ночи', 'доброго дня', 'доброго ранку', 'добрий день', 'добрий вечір', 'доброго вечора',
  'good morning', 'good afternoon', 'good evening', 'good night', 'до свидания', 'до встречи', 'до побачення', 'до зустрічі',
  'всего доброго', 'see you', 'спокойной ночи', 'большое спасибо', 'велике дякую', 'дуже дякую', 'thank you', 'thanks a lot'];
const TALK_WORDS = new Set(['привет', 'приветик', 'привіт', 'здравствуй', 'здравствуйте', 'здрасте', 'здраствуйте', 'здорово', 'салют', 'хай', 'хей',
  'hi', 'hello', 'hey', 'yo', 'спасибо', 'спс', 'спасибочки', 'пасибо', 'благодарю', 'спасибі', 'дякую', 'дякую', 'thanks', 'thx', 'ty',
  'пока', 'прощай', 'прощайте', 'бывай', 'бувай', 'пака', 'bye', 'goodbye', 'cya', 'доброе', 'добрый', 'доброго', 'доброй', 'добрая', 'добрий',
  'утро', 'день', 'вечер', 'ночи', 'вечір', 'ранку']);
const TALK_FILLERS = new Set(['ну', 'и', 'а', 'ты', 'вы', 'у', 'тебя', 'тебе', 'вас', 'вам', 'ти', 'ви', 'тобі', 'як', 'ось', 'там', 'сам', 'сама',
  'ж', 'же', 'бро', 'брат', 'братан', 'друг', 'дружище', 'чел', 'ок', 'окей', 'ok', 'okay', 'ага', 'угу', 'круто', 'супер', 'you', 'your', 'are',
  'is', 'it', 'going', 'how', 'and', 'the', 'a', 'me', 'my', 'all', 'to', 'мой', 'мій', 'то']);
// Words that ask for work: a question with one of them is a request (a prefix counts, so a word form is caught).
const REQUEST_WORDS = ['почини', 'исправ', 'сделай', 'сделать', 'добавь', 'убери', 'удали', 'напиши', 'поменя', 'замени', 'проверь', 'создай', 'настрой',
  'обнови', 'переделай', 'запусти', 'можешь', 'можете', 'надо', 'нужно', 'хочу', 'давай', 'пожалуйста', 'плз', 'зроби', 'виправ', 'додай',
  'прибери', 'треба', 'можеш', 'будь ласка', 'fix', 'add', 'remove', 'delete', 'make', 'change', 'write', 'create', 'update', 'run', 'check', 'please'];
const CANCEL_WORDS = ['отмени', 'отмена', 'отменить', 'забудь', 'cancel', 'скасуй', 'скасувати', 'не надо', 'не треба'];

const wordTokens = (text) => str(text).toLowerCase().replace(/ё/g, 'е').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// A message of greetings, thanks, farewells and "how are you" only (at least one of them): it needs no brief.
function isTalk(text) {
  let s = ` ${wordTokens(text).join(' ')} `;
  let hits = 0;
  for (const ph of TALK_PHRASES) {
    const key = ` ${ph} `;
    if (s.includes(key)) {
      s = s.split(key).join(' ');
      hits += 1;
    }
  }
  const tokens = s.split(' ').filter(Boolean);
  for (const t of tokens) {
    if (TALK_WORDS.has(t)) hits += 1;
    else if (!TALK_FILLERS.has(t)) return false;
  }
  return hits > 0;
}

// Words that start a question (lower case).
const QUESTION_WORDS = new Set(['что', 'где', 'как', 'когда', 'зачем', 'почему', 'сколько', 'какой', 'що', 'де', 'як', 'чому',
  'what', 'where', 'how', 'when', 'why']);
// Words that tell of a breakdown or ask for a look: a question with one of them is a request.
const BREAK_WORDS = ['не работает', 'не работают', 'падает', 'падают', 'падать', 'ошибка', 'ошибки', 'ошибку', 'сломан', 'сломана', 'сломано',
  'сломаны', 'вылетает', 'вылетают', 'глянь', 'посмотри', 'можно', 'можешь', 'сможешь', 'можете', 'сможете'];

// A clean question: a question word first, a question mark at the end, and no word that asks for work or tells of a breakdown.
function isPlainQuestion(text) {
  const t = str(text).trim();
  if (!/[?？]$/.test(t)) return false;
  const tokens = wordTokens(t);
  if (!tokens.length || !QUESTION_WORDS.has(tokens[0])) return false;
  const joined = ` ${tokens.join(' ')} `;
  const oneWord = REQUEST_WORDS.filter((r) => !r.includes(' '));
  const twoWords = REQUEST_WORDS.filter((r) => r.includes(' '));
  if (tokens.some((w) => oneWord.some((r) => w.startsWith(r)))) return false;
  if (twoWords.some((r) => joined.includes(` ${r} `))) return false;
  return !BREAK_WORDS.some((r) => (r.includes(' ') ? joined.includes(` ${r} `) : tokens.includes(r)));
}

// Only the plain talk and the clean question skip the brief: anything in doubt is an ordinary request (it goes to the brief).
function needsNoBrief(text) {
  return isTalk(text) || isPlainQuestion(text);
}

// A reply that cancels the waiting question (a short message only): "отмени", "забудь", "не надо", ...
function cancelOf(answers) {
  const tokens = wordTokens(answers);
  if (!tokens.length || tokens.length > 6) return false;
  if (tokens.some((w) => CANCEL_WORDS.some((c) => !c.includes(' ') && w.startsWith(c)))) return true;
  const joined = ` ${tokens.join(' ')} `;
  return CANCEL_WORDS.some((c) => c.includes(' ') && joined.includes(` ${c} `));
}

// The negative option of a question ("нет", "не ..." , "no", "ні") from its "(варианты: a / b)" text; '' when none.
function negativeOptionOf(questions) {
  const list = Array.isArray(questions) ? questions : [];
  for (const q of list) {
    const m = str(q).match(/\((?:варианты|options|варіанти)\s*:\s*([^)]*)\)/i);
    if (!m) continue;
    for (const raw of m[1].split('/')) {
      const opt = raw.trim();
      if (/^(нет|не|no|ні)([\s,.!]|$)/i.test(opt)) return opt;
    }
  }
  return '';
}

// ---------- brief ----------

function usableBrief(text, p) {
  return !!p && briefLib.checkQuotes(text, p.items).items.length > 0;
}

// One brief call, one repeat with the missing parts or the plain JSON reminder. Returns the finished brief or null.
async function parseRequest(ctx) {
  const text = ctx.text;
  const msgs = briefLib.briefMessages({ message: text, history: ctx.history });
  const budget = ctx.settings.swarmBriefReasoningBudget;
  // every call of the brief is under the request's time limit; LIMITED when it came first (the request did not run)
  const ask = (m) => withLimit(ctx, ctx.reqDeadline, (sig) => chat(ctx, 'brief', m, budget, sig));
  const first = await ask(msgs);
  if (first.limited) return LIMITED;
  let raw = first.value;
  let p = briefLib.parseBrief(raw);
  if (!usableBrief(text, p)) {
    const again = [...msgs, { role: 'assistant', content: raw }, { role: 'user', content: briefLib.RETRY_JSON }];
    const second = await ask(again);
    if (second.limited) return LIMITED;
    raw = second.value;
    p = briefLib.parseBrief(raw);
    if (!usableBrief(text, p)) return null;
  }
  const need = briefLib.needsRetry(text, p);
  if (need.retry) {
    const again = [...msgs, { role: 'assistant', content: raw }, { role: 'user', content: briefLib.retryMessage(need.lost) }];
    const third = await ask(again);
    if (third.limited) return LIMITED;
    const raw2 = third.value;
    const p2 = briefLib.parseBrief(raw2);
    if (usableBrief(text, p2)) p = p2; // the repeat did not parse: keep the first brief
  }
  return briefLib.finalizeBrief(text, p);
}

async function projectInfoOf(ctx) {
  const info = typeof ctx.deps.projectInfo === 'function' ? await ctx.deps.projectInfo() : null;
  return isObj(info) ? info : {};
}

function sizeCtx(ctx, info) {
  const c = { needsProject: !!info.hasProject, materialChars: ctx.text.length, hasTests: !!info.hasTests };
  if (Number.isFinite(info.projectTokens)) c.projectTokens = info.projectTokens;
  if (Number.isFinite(info.contextTokens)) c.contextTokens = info.contextTokens;
  return c;
}

// Items with their "after" dependency first; stable otherwise; a cycle does not loop.
function orderItems(items) {
  const byN = new Map(items.map((it) => [it.n, it]));
  const seen = new Set();
  const out = [];
  const visit = (it) => {
    if (seen.has(it.n)) return;
    seen.add(it.n);
    const dep = byN.get(it.after);
    if (dep) visit(dep);
    out.push(it);
  };
  items.forEach(visit);
  return out;
}

// Cards with the cards they depend on first; a cycle does not loop.
function orderCards(cards) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const seen = new Set();
  const out = [];
  const visit = (c) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    for (const d of Array.isArray(c.depends) ? c.depends : []) {
      const dc = byId.get(d);
      if (dc) visit(dc);
    }
    out.push(c);
  };
  cards.forEach(visit);
  return out;
}

// ---------- scout ----------

// Summary references "path:line" are kept only when the file has that line. Anything else is dropped.
async function scoutRequest(ctx, brief) {
  if (typeof ctx.deps.scout !== 'function') return EMPTY_SCOUT;
  const items = brief.items.map((it) => `${it.n}. ${it.text}`).join('\n');
  let goal = `${brief.goal}\n${items}`.trim();
  try {
    if (typeof ctx.deps.mapOverview === 'function') {
      const mo = str(ctx.deps.mapOverview());
      if (mo) goal = `${mo}\n\n${goal}`;
    }
  } catch (e) {
    /* no overview: the goal is enough */
  }
  let r;
  try {
    const got = await withLimit(ctx, ctx.reqDeadline, (sig) => ctx.deps.scout({ goal, signal: sig }));
    if (got.limited) return EMPTY_SCOUT; // the time is up: an empty scout, the cards are then skipped by the limit
    r = got.value;
  } catch (e) {
    checkStop(ctx);
    return EMPTY_SCOUT; // a failed scout does not stop the request
  }
  checkStop(ctx);
  const summary = typeof r === 'string' ? r : str(isObj(r) ? r.summary : '');
  const facts = [];
  const paths = [];
  for (const m of summary.matchAll(REF_RE)) {
    const p = cardcheck.normPath(m[1]);
    if (!cardcheck.isSafePath(p)) continue;
    const line = Number(m[2]);
    let text = null;
    try {
      text = ctx.deps.read(p);
    } catch (e) {
      text = null;
    }
    if (typeof text !== 'string') continue;
    const rows = text.split('\n');
    if (!(line >= 1 && line <= rows.length)) continue;
    if (facts.some((f) => f.file === p && f.line === line)) continue;
    facts.push({ file: p, line, text: cutLine(rows[line - 1], SCOUT_LINE_MAX) });
    if (!paths.includes(p)) paths.push(p);
  }
  return { summary, facts, paths };
}

// ---------- questions ----------

function questionText(q, T) {
  const opts = q.options && q.options.length ? ` (${T.options}: ${q.options.join(' / ')})` : '';
  // a missing or irreversible question never says what the swarm would do without an answer
  const dflt = q.default && q.reason !== 'missing' && q.reason !== 'irreversible' ? `; ${T.fallback}: ${q.default}` : '';
  const head = q.item > 0 ? `${T.point} ${q.item}: ` : '';
  return cutLine(`${head}${q.why}${opts}${dflt}`);
}

// ---------- cards ----------

// A check the card validator takes as it is.
function checkValid(check) {
  const probe = {
    id: 'cprobe', parent: null, round: 1, owner_words: 'x', kind: 'fix', role: 'general', goal: 'x', status: 'new',
    items: [{ n: 1, text: 'x', quote: 'x', check, status: 'open', evidence: '', extra_checks: [] }],
    paths: [], facts: [], analogs: [], test_command: '', do_not_touch: [], assumptions: [], excluded: [],
    budget: null, result: null, verdict: null, createdAt: '',
  };
  return cardLib.validateCard(probe).ok;
}

// do_not_touch: texts from the brief, project rules, and the paths from the texts that exist.
function doNotTouchOf(ctx, brief) {
  const texts = (brief.do_not_touch || []).map((d) => oneLine(d.text || d.quote)).filter(Boolean);
  let rules = [];
  try {
    rules = typeof ctx.deps.projectRules === 'function' ? (ctx.deps.projectRules() || []) : [];
  } catch (e) {
    rules = [];
  }
  const found = [];
  for (const t of texts) {
    for (const m of t.match(PATH_RE) || []) {
      const p = cardcheck.normPath(m);
      // a folder counts too: do_not_touch then holds everything inside it
      if (cardcheck.isSafePath(p) && entryOf(ctx, p) !== null && !found.includes(p)) found.push(p);
    }
  }
  return uniq([...texts, ...rules.map(oneLine).filter(Boolean), ...found]);
}

// One card for a group of brief items. Items with a bad check get a judge check (owner on the small path).
// Pieces of a message: cut at line breaks and after [.!?;] followed by a space. [a, b) offsets, empty pieces left out.
function pieceSpans(text) {
  const spans = [];
  const re = /\n+|(?<=[.!?;])\s+/g;
  let last = 0;
  let m = re.exec(text);
  while (m) {
    spans.push([last, m.index]);
    last = m.index + m[0].length;
    m = re.exec(text);
  }
  spans.push([last, text.length]);
  return spans.filter(([a, b]) => text.slice(a, b).trim() !== '');
}

// A quote as a regex: its words in order, any spaces between, no case.
function quoteRe(q) {
  const words = oneLine(q).split(' ').filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return words.length ? new RegExp(words.join('\\s+'), 'gi') : null;
}

// [a, b) offsets of every match of the quote in text.
function quoteSpans(text, q) {
  const re = quoteRe(q);
  const out = [];
  if (!re) return out;
  let m = re.exec(text);
  while (m) {
    out.push([m.index, m.index + m[0].length]);
    m = re.exec(text);
  }
  return out;
}

// Joining words ('and', 'и', ...) left at the end or the start of a piece after a cut.
const JOIN = 'и|а\\s+также|and|і|та';
const TRAIL_JOIN_RE = new RegExp(`(?:,\\s*|\\s+)(?:${JOIN})\\s*,?\\s*(?=[.!?;:]|$)`, 'giu');
const LEAD_JOIN_RE = new RegExp(`^(?:${JOIN})\\s+`, 'iu');
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

// A cut piece without its dangling joining words: "Поправь скин и ." -> "Поправь скин.". '' when no word is left.
function tidyPiece(text) {
  let out = text;
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(TRAIL_JOIN_RE, '');
    if (next === out) break;
    out = next;
  }
  out = out.trim().replace(LEAD_JOIN_RE, '').trim();
  return WORD_CHAR_RE.test(out) ? out : '';
}

// The owner's words without the held (gate) quotes. A piece that holds one is cut out; a piece that also holds a quote
// of an item that may run keeps its other text. null when a held quote is not in the text, or nothing is left.
function ownWordsWithout(text, gateQuotes, otherQuotes) {
  const src = String(text);
  const cut = [];
  for (const q of gateQuotes) {
    const found = quoteSpans(src, q);
    if (!found.length) return null;
    cut.push(...found);
  }
  const other = otherQuotes.flatMap((q) => quoteSpans(src, q));
  const hits = (a, b, list) => list.some(([s, e]) => s < b && e > a);
  const pieces = [];
  for (const [a, b] of pieceSpans(src)) {
    if (!hits(a, b, cut)) {
      pieces.push(src.slice(a, b));
      continue;
    }
    if (!hits(a, b, other)) continue;
    let rest = '';
    let pos = a;
    for (const [s, e] of cut.filter(([s0, e0]) => s0 < b && e0 > a).sort((x, y) => x[0] - y[0])) {
      const s2 = Math.max(s, a);
      if (s2 > pos) rest += src.slice(pos, s2);
      pos = Math.max(pos, Math.min(e, b));
    }
    rest += src.slice(pos, b);
    const kept = tidyPiece(rest);
    if (kept !== '') pieces.push(kept);
  }
  const out = pieces.join(' ').trim();
  return out === '' ? null : out;
}

function buildCard(ctx, sp, o) {
  const items = sp.items.map((it) => {
    let check = it.check;
    if (!checkValid(check)) {
      check = o.route === 'small-fix' ? { type: 'owner', value: it.text } : { type: 'judge', value: it.text };
    }
    // no test command in the project: nothing runs, the item is checked by reading the code
    if (check.type === 'test' && !o.info.testCommand) check = { type: 'judge', value: it.text };
    return { n: it.n, text: it.text, quote: it.quote, check };
  });
  const goal = o.only && oneLine(o.brief.goal) ? cutLine(o.brief.goal, 300) : cutLine(sp.items.map((it) => it.text).join('; '), 300);
  const card = cardLib.createCard({
    parent: ctx.parent,
    owner_words: ctx.text,
    kind: o.brief.kind,
    goal,
    items,
    paths: o.scout.paths,
    facts: o.scout.facts,
    test_command: o.info.testCommand || '',
    do_not_touch: o.dnt,
    assumptions: [],
    excluded: [],
    budget: null,
    lost_line: (o.brief && o.brief.lostLine) || '',
  }, { now: new Date(nowOf(ctx)), agentOn: !!o.info.agentOn });
  card.route = o.route;
  card.depends = [];
  card.roll = { files: {}, rolled: [], kept: [], unknown: [] };
  if (sp.reason) card.reason = sp.reason;
  if (sp.gate) card.gate = sp.gate;
  if (!cardLib.validateCard(card, { maxRounds: ctx.settings.swarmMaxRounds }).ok) card.reason = 'invalid';
  return { card, items: sp.items };
}

// Saves a card at once: the file is always the latest state.
function put(ctx, c) {
  const i = ctx.cards.findIndex((x) => x.id === c.id);
  if (i >= 0) ctx.cards[i] = c;
  else ctx.cards.push(c);
  ctx.store.save(c);
  return c;
}

function byId(ctx, id) {
  return ctx.cards.find((x) => x.id === id);
}

// ---------- executor and files ----------

function edList(a) {
  return uniq((Array.isArray(a) ? a : []).filter((x) => typeof x === 'string').map(cardcheck.normPath));
}

// Files of a run that was cut off and cannot be rolled back (see recoverRun).
function lostOf(c) {
  return Array.isArray(c.roll && c.roll.lost) ? c.roll.lost : [];
}

// The writes of one run: [{path, before, after}] with sha1 of the text, null for no file; before undefined = not known.
// Only a list of writes is checked; without it the touch is the same as before.
function writesOf(v) {
  if (!Array.isArray(v)) return null;
  return v.filter((w) => isObj(w) && typeof w.path === 'string').map((w) => ({
    path: cardcheck.normPath(w.path),
    before: w.before === undefined ? undefined : (typeof w.before === 'string' ? w.before : null),
    after: typeof w.after === 'string' ? w.after : null,
  })).filter((w) => w.path);
}

const hashOf = (text) => (typeof text === 'string' ? crypto.createHash('sha1').update(text, 'utf8').digest('hex') : null);

// The files the executor touched: orig is the state at the start of this card; undefined means no copy.
// writes (optional): each write must start from the state the previous one left; a mismatch means the owner changed the file.
function touch(ctx, c, snap, edits, writes) {
  const files = c.roll.files;
  const paths = writes ? uniq([...edits, ...writes.map((w) => w.path)]) : edits;
  for (const p of paths) {
    if (files[p]) continue;
    const o = snap.read(p);
    const e = { left: null, foreign: false };
    if (o === undefined || lostOf(c).includes(p)) e.orig_unknown = true;
    else e.orig = o;
    files[p] = e;
  }
  for (const p of paths) files[p].left = readNow(ctx, p);
  if (!writes) return;
  for (const w of writes) {
    const e = files[w.path];
    if (e.hash === undefined && !e.orig_unknown) e.hash = hashOf(e.orig);
    if (e.hash !== undefined && w.before !== undefined && w.before !== e.hash) e.foreign = true;
    e.hash = w.after;
  }
  // after the run: the file must still be what the last write left
  for (const p of paths) {
    const e = files[p];
    if (e.hash !== undefined && hashOf(readNow(ctx, p)) !== e.hash) e.foreign = true;
  }
}

// A file that differs from what this card left in it was changed by the owner or someone else.
function markForeign(ctx, c) {
  for (const [p, e] of Object.entries(c.roll.files)) {
    if (!e.foreign && readNow(ctx, p) !== e.left) e.foreign = true;
  }
}

function capture(ctx, c) {
  const files = new Map();
  for (const p of Object.keys(c.roll.files)) files.set(p, readNow(ctx, p));
  return files;
}

// One executor run. The run gets its own signal: the owner's stop or the time limit. A time limit is not a stop:
// what is there goes to the checks.
async function execute(ctx, c, snap, cardDeadline, guard = null) {
  const limit = Math.min(cardDeadline, ctx.reqDeadline);
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, Math.max(0, limit - nowOf(ctx)));
  const onOwner = () => ac.abort();
  if (ctx.signal) {
    if (ctx.signal.aborted) ac.abort();
    else ctx.signal.addEventListener('abort', onOwner);
  }
  let out;
  try {
    const r = await ctx.deps.run({ card: c, text: cardLib.render(c, 'executor'), signal: ac.signal, deadlineMs: limit, ...(guard ? { guard } : {}) });
    out = { report: str(isObj(r) ? r.report : ''), edits: edList(isObj(r) ? r.edits : null), writes: writesOf(isObj(r) ? r.writes : null), steps: numOf(isObj(r) ? r.steps : 0), err: null };
  } catch (e) {
    out = { report: '', edits: edList(isObj(e) ? e.edits : null), writes: writesOf(isObj(e) ? e.writes : null), steps: 0, err: e };
  } finally {
    clearTimeout(timer);
    if (ctx.signal) ctx.signal.removeEventListener('abort', onOwner);
  }
  touch(ctx, c, snap, out.edits, out.writes);
  delete c.roll.running;
  put(ctx, c);
  checkStop(ctx);
  if (timedOut) out.err = null;
  return out;
}

// The state the card started from: its own copy for the files it touched, else the snapshot's copy.
function originalOf(c, snap) {
  return (p) => {
    if (lostOf(c).includes(p)) return undefined;
    if (Object.prototype.hasOwnProperty.call(c.roll.files, p)) {
      const e = c.roll.files[p];
      return e.orig_unknown ? undefined : e.orig;
    }
    return snap.read(p);
  };
}

// Changed files for the checks: the snapshot's list, plus the card's own files that differ from their start state.
function changedOf(ctx, c, snap) {
  const orig = originalOf(c, snap);
  const out = new Map();
  const list = snap.listChanged();
  for (const x of Array.isArray(list) ? list : []) {
    if (isObj(x) && typeof x.path === 'string') out.set(x.path, x.status);
  }
  for (const p of Object.keys(c.roll.files)) {
    const o = orig(p);
    const cur = readNow(ctx, p);
    if (cur === o) continue;
    out.set(p, cur === null ? 'deleted' : (o === null ? 'added' : 'modified'));
  }
  return [...out].map(([path, status]) => ({ path, status }));
}

function checkDeps(ctx, snap, c) {
  const d = ctx.deps;
  const fwd = (name) => (typeof d[name] === 'function' ? (...a) => d[name](...a) : undefined);
  // The start state of the card for the test on the original: not known for some file, or a run was cut off: no run.
  const originalsOf = () => {
    const orig = originalOf(c, snap);
    const out = {};
    for (const p of Object.keys(c.roll.files)) {
      const o = orig(p);
      if (o === undefined) return null;
      out[p] = o;
    }
    return out;
  };
  return {
    runTest: fwd('runTest'),
    runCmd: fwd('runCmd'),
    runTestFile: fwd('runTestFile'),
    runTestOnOrig: typeof d.runTestOnOrig !== 'function' ? undefined : async (rel) => {
      const originals = originalsOf();
      const r = !originals || lostOf(c).length > 0 || c.roll.blind
        ? { ran: false, output: '', reason: 'other' }
        : await d.runTestOnOrig(rel, { originals, snap });
      if (r && r.ran === false) {
        ctx.origNotRun += 1;
        if (r.reason === 'deps') ctx.origNotRunDeps += 1;
      }
      return r;
    },
    readFile: (p) => readNow(ctx, p),
    listChanged: () => changedOf(ctx, c, snap),
    ownEdits: () => Object.keys(c.roll.files),
  };
}

// The checker reads the changed files and the card paths from one snapshot of the files; before is the card's start state.
async function runChecker(ctx, c, orig, changedNow, edits, checks, previous, cardDeadline) {
  const outside = Array.isArray(c.roll.outside) ? c.roll.outside : [];
  const changed = uniq([...changedNow, ...edits]).filter((p) => cardcheck.isSafePath(p) && (edits.includes(p) || !outside.includes(p)));
  const paths = uniq([...changed, ...c.paths]).filter((p) => cardcheck.isSafePath(p));
  const slepok = new Map();
  for (const p of paths) slepok.set(p, readNow(ctx, p));
  const diffs = changed.map((p) => ({ path: p, before: orig(p) || '', after: slepok.get(p) || '' }));
  const files = paths.filter((p) => typeof slepok.get(p) === 'string').map((p) => ({ path: p, text: slepok.get(p) }));
  const input = checkerLib.checkerInput({
    card: c, diffs, files, checks, budget: ctx.settings.checkerBudgetTokens, previous, changed: edits,
  });
  const messages = [
    { role: 'system', content: checkerLib.CHECKER_SYSTEM },
    { role: 'user', content: input.text },
  ];
  const readFile = (p) => (slepok.has(p) ? slepok.get(p) : null);
  let judged = null;
  // the checker's call is under the card's limit and the request's; a limit reached counts as an unreadable checker
  const limitAt = Math.min(cardDeadline, ctx.reqDeadline);
  for (let attempt = 0; attempt < 2 && !judged; attempt += 1) {
    let reply = '';
    try {
      const got = await withLimit(ctx, limitAt, (sig) => chat(ctx, 'checker', messages, undefined, sig));
      if (got.limited) break;
      reply = got.value;
    } catch (e) {
      if (e instanceof Stop) throw e;
      reply = '';
    }
    const j = checkerLib.judge({ reply, card: c, shown: input.shown, checks, readFile, previous, changed: edits, before: orig, changedNow });
    if (!j.error) judged = j;
  }
  if (!judged) {
    emit(ctx, { phase: 'checker-unreadable', card: c.id });
    return null;
  }
  return { items: judged.items, sideEffects: judged.sideEffects };
}

// Lines of the failed checks and the proven checker faults go to the card's excluded list (not the executor's report).
function addExcluded(c, checks, checkerItems) {
  const lines = [];
  for (const ch of checks) {
    if (ch.ok !== false) continue;
    lines.push(`${ch.n > 0 ? `пункт ${ch.n}` : 'общая проверка'}: ${ch.type}${ch.name ? ` (${ch.name})` : ''}: ${ch.tail}`);
  }
  for (const it of checkerItems) {
    if (it.status !== 'fail' || it.proven !== true) continue;
    lines.push(`пункт ${it.n}: проверяющий: ${it.file || ''}${it.line ? `:${it.line}` : ''} «${it.quote || ''}» — ${it.note || ''}`);
  }
  const excluded = Array.isArray(c.excluded) ? c.excluded.slice() : [];
  for (const line of lines) {
    if (excluded.includes(line)) {
      const label = line.slice(0, line.indexOf(':'));
      const note = `${label}: ${NOTE_RETURNED}`;
      if (!excluded.includes(note)) excluded.push(note);
    } else {
      excluded.push(line);
    }
  }
  return { ...c, excluded };
}

// HEAD of the git repository now (from the files). null when there is no git or the function is not given.
function headOf(ctx) {
  try {
    const h = typeof ctx.deps.gitHead === 'function' ? ctx.deps.gitHead() : null;
    return typeof h === 'string' && h ? h : null;
  } catch (e) {
    return null;
  }
}

// The names a red start run points at: its failed test names and the test file names without .test/.spec.
function redNamesOf(output) {
  const names = cardcheck.failedTestNames(output).map((x) => x.toLowerCase());
  const lines = str(output).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // spec names the file on "test at <file>:1:1", the line before the test; a TODO test there is not a failure
    if (!/not ok|[✖✕]|FAILED|location:|^\s*test at /.test(line)) continue;
    if (/^\s*test at /.test(line) && /⚠|#\s*(TODO|SKIP)\b/.test(lines[i + 1] || '')) continue;
    for (const m of line.matchAll(/([\w.\-/\\]+?)\.(?:test|spec)\.[cm]?[jt]sx?/g)) {
      const base = m[1].split(/[\\/]/).pop().toLowerCase();
      if (base && !names.includes(base)) names.push(base);
    }
  }
  return names;
}

// Whether the project's tests were green before the card: one run per card. null: no test command or no run.
// A red start keeps its failed names in roll.baselineNames (the item that they name may prove its own fix).
async function baselineOf(ctx, c) {
  if (!c.test_command || typeof ctx.deps.runTest !== 'function') return null;
  try {
    const r = await ctx.deps.runTest();
    if (!isObj(r) || r.ran === false) return null;
    if (r.ok === true) return true;
    if (r.ok === false) {
      c.roll.baselineNames = redNamesOf(r.output);
      return false;
    }
    return null;
  } catch (e) {
    if (e instanceof Stop) throw e;
    return null;
  }
}

// What the card changed that is not its own edits (commands, the owner), and a new git commit: told, never rolled back.
function noteEnd(ctx, c, snap) {
  const untracked = [];
  let list = [];
  try {
    list = snap.listChanged();
  } catch (e) {
    list = [];
  }
  for (const x of Array.isArray(list) ? list : []) {
    if (!isObj(x) || typeof x.path !== 'string') continue;
    const p = cardcheck.normPath(x.path);
    if (p && !Object.prototype.hasOwnProperty.call(c.roll.files, p) && !untracked.includes(p)) untracked.push(p);
  }
  c.roll.untracked = untracked;
  const head = headOf(ctx);
  c.roll.newCommit = head && head !== (c.roll.head || null) ? head.slice(0, 7) : null;
}

// The card did not pass and is not rolled back: its files stay as they are, the status is failed.
function keepCard(c) {
  c.roll.keptEdits = Array.isArray(c.result && c.result.files_changed) && c.result.files_changed.length > 0;
  c.status = 'failed';
  return c;
}

// A card that did not pass goes back only when it broke the project's tests (green before the card) or changed
// what do_not_touch forbids. Otherwise its files stay.
function finishFailed(ctx, c, best, verdict, checks) {
  // every test check runs the project tests: any red one means the tests are red now
  const redNow = checks.some((x) => x.type === 'test' && x.ok === false && x.name !== 'executor' && !x.test_file);
  const forbidden = checks.some((x) => x.n === 0 && x.name === 'do_not_touch' && x.ok === false);
  if ((c.roll.baseline === true && redNow) || forbidden) return rollbackCard(ctx, c, best, verdict);
  const kept = keepCard(c);
  restoreShared(ctx, kept);
  return kept;
}

// (No.5): a failed card that is kept gives back the files an accepted card of the same request changed too:
// the state at the start of this card (roll.files[p].orig), only where the file is still what the executor left in it.
// The names go to roll.restored (the owner's line). Other files stay as they are.
function restoreShared(ctx, c) {
  const accepted = typeof ctx.store.byParent === 'function' ? ctx.store.byParent(c.parent) : [];
  const shared = new Set(accepted.filter((x) => isObj(x) && x.id !== c.id && x.status === 'accepted')
    .flatMap((x) => Object.keys((x.roll && x.roll.files) || {})));
  const restored = [];
  for (const [p, e] of Object.entries(c.roll.files)) {
    if (!shared.has(p) || e.orig_unknown || e.orig === undefined) continue;
    const cur = readNow(ctx, p);
    if (cur !== e.left || cur === e.orig) continue;
    try {
      if (e.orig === null) ctx.deps.remove(p);
      else ctx.deps.write(p, e.orig);
      restored.push(p);
    } catch (err) {
      /* could not be written back: it stays as it is */
    }
  }
  if (restored.length) {
    c.roll.restored = restored;
    if (c.result && Array.isArray(c.result.files_changed)) c.result.files_changed = c.result.files_changed.filter((p) => !restored.includes(p));
  }
  return restored;
}

// Undoes the files of this card: only files it touched, only if nobody else changed them since its last round.
// A file that stays as it is (foreign, unknown, failed write or remove) means the verdict does not say "rolled back".
function rollbackCard(ctx, c, best, verdict) {
  const T = ctx.T;
  const rolled = [];
  const kept = [];
  const unknown = [];
  const remain = [];
  const lost = lostOf(c);
  const blindLeft = !!(c.roll.interrupted && c.roll.blind);
  for (const [p, e] of Object.entries(c.roll.files)) {
    const cur = readNow(ctx, p);
    if (cur !== e.left) e.foreign = true;
    if (e.orig_unknown) {
      unknown.push(p);
      remain.push(p);
      continue;
    }
    const target = best && best.files.has(p) ? best.files.get(p) : e.orig;
    // at the start state and nothing to restore: nothing to roll back, nothing to report
    if (cur === e.orig && (e.foreign || cur === target)) continue;
    if (e.foreign) {
      kept.push(p);
      if (cur !== e.orig) remain.push(p);
      continue;
    }
    if (cur !== target) {
      try {
        if (target === null) ctx.deps.remove(p);
        else ctx.deps.write(p, target);
        rolled.push(p);
      } catch (err) {
        kept.push(p); // could not be written back: it stays as it is, the other files go on
      }
    }
    if (readNow(ctx, p) !== e.orig) remain.push(p);
  }
  for (const p of lost) remain.push(p);
  c.roll.rolled = rolled;
  c.roll.kept = kept;
  c.roll.unknown = unknown;
  const base = best ? best.result : c.result;
  c.result = { ...(isObj(base) ? base : {}), files_changed: uniq(remain) };
  const untrackedLeft = (Array.isArray(c.roll.untracked) && c.roll.untracked.length > 0) || !!c.roll.newCommit;
  const left = kept.length > 0 || unknown.length > 0 || lost.length > 0 || blindLeft || untrackedLeft;
  let v2;
  if (best) {
    const items = best.verdict.items.map((v) => (left && v.status === 'done'
      ? { ...v, status: 'unchecked', by: 'none', evidence: T.stillLeft }
      : v));
    v2 = { ...best.verdict, items, accepted: false };
  } else {
    v2 = {
      items: c.items.map((it) => ({ n: it.n, status: 'failed', by: 'code', evidence: left ? T.stillLeft : T.rolledBack })),
      side_effects: verdict.side_effects || [],
      blockers: verdict.blockers || [],
      accepted: false,
    };
  }
  const next = cardLib.applyVerdict(c, v2);
  next.status = 'failed';
  emit(ctx, { phase: 'rollback', card: c.id, rolled, kept, unknown, target: best ? 'best' : 'orig' });
  return next;
}

// The FAIL items of a checker answer as one key (the same key twice: the same fail).
function failKey(items) {
  return (Array.isArray(items) ? items : []).filter((x) => isObj(x) && x.status === 'fail')
    .map((x) => `${x.n}|${x.file}|${x.quote}`).sort().join('\n');
}

// The proven fails of the last checker answer the card has (kept in roll.checker, on disk).
function priorFails(c) {
  const last = Array.isArray(c.roll.checker) ? c.roll.checker : [];
  return last.filter((x) => isObj(x) && x.status === 'fail' && x.proven === true);
}

// A run cut off by a dead process left roll.running. What differs from its manifest now is lost: it is not rolled back.
// Nothing in the project is written or removed here.
function recoverRun(ctx, c, snap) {
  const m0 = isObj(c.roll.running.manifest) ? c.roll.running.manifest : null;
  const m1 = typeof snap.manifest === 'function' ? snap.manifest() : null;
  const lost = [];
  if (m0 && isObj(m1)) {
    for (const p of new Set([...Object.keys(m0), ...Object.keys(m1)])) {
      if (m0[p] !== m1[p]) lost.push(p);
    }
  } else {
    c.roll.blind = true;
  }
  c.roll.lost = uniq([...lostOf(c), ...lost]);
  for (const p of c.roll.lost) {
    const e = c.roll.files[p];
    if (e) {
      delete e.orig;
      e.orig_unknown = true;
    }
  }
  c.roll.interrupted = true;
  delete c.roll.running;
  put(ctx, c);
}

// One card, rounds until accepted, failed, or blocked. A stop leaves the card as it is (status running).
// The project files the snapshot sees as changed now (project-relative, '/').
function changedNow(snap) {
  let list = [];
  try {
    list = snap.listChanged();
  } catch (e) {
    list = [];
  }
  return uniq((Array.isArray(list) ? list : []).filter((x) => isObj(x) && typeof x.path === 'string').map((x) => cardcheck.normPath(x.path)));
}

async function runCard(ctx, c0) {
  let c = c0;
  const snap = ctx.deps.snapshot();
  try {
    checkStop(ctx);
    delete c.roll.stoppedFiles;
    if (isObj(c.roll.running)) recoverRun(ctx, c, snap);
    if (c.roll.baseline === undefined) {
      c.roll.baseline = await baselineOf(ctx, c);
      c = put(ctx, c);
    }
    if (c.roll.head === undefined) {
      c.roll.head = headOf(ctx);
      c = put(ctx, c);
    }
    const cardDeadline = nowOf(ctx) + ctx.settings.swarmCardMaxMinutes * MINUTE;
    // the guard of this card: no overwrite or delete without a saved copy, unless the owner said yes to those paths
    const projectRoot = typeof ctx.deps.projectRoot === 'function' ? ctx.deps.projectRoot() : null;
    const guard = projectRoot ? createGuard({ root: projectRoot, snap, allow: Array.isArray(c.guard_allow) ? c.guard_allow : [], ...(typeof ctx.deps.guardOptions === 'function' ? ctx.deps.guardOptions() : {}) }) : null;
    delete c.reason;
    let best = null;
    for (;;) {
      markForeign(ctx, c);
      c.status = 'running';
      c.roll.running = { manifest: typeof snap.manifest === 'function' ? snap.manifest() : null };
      c = put(ctx, c);
      const roundStart = nowOf(ctx);
      emit(ctx, { phase: 'card-start', card: c.id, round: c.round });
      const ex = await execute(ctx, c, snap, cardDeadline, guard);
      c = put(ctx, c);
      const edits = ex.edits;
      const res = await cardcheck.runChecks(c, checkDeps(ctx, snap, c));
      c.roll.outside = uniq([...(Array.isArray(c.roll.outside) ? c.roll.outside : []), ...res.outside]);
      c = put(ctx, c);
      checkStop(ctx);
      const checks = res.checks.slice();
      if (ex.err) checks.push({ n: 0, type: 'test', ok: false, name: 'executor', tail: errText(ex.err) });
      c = put(ctx, cardLib.applyResult(c, {
        report: ex.report,
        files_changed: edits,
        tests_added: res.tests_added,
        checks,
        seconds: (nowOf(ctx) - roundStart) / 1000,
        steps: ex.steps,
      }));
      const refused = guard ? guard.refused() : [];
      if (refused.length) {
        // the executor touched or asked for files it may not change without a yes: the card waits for the owner, no item is done
        for (const it of Array.isArray(c.items) ? c.items : []) if (it && it.status === 'done') it.status = 'open';
        c.guard_refused = refused;
        c.status = 'new';
        c.reason = 'question';
        c.gate = 'irreversible';
        const question = `${ctx.T.guardYes} ${refused.join(', ')}`;
        c.questions = [question];
        ctx.questions = uniq([...(Array.isArray(ctx.questions) ? ctx.questions : []), question]);
        c = put(ctx, c);
        noteEnd(ctx, c, snap);
        emit(ctx, { phase: 'card-guard', card: c.id, files: refused });
        return c;
      }
      let checkerItems = [];
      let sideEffects = [];
      let fresh = false;
      const anyFail = checks.some((x) => x.ok === false);
      const hasProof = checks.some((x) => x.proof === true && x.ok === true);
      const prevFail = failKey(c.roll.checker);
      // a small fix with one item and a test proof needs no checker; with more items each item needs its own PASS
      if ((c.route !== 'small-fix' || !hasProof || (c.items || []).length > 1) && ctx.settings.swarmChecker && !anyFail) {
        const judged = await runChecker(ctx, c, originalOf(c, snap), res.files_changed, edits, checks, c.roll.checker, cardDeadline);
        if (judged) {
          checkerItems = judged.items;
          sideEffects = judged.sideEffects;
          fresh = true;
          c.roll.checker = judged.items;
        }
      }
      // No fresh answer (not asked for another reason, unreadable, off): the proven fails of the last answer still stand.
      const carried = fresh || anyFail ? [] : priorFails(c);
      const verdict = cardLib.computeVerdict(c, fresh ? checkerItems : carried, { sideEffects });
      c = put(ctx, cardLib.applyVerdict(c, verdict));
      const doneN = verdict.items.filter((x) => x.status === 'done').length;
      if (verdict.blockers.length === 0 && doneN > 0 && (!best || doneN >= best.done)) {
        best = { done: doneN, files: capture(ctx, c), verdict, result: c.result };
      }
      if (verdict.accepted) {
        noteEnd(ctx, c, snap);
        c.status = 'accepted';
        c = put(ctx, c);
        emit(ctx, { phase: 'card-accepted', card: c.id });
        return c;
      }
      const violated = verdict.items.some((x) => x.status === 'failed' || x.status === 'disputed') || verdict.blockers.length > 0;
      const now = nowOf(ctx);
      const timeLeft = now < cardDeadline && now < ctx.reqDeadline;
      // (No.5): the second round ends with the same checker FAIL as the round before, green tests and no file
      // changed by the executor in this round: no third round (the card ends as after the last round)
      const sameFail = c.round >= 2 && edits.length === 0 && !checks.some((x) => x.ok === false) && fresh
        && failKey(checkerItems) !== '' && failKey(checkerItems) === prevFail;
      if (violated && c.round <= ctx.settings.swarmMaxRounds && timeLeft && !sameFail) {
        c = addExcluded(c, checks, checkerItems);
        c.round += 1;
        c.status = 'returned';
        c = put(ctx, c);
        emit(ctx, { phase: 'card-returned', card: c.id, round: c.round });
        continue;
      }
      if (!violated) {
        noteEnd(ctx, c, snap);
        c.status = 'blocked';
        c.reason = 'unverified';
        c = put(ctx, c);
        emit(ctx, { phase: 'card-unverified', card: c.id });
        return c;
      }
      noteEnd(ctx, c, snap);
      c = put(ctx, finishFailed(ctx, c, best, verdict, checks));
      emit(ctx, { phase: 'card-failed', card: c.id });
      return c;
    }
  } catch (e) {
    if (e instanceof Stop) {
      // the files the card changed up to the stop, for the reply (the card keeps its state)
      c.roll.stoppedFiles = changedNow(snap);
      put(ctx, c);
    }
    throw e;
  } finally {
    if (typeof snap.release === 'function') snap.release();
  }
}

function runnable(c) {
  return (c.status === 'new' || c.status === 'running' || c.status === 'returned') && c.reason !== 'question' && c.reason !== 'invalid' && c.reason !== 'declined';
}

function depBlocked(ctx, c) {
  for (const d of Array.isArray(c.depends) ? c.depends : []) {
    const dc = byId(ctx, d);
    if (dc && (dc.status === 'failed' || dc.status === 'new')) return true;
  }
  return false;
}

function skip(ctx, c, reason) {
  c.status = 'new';
  c.reason = reason;
  put(ctx, c);
  emit(ctx, { phase: 'card-skipped', card: c.id, reason });
}

// Cards one by one in order. A card waits for its dependency; a failed dependency or a time limit skips it.
async function runAll(ctx) {
  for (const id of ctx.cards.map((c) => c.id)) {
    checkStop(ctx);
    const c = byId(ctx, id);
    if (!c || !runnable(c)) continue;
    if (nowOf(ctx) >= ctx.reqDeadline) {
      skip(ctx, c, 'time');
      continue;
    }
    if (depBlocked(ctx, c)) {
      skip(ctx, c, 'dependency');
      continue;
    }
    await runCard(ctx, c);
  }
}

// ---------- result ----------

function countDone(cards) {
  let done = 0;
  let total = 0;
  for (const c of cards) {
    const ok = new Set(((c.verdict && c.verdict.items) || []).filter((v) => isObj(v) && v.status === 'done').map((v) => v.n));
    for (const it of c.items || []) {
      total += 1;
      if (ok.has(it.n)) done += 1;
    }
  }
  return { done, total };
}

function statusOf(cards, done, total) {
  if (cards.some((c) => c.reason === 'question' && c.status === 'new')) return 'waiting';
  if (total > 0 && done === total) return 'done';
  return done > 0 ? 'partial' : 'nothing';
}

// Owner-facing lines: code only. Executor words go to quotes, never to lines.
function linesOf(ctx, cards, lost, done, total) {
  const T = ctx.T;
  const reasonText = { time: T.time, dependency: T.dep, invalid: T.invalid };
  const out = cardLib.finalLines(cards, { language: ctx.lang });
  // part of the request was not taken: the total line does not say all is done; the lost parts are named to the owner
  if (lost) {
    if (out.length) out[0] = T.partial(done, total);
    out.push(lost);
  }
  for (const q of ctx.questions) out.push(`${T.ask}: ${q}`);
  for (const c of cards) {
    const nums = (c.items || []).map((it) => it.n).join(', ');
    if (c.status === 'new' && c.reason === 'declined') {
      out.push(`${T.declined}: ${T.point} ${nums}`);
    } else if (c.status === 'new' && c.reason === 'question') {
      if (!ctx.questions.length) out.push(`${T.notStarted} (${T.wait}): ${T.point} ${nums}`);
    } else if (c.status === 'new') {
      out.push(`${T.notStarted} (${reasonText[c.reason] || T.stop}): ${T.point} ${nums}`);
    } else if (c.status === 'running') {
      out.push(`${T.stoppedDuring}: ${T.point} ${nums}`);
    }
    if (c.gate === 'irreversible' && c.status === 'new' && c.reason === 'question') out.push(`${T.needYes}: ${T.point} ${nums}`);
    const r = c.roll || {};
    if (Array.isArray(r.rolled) && r.rolled.length) out.push(`${T.rolled}: ${r.rolled.join(', ')}`);
    if (Array.isArray(r.kept) && r.kept.length) out.push(`${T.kept}: ${r.kept.join(', ')}`);
    if (Array.isArray(r.restored) && r.restored.length) out.push(`${T.restored}${r.restored.join(', ')}`);
    if (Array.isArray(r.unknown) && r.unknown.length) out.push(`${T.noOrig}: ${r.unknown.join(', ')}`);
    if (Array.isArray(r.outside) && r.outside.length) out.push(`${T.outside}: ${r.outside.join(', ')}`);
    if (Array.isArray(r.untracked) && r.untracked.length) out.push(`${T.untracked}: ${r.untracked.join(', ')}`);
    if (r.newCommit) out.push(`${T.newCommit}: ${r.newCommit}`);
    if (r.keptEdits && c.status === 'failed') out.push(`${T.leftEdits}: ${(c.result.files_changed || []).join(', ')}`);
    if (r.interrupted && Array.isArray(r.lost) && r.lost.length) out.push(`${T.interrupted}: ${r.lost.join(', ')}`);
    if (r.interrupted && r.blind) out.push(`${T.interruptedUnknown}: ${T.point} ${nums}`);
    const side = c.verdict && Array.isArray(c.verdict.side_effects) ? c.verdict.side_effects : [];
    if (side.length) out.push(`${T.side}: ${side.join('; ')}`);
  }
  return out.map((l) => cutLine(l));
}

// The owner's line for the request parts the brief did not take: kept on the cards, so a resume has it too.
function lostLineOfCards(cards) {
  const c = cards.find((x) => isObj(x) && typeof x.lost_line === 'string' && x.lost_line);
  return c ? c.lost_line : '';
}

// After a stop: the files the request changed so far, and how to go on.
function stopLines(ctx, cards) {
  const files = uniq(cards.flatMap((c) => [...Object.keys((c.roll && c.roll.files) || {}), ...((c.roll && c.roll.stoppedFiles) || [])]));
  return [`${ctx.T.stoppedFiles}: ${files.length ? files.join(', ') : ctx.T.noFiles}. ${ctx.T.goOn}`];
}

function finish(ctx, path, wasStopped) {
  const cards = ctx.cards;
  const { done, total } = countDone(cards);
  const lost = lostLineOfCards(cards);
  let status = wasStopped ? 'stopped' : statusOf(cards, done, total);
  // a request with a part not taken is never 'done'
  if (lost && status === 'done') status = 'partial';
  emit(ctx, { phase: 'final', status, done, total, origNotRun: ctx.origNotRun, origNotRunDeps: ctx.origNotRunDeps });
  const lines = linesOf(ctx, cards, lost, done, total);
  if (wasStopped) lines.push(...stopLines(ctx, cards));
  return {
    path,
    status,
    done,
    total,
    parent: ctx.parent,
    lines,
    // A general card answers the owner: its report goes out whole. An agent card's report stays in its result.
    quotes: cards.filter((c) => c.role === 'general' && c.result && c.result.report).map((c) => c.result.report),
    cards,
    questions: ctx.questions.slice(),
  };
}

// ---------- flows ----------

// A request with a resume id: cards are read from disk; no brief is parsed again.
async function resumeRequest(ctx) {
  const cards = ctx.store.byParent(ctx.resume);
  if (!cards.length) {
    // the owner's words (the answer) give the language when the request has no text of its own
    const T = TEXTS[detectLanguage(str(ctx.answers) || ctx.text)] || TEXTS.English;
    return { path: 'swarm', status: 'nothing', parent: ctx.parent, lines: [T.nothingToGo], quotes: [], cards: [], questions: [] };
  }
  ctx.cards = orderCards(cards);
  if (!ctx.text) {
    ctx.text = str(ctx.cards[0].owner_words);
    ctx.lang = detectLanguage(ctx.text);
    ctx.T = textsFor(ctx.lang, Boolean(ctx.deps.inCopy));
  }
  if (ctx.answers !== null) {
    // a plain cancel ("отмени", "забудь", "не надо") declines every waiting card, whatever the question
    const cancel = cancelOf(ctx.answers);
    // a bare go-ahead is a yes when the chat has one live question
    const liveQuestions = uniq(ctx.cards.filter((x) => x.reason === 'question').flatMap((x) => (Array.isArray(x.questions) ? x.questions : [])));
    const consent = consentOf(ctx.answers) === 'unclear' && bareGoOf(ctx.answers) && liveQuestions.length === 1 ? 'yes' : consentOf(ctx.answers);
    // A card without a gate hears the answer only when the request has no gate card, or when it waited for a question.
    const hasGate = ctx.cards.some((x) => !!x.gate);
    for (const c of ctx.cards) {
      const waiting = c.reason === 'question';
      if (cancel && waiting) {
        c.reason = 'declined';
        put(ctx, c);
        continue;
      }
      let answer = ctx.answers;
      // a no to a question that is not about an irreversible action: the negative option of the question is the answer, or the card is declined
      if (waiting && consent === 'no' && c.gate !== 'irreversible') {
        const neg = negativeOptionOf(c.questions);
        if (neg) answer = neg;
        else {
          c.reason = 'declined';
          put(ctx, c);
          continue;
        }
      }
      if (c.gate || !hasGate || waiting) {
        c.assumptions = [...(Array.isArray(c.assumptions) ? c.assumptions : []), `owner answered: ${answer}`];
      }
      if (c.gate === 'irreversible' && waiting) {
        // An irreversible item runs only on a clear yes; a no declines it; anything else keeps it waiting.
        if (consent === 'yes') {
          delete c.reason;
          c.consent = ctx.answers;
          if (Array.isArray(c.guard_refused)) {
            c.guard_allow = uniq([...(Array.isArray(c.guard_allow) ? c.guard_allow : []), ...c.guard_refused]);
            delete c.guard_refused;
          }
        } else if (consent === 'no') {
          c.reason = 'declined';
        }
      } else if (waiting) {
        delete c.reason;
      }
      put(ctx, c);
    }
  }
  ctx.questions = uniq(ctx.cards.filter((c) => c.reason === 'question').flatMap((c) => (Array.isArray(c.questions) ? c.questions : [])));
  await runAll(ctx);
  return finish(ctx, 'swarm', false);
}

// The request's time is up while it is still being read: nothing was done; one line says so (not legacy, so the manager does not start it again).
function timeUp(ctx) {
  const r = finish(ctx, 'swarm', false);
  r.lines = [ctx.T.time];
  return r;
}

// The main flow of a new request.
async function newRequest(ctx) {
  // talk and a plain question: no brief call, the plain path answers
  if (needsNoBrief(ctx.text)) return legacy('talk');
  let brief;
  try {
    brief = await parseRequest(ctx);
  } catch (e) {
    if (e instanceof Stop) throw e;
    emit(ctx, { phase: 'fallback', reason: `brief: ${errText(e)}` });
    return legacy(`brief: ${errText(e)}`);
  }
  if (brief === LIMITED) return timeUp(ctx);
  if (!brief) {
    emit(ctx, { phase: 'fallback', reason: 'brief: no usable answer' });
    return legacy('brief: no usable answer');
  }
  emit(ctx, { phase: 'brief', items: brief.items.length, kind: brief.kind });

  const info = await projectInfoOf(ctx);
  const size = briefLib.sizeOf(brief, sizeCtx(ctx, info));
  if (size === 'answer' || size === 'short-text') return legacy(size);
  if (size === 'project-question') {
    const scout = await scoutRequest(ctx, brief);
    return { path: 'project-question', status: null, parent: null, lines: [], quotes: [], cards: [], questions: [], scout: { summary: scout.summary } };
  }
  // a plan, a text or an answer goes the plain way, without cards
  if (brief.kind === 'plan' || brief.kind === 'text' || brief.kind === 'answer') return legacy(brief.kind);
  const route = size === 'small-fix' && !info.agentOn ? 'normal' : size;

  const scoutOn = (route === 'normal' || route === 'big') && ctx.settings.swarmScout && !!info.hasProject
    && brief.kind !== 'text' && brief.kind !== 'answer';
  const scout = scoutOn ? await scoutRequest(ctx, brief) : EMPTY_SCOUT;

  // The reading of the project is over by now (done, not needed, or failed): a readings question is asked, not held.
  const need = briefLib.needQuestion(brief, { scouted: true });
  const asked = [...need.questions, ...need.deferred];
  ctx.questions = asked.map((q) => questionText(q, ctx.T));
  if (need.ask) emit(ctx, { phase: 'question', questions: ctx.questions.slice() });

  // An irreversible question: its items wait for a clear yes, in their own card. With no item, or an item not in the brief, every item waits.
  const itemNs = new Set(brief.items.map((it) => it.n));
  const irr = asked.filter((q) => q.reason === 'irreversible');
  const holdAll = irr.some((q) => !(q.item > 0) || !itemNs.has(q.item));
  const gated = new Set(holdAll ? brief.items.map((it) => it.n) : irr.map((q) => q.item));
  const held = new Set([...gated, ...need.blocked]);
  const ordered = orderItems(brief.items);
  const work = ordered.filter((it) => !held.has(it.n));
  const waiting = ordered.filter((it) => !gated.has(it.n) && need.blocked.includes(it.n));
  const gate = ordered.filter((it) => gated.has(it.n));
  const specs = briefLib.splitItems(work).map((items) => ({ items, reason: null, gate: null }));
  if (waiting.length) specs.push({ items: waiting, reason: 'question', gate: null });
  for (const items of briefLib.splitItems(gate)) specs.push({ items, reason: 'question', gate: 'irreversible' });

  const dnt = doNotTouchOf(ctx, brief);
  const built = specs.map((sp) => buildCard(ctx, sp, {
    brief, route, info, scout, dnt, only: specs.length === 1,
  }));
  // Cards without a gate name the held items, so the executor does not touch them.
  if (gate.length) {
    const holdLine = `${ctx.T.holdBack}${gate.map((it) => oneLine(it.text)).join('; ')}`;
    for (const b of built) if (!b.card.gate) b.card.do_not_touch = uniq([...(b.card.do_not_touch || []), holdLine]);
    // The owner's words of a card without a gate do not show the held items: reference only, the card's own quotes otherwise.
    const gateQuotes = gate.map((it) => oneLine(it.quote)).filter(Boolean);
    const otherQuotes = ordered.filter((it) => !gated.has(it.n)).map((it) => oneLine(it.quote)).filter(Boolean);
    for (const b of built) {
      if (b.card.gate) continue;
      const words = ownWordsWithout(ctx.text, gateQuotes, otherQuotes);
      const own = b.items.map((it) => oneLine(it.quote || it.text)).filter(Boolean).join('. ');
      b.card.owner_words = words !== null && gateQuotes.length ? words : own;
      b.card.context_only = true;
    }
  }
  // Several cards: the owner words are reference only for each of them.
  if (built.length > 1) for (const b of built) b.card.context_only = true;
  if (built.length) {
    built[0].card.assumptions = need.assumptions.slice();
    for (const b of built) if (b.card.reason === 'question' || b.card.gate || b.items === waiting) b.card.questions = ctx.questions.slice();
  }
  const cardOf = new Map();
  for (const b of built) for (const it of b.items) cardOf.set(it.n, b.card.id);
  for (const b of built) {
    b.card.depends = uniq(b.items.map((it) => cardOf.get(it.after)).filter((id) => id && id !== b.card.id));
  }
  ctx.cards = orderCards(built.map((b) => b.card));
  for (const c of ctx.cards) put(ctx, c);

  if (!work.length) return finish(ctx, 'question', false);
  await runAll(ctx);
  return finish(ctx, 'swarm', false);
}

async function main(ctx) {
  return ctx.resume ? resumeRequest(ctx) : newRequest(ctx);
}

/**
 * Runs one owner request through the swarm loop.
 * Returns {path, status, parent, lines, quotes, cards, questions, reason?, scout?}.
 */
async function runSwarm(args = {}) {
  const { text = '', history = [], resume = null, answers = null, signal, deps } = args;
  if (!deps || typeof deps.chat !== 'function' || typeof deps.run !== 'function' || typeof deps.snapshot !== 'function'
    || typeof deps.read !== 'function' || typeof deps.write !== 'function' || typeof deps.remove !== 'function' || !deps.store) {
    throw new Error('runSwarm: deps are missing');
  }
  const settings = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    if (deps.settings && deps.settings[k] !== undefined) settings[k] = deps.settings[k];
  }
  const ctx = {
    text: str(text),
    history,
    resume: resume || null,
    answers: answers === null || answers === undefined ? null : String(answers),
    signal,
    deps,
    store: deps.store,
    settings,
    parent: null,
    cards: [],
    questions: [],
    lang: '',
    T: TEXTS.English,
    reqDeadline: 0,
    origNotRun: 0, // test runs on the original copy that did not run (for this request)
    origNotRunDeps: 0, // of them: skipped folders such as node_modules
  };
  ctx.parent = ctx.resume || `p${nowOf(ctx).toString(36)}`;
  ctx.reqDeadline = nowOf(ctx) + settings.swarmMaxMinutes * MINUTE;
  ctx.lang = detectLanguage(ctx.text);
  ctx.T = textsFor(ctx.lang, Boolean(deps.inCopy));
  try {
    return await main(ctx);
  } catch (e) {
    if (e instanceof Stop) return finish(ctx, 'swarm', true);
    throw e;
  }
}

// The word lists of consentOf, for the swarm's answer reading (swarmwait.js).
const CONSENT_WORDS = { NO_WORDS, UNCLEAR_WORDS, UNCLEAR_AFTER_NOT, CONSENT_VERBS, YES_WORDS, FILLER_WORDS };

// The answer of "продолжай" when nothing is stopped: one line in the owner's language, no cards.
function nothingToGoResult(text) {
  const T = TEXTS[detectLanguage(str(text))] || TEXTS.English;
  return { path: 'swarm', status: 'nothing', parent: null, lines: [T.nothingToGo], quotes: [], cards: [], questions: [] };
}

module.exports = { runSwarm, textsFor, orderItems, orderCards, checkValid, questionText, consentOf, bareGoOf, nothingToGoResult, restoreShared, failKey, redNamesOf, ownWordsWithout, TEXTS, DEFAULTS, CONSENT_WORDS, needsNoBrief, cancelOf, negativeOptionOf };
