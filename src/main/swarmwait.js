'use strict';
// The swarm's waiting answers. A request that waits for the owner's answer keeps this state in its cards
// (waitChat, waitLive on the cards with status 'new' and reason 'question'), so it survives a restart.
// Pure helpers on a card store; only classify() calls a model.
const { CONSENT_WORDS, bareGoOf } = require('./swarm');
const { tryJson, scanJsonText } = require('./edgetests');
const { unwrapped } = require('./jsonanswer');

const { NO_WORDS, UNCLEAR_WORDS, UNCLEAR_AFTER_NOT, CONSENT_VERBS, YES_WORDS, FILLER_WORDS } = CONSENT_WORDS;
const EXTRA_SHORT = new Set(['надо', 'хз', 'знаю', 'уверен', 'уверена']);
const KNOWN = new Set([...NO_WORDS, ...UNCLEAR_WORDS, ...UNCLEAR_AFTER_NOT, ...CONSENT_VERBS, ...YES_WORDS, ...FILLER_WORDS, ...EXTRA_SHORT]);
const DECISION = new Set([...NO_WORDS, ...YES_WORDS, ...UNCLEAR_WORDS, 'знаю']);
const NUM_RE = /^\s*(вариант|option|варіант)?\s*(\d{1,2})\s*[.)]?\s*$/i;
const OPTIONS_RE = /\((?:варианты|options|варіанти)\s*:\s*([^)]*)\)/i;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const wordsOf = (text) => String(text == null ? '' : text).toLowerCase().replace(/ё/g, 'е').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const norm = (text) => String(text == null ? '' : text).toLowerCase().replace(/ё/g, 'е').replace(/^[\s"'«»“”.,!?;:()]+|[\s"'«»“”.,!?;:()]+$/g, '').replace(/\s+/g, ' ');

// The options of one question text: "(варианты: a / b)", "(options: a / b)", "(варіанти: a / b)".
function optionsOf(question) {
  const m = String(question || '').match(OPTIONS_RE);
  if (!m) return [];
  return m[1].split('/').map((x) => x.trim()).filter(Boolean);
}

// Every card of a request that waits (status new, reason question), grouped by parent, newest first.
function waitingOf(store) {
  const groups = new Map();
  for (const c of store.all()) {
    if (c.status !== 'new' || c.reason !== 'question') continue;
    if (!groups.has(c.parent)) groups.set(c.parent, []);
    groups.get(c.parent).push(c);
  }
  const out = [];
  for (const [parent, cards] of groups) {
    const withChat = cards.find((c) => 'waitChat' in c); // a chat may be null (no chat yet), so the key decides
    const questions = [...new Set(cards.flatMap((c) => (Array.isArray(c.questions) ? c.questions : [])).filter((q) => typeof q === 'string' && q !== ''))];
    out.push({
      parent,
      chat: withChat ? withChat.waitChat : null,
      live: cards.some((c) => c.waitLive === true),
      noted: cards.some((c) => c.waitNoted === true), // the "still waiting" line was shown once
      questions,
      openQuestions: cards.some((c) => !c.gate),
      createdAt: cards.map((c) => String(c.createdAt || '')).sort().pop() || '',
    });
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

// Marks the waiting cards of one request as waiting for the answer in this chat.
function setWait(store, parent, chatId, live) {
  for (const c of store.all()) {
    if (c.parent !== parent || c.status !== 'new' || c.reason !== 'question') continue;
    c.waitChat = chatId;
    c.waitLive = live === true;
    store.save(c);
  }
}

// Every waiting card stops being live: the next message of the owner is not an answer by default.
function staleAll(store) {
  for (const c of store.all()) {
    if (c.status !== 'new' || c.reason !== 'question' || c.waitLive !== true) continue;
    c.waitLive = false;
    store.save(c);
  }
}

// The questions older than maxAgeMs are dropped (cards declined): returns their question texts, for one line of the reply.
function dropOld(store, nowMs, maxAgeMs) {
  const old = waitingOf(store).filter((w) => {
    const t = Date.parse(w.createdAt);
    return Number.isFinite(t) && nowMs - t > maxAgeMs;
  });
  const out = [];
  for (const w of old) {
    for (const c of store.all()) {
      if (c.parent !== w.parent || c.status !== 'new' || c.reason !== 'question') continue;
      c.reason = 'declined';
      store.save(c);
    }
    out.push(...w.questions);
  }
  return out;
}

// The "still waiting" line of a question not live here is shown once: marks the cards of the request.
function markNoted(store, parent) {
  for (const c of store.all()) {
    if (c.parent !== parent || c.status !== 'new' || c.reason !== 'question') continue;
    c.waitNoted = true;
    store.save(c);
  }
}

// A request stopped by the owner: its cards get the files changed so far and the chat that stopped it.
function setStopped(store, parent, chatId) {
  const cards = store.all().filter((c) => c.parent === parent && c.status !== 'accepted');
  const files = [];
  for (const c of cards) {
    const roll = c.roll || {};
    for (const p of [...Object.keys(roll.files || {}), ...(Array.isArray(roll.stoppedFiles) ? roll.stoppedFiles : [])]) {
      if (!files.includes(p)) files.push(p);
    }
  }
  for (const c of cards) {
    c.stopMark = { chat: chatId, files, noted: false };
    store.save(c);
  }
}

// The stopped request of this chat, if any: {parent, files, noted} or null.
function stoppedOf(store, chatId) {
  const c = store.all().find((x) => x.stopMark && x.stopMark.chat === chatId);
  if (!c) return null;
  return { parent: c.parent, files: Array.isArray(c.stopMark.files) ? c.stopMark.files : [], noted: c.stopMark.noted === true };
}

// Marks the stopped request of this chat as noted (the line about it is shown once).
function markStoppedNoted(store, parent) {
  for (const c of store.all()) {
    if (c.parent !== parent || !c.stopMark) continue;
    c.stopMark = { ...c.stopMark, noted: true };
    store.save(c);
  }
}

// The request is taken up again: its stop mark goes.
function clearStopped(store, parent) {
  for (const c of store.all()) {
    if (c.parent !== parent || !c.stopMark) continue;
    delete c.stopMark;
    store.save(c);
  }
}

// A short reply that is an answer by its words alone: a consent or refusal word, an option number, or an option's text.
function shortAnswer(text, questions) {
  // a bare go-ahead answers the one live question of the chat
  if (bareGoOf(text) && Array.isArray(questions) && questions.length === 1) return true;
  const words = wordsOf(text);
  if (!words.length) return false;
  if (words.length <= 4 && words.every((w) => KNOWN.has(w)) && words.some((w) => DECISION.has(w))) return true;
  if (NUM_RE.test(String(text))) return true;
  const t = norm(text);
  const opts = (Array.isArray(questions) ? questions : []).flatMap((q) => optionsOf(q));
  return opts.some((o) => norm(o) === t);
}

// "2" becomes "2 (<option>)" when exactly one question has a 2nd option; otherwise the text stays as it is.
function withOption(text, questions) {
  const m = String(text == null ? '' : text).match(NUM_RE);
  if (!m) return text;
  const n = Number(m[2]);
  const hits = (Array.isArray(questions) ? questions : []).map((q) => optionsOf(q)).filter((o) => o.length >= n && n >= 1);
  if (hits.length !== 1 || n < 1) return text;
  return `${n} (${hits[0][n - 1]})`;
}

// The model's JSON {"answers", "new_request"}, read tolerantly; null when it cannot be read.
function readVerdict(raw) {
  const text = String(raw == null ? '' : raw);
  const cands = [text, ...unwrapped(text)];
  for (const c of cands) {
    for (const attempt of [c, scanJsonText(c).out]) {
      const r = tryJson(attempt);
      if (r.ok && isObj(r.value)) return r.value;
    }
  }
  return null;
}

// Decides whether a longer message answers the waiting questions ('answer') or is a new request ('new').
// Only answers === true and new_request !== true is an answer; anything else, a broken reply or a failed call is 'new'.
// A stop by the signal is passed on.
async function classify({ text, questions, chat, signal }) {
  const qs = (Array.isArray(questions) ? questions : []).map((q, i) => `${i + 1}. ${q}`).join('\n');
  const messages = [
    {
      role: 'system',
      content: `The owner was asked these questions:\n${qs}\n\nLook at the owner's message. Answer with JSON only: {"answers": true or false, "new_request": true or false}. "answers" is true when the message answers one of the questions. "new_request" is true when the message contains a new request for work. No other text.`,
    },
    { role: 'user', content: String(text == null ? '' : text) },
  ];
  try {
    const r = await chat({ role: 'brief', messages, reasoningBudget: 0 });
    const raw = typeof r === 'string' ? r : (r && typeof r.content === 'string' ? r.content : '');
    const v = readVerdict(raw);
    if (!v) return 'new';
    return v.answers === true && v.new_request !== true ? 'answer' : 'new';
  } catch (e) {
    if (signal && signal.aborted) throw e;
    return 'new';
  }
}

module.exports = { waitingOf, setWait, staleAll, shortAnswer, withOption, classify, optionsOf, dropOld, markNoted, setStopped, stoppedOf, markStoppedNoted, clearStopped };
