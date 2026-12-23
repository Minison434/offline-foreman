// (setting agentClaimsCheck): the claims of new text for people against the source materials.
// Runs only when the changed LINES are text for people (pages, letters, replies, descriptions, posts, strings of page configs),
// not code: for code no call is made. One model call per check; its answer is not believed: every quote is looked up by code,
// in the changed file and in the sources. No files and no network here: the engine gives read, original and ask.
const { estimateTokens } = require('./context');
const jsonanswer = require('./jsonanswer');
const { isTestPath } = require('./agentboost');
const { isSecretPath } = require('./audit');
const { findHardcoded } = require('./hardcode');
const { norm, trimQuote, stripTags, judge } = require('./claimcheck');

const MAX_ROUNDS = 2; // times the agent is sent back
const MIN_PROSE_WORDS = 12; // added words of prose, all files together, that make the change a text for people
const MIN_CLAIM_QUOTE = 6;
const MIN_SOURCE_QUOTE = 4;
const MAX_DOCS = 30; // unread documents of the project added to the sources
// words that make a guess a guess: a quote that has one is not stated as a fact
const HEDGE_RE = /ймовірно|імовірно|скоріш|швидше за|мабуть|схоже|можливо|вірогідно|припуск|верс[іи]|вероятн|скорее всего|похоже|возможно|может быть|наверн|предполож|probably|likely|perhaps|maybe|\bseems?\b|\bmay\b|\bmight\b/i;
const MAX_CALLS = 3; // model calls of one run (a retry without reasoning not counted)
const MAX_FINDINGS = 30;
const MAX_REPORT_LINES = 5; // the whole part of the check in the final report
const MAX_UNVERIFIED = 5; // "supported" whose source quote does not exist
const SUSPECT_MIN = 8; // that many statements in an answer, with more than SUSPECT_SHARE of them "no source": the check is broken, not the text
const SUSPECT_SHARE = 0.7;
const MAX_DATA_DOC = 20 * 1024; // a json of the project that nobody read is a source only when it is this small

const CODE_EXT = new Set(['js', 'cjs', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh', 'ps1', 'bat', 'sql', 'lua', 'dart', 'swift']);
const MARKUP_EXT = new Set(['html', 'htm', 'vue', 'svelte', 'xml', 'svg']);
const CONFIG_EXT = new Set(['yml', 'yaml', 'toml', 'ini', 'cfg']);
const TEXT_EXT = new Set(['md', 'txt', 'rst', 'adoc', 'eml', 'csv', '']);
const DATA_EXT = new Set(['json', 'jsonl']);

const extOf = (p) => {
  const base = String(p).replace(/\\/g, '/').split('/').pop();
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
};
const isReadable = (ext) => MARKUP_EXT.has(ext) || CONFIG_EXT.has(ext) || TEXT_EXT.has(ext) || DATA_EXT.has(ext);
const skipPath = (p) => isSecretPath(p) || isTestPath(p) || /(^|[\\/])(\.hub-|node_modules|\.git[\\/])/.test(p) || /(lock\.json|\.lock)$/i.test(p);

/** A sentence or a phrase for a person: four words or more and no code signs. */
function isProse(s) {
  const t = String(s).replace(/^\s*(?:[-*+#>|]+|\d+[.)])\s+/, '').replace(/https?:\/\/\S+/g, ' ');
  if (/[{};=]|=>|\b[\w$]+\(|(^|\s)--\w|\w\.\w+\(/.test(t)) return false;
  return (t.match(/[\p{L}'’ʼ]{2,}/gu) || []).length >= 4;
}

const wordCount = (s) => (String(s).match(/[\p{L}'’ʼ]{2,}/gu) || []).length;

/** What one added line says to a person: {show: text for the model, prose: [phrases]}, or null when it is code or empty. */
function lineText(line, ext) {
  const t = line.trim();
  if (!t || !/[\p{L}\d]/u.test(t)) return null;
  if (CODE_EXT.has(ext)) {
    // only a data line: "key: 'string'," or a bare string; a string inside a statement is code
    const m = t.match(/^(?:["']?[\w.-]+["']?\s*:\s*)?(["'`])((?:\\.|(?!\1).)*)\1\s*,?$/);
    return m ? { show: t, prose: isProse(m[2]) ? [m[2]] : [] } : null;
  }
  if (DATA_EXT.has(ext)) {
    // every string is matched, keys too (else the text between a key and its value reads as a string)
    const values = [...t.matchAll(/"((?:[^"\\]|\\.)*)"(\s*:)?/g)].filter((m) => !m[2]).map((m) => m[1]);
    return { show: t, prose: values.filter(isProse) };
  }
  if (CONFIG_EXT.has(ext)) {
    const v = t.replace(/^(?:-\s+)?["']?[\w.-]+["']?\s*[:=]\s*/, '').replace(/^["']|["']$/g, '');
    return { show: t, prose: isProse(v) ? [v] : [] };
  }
  if (MARKUP_EXT.has(ext)) {
    const v = stripTags(t);
    return v && /[\p{L}\d]/u.test(v) ? { show: v, prose: isProse(v) ? [v] : [] } : null;
  }
  return { show: t, prose: isProse(t) ? [t] : [] };
}

/** The lines of [after] that [before] did not have (by trimmed text, each old line once). */
function addedLines(before, after) {
  const old = new Map();
  for (const l of String(before || '').split('\n')) old.set(l.trim(), (old.get(l.trim()) || 0) + 1);
  return String(after || '').split('\n').filter((l) => {
    const k = l.trim();
    const n = old.get(k) || 0;
    if (n) old.set(k, n - 1);
    return !n;
  });
}

/** The new text for people of one file: {path, added, words}, or null. */
function textOfChange(path, before, after) {
  const ext = extOf(path);
  if (skipPath(path) || !(isReadable(ext) || CODE_EXT.has(ext))) return null;
  const lines = addedLines(before, after).filter((l) => l.trim());
  const found = lines.map((l) => lineText(l, ext)).filter(Boolean);
  const words = found.reduce((n, f) => n + f.prose.reduce((k, p) => k + wordCount(p), 0), 0);
  if (!words) return null;
  // a code file counts only when its change is mostly data lines (a content file), not code with a message or two
  // lines that only open or close a block are not counted on either side
  if (CODE_EXT.has(ext) && found.length * 2 < lines.filter((l) => /[\p{L}\d]/u.test(l) && !/[{[(]\s*$/.test(l)).length) return null;
  return { path, added: found.map((f) => f.show).join('\n'), words };
}

/** True when the quote is in one of the texts (spaces, quote marks, dashes, case and markup do not count). */
function inTexts(quote, texts, min) {
  const q = trimQuote(quote);
  if (q.length < min) return false;
  return texts.some((t) => norm(t).includes(q) || norm(stripTags(t)).includes(q));
}

const CLAIMS_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          claim_quote: { type: 'string' },
          status: { type: 'string', enum: ['supported', 'no_source', 'guess', 'differs', 'conflict', 'asked'] },
          source_quote: { type: 'string' },
          source_quote2: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['file', 'claim_quote', 'status', 'source_quote', 'source_quote2', 'note'],
      },
    },
  },
  required: ['items'],
};

const CLAIMS_SYSTEM = `You check new text written for readers (customers, visitors, recipients) against the source materials. The author of the text is not trusted: it often adds plausible details that nobody gave.
Go through the ADDED TEXT sentence by sentence, including titles, short labels, buttons, step lists, footnotes and form texts. List every statement the business would have to keep or answer for: prices and what changes them, what is free, when and how one pays, durations and deadlines, guarantees, conditions, what is included or done during a service, promises of what the company will do (call, remind, send, record, show), facts about the company, place, schedule, people.
One sentence may hold several statements: check each part of it separately, and quote the part that is not confirmed.
Go through every file of the added text to its end: the same statement in another file is a separate item.
For each statement give:
"file": the file of the added text;
"claim_quote": the words copied exactly from the added text, only the part that states it;
"status": "supported" when the sources say the same thing (another wording or language is fine, plain arithmetic is fine); "no_source" when the sources do not say it, or say less than the text does; "differs" when the text says otherwise than the sources (another number, "included" for "extra"), also when a reservation of the source is lost or a limit is moved: the source says usually, about, up to, from, may, and the text states it firmly ("usually within an hour" - "within an hour"), or "up to 20" became "less than 20"; "conflict" when two places of the SOURCES say things that cannot both be true about this statement; "asked" when the owner asked to make this up (a slogan, an invented example); "guess" when the text states a cause, an explanation or a consequence as a fact ("that is why the orders stopped") while the sources only show the data, not the cause;
"source_quote": words copied exactly from one place of the sources or of the owner's words ("supported", "asked", "differs", "conflict"; empty for "no_source" and "guess");
"source_quote2": for "conflict" the words of the other place of the sources, copied exactly; else empty;
"note": one short sentence: what is added or what does not agree.
Being usual for such a business is not support. A conclusion drawn from a source is not support: permission to do something says nothing about what it then costs, how long it takes or what is guaranteed. Sources about another business are not support. An agreement of two sources must be checked: compare the numbers, days and hours of different answers with each other.
A guess worded as a guess ("probably", "it may be", "check whether") is not a statement of fact: do not report it.
Do not list: greetings, calls to action ("write to us"), headings without a fact, a form's field names, a privacy notice's general wording, the mark that the page is an example, internal notes and questions to the owner, data that the owner said to keep from examples.
Reply with JSON only.`;

const SHAPE = `The reply is one JSON object of this form: ${jsonanswer.shapeOf(CLAIMS_SCHEMA)}`;

/**
 * The source files of the run: named by the owner first, then the other documents the agent read, then the other documents
 * of the project (the agent may have got them without a ws_read, from the audit); never one the run changed.
 */
function sourceFiles({ ownerText, readFiles, commands = [], documents = [], changed, read }) {
  const usable = (p) => !changed.has(p) && !skipPath(p) && (isReadable(extOf(p)));
  const usableNamed = (p) => !changed.has(p) && !isSecretPath(p); // the owner named it: any extension
  const clean = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
  const opened = [...(readFiles || [])].map(clean);
  const ran = commands.join('\n').replace(/\\/g, '/');
  // a command that names a file read it (cat, a script, readFileSync)
  const seen = [...new Set([...opened, ...documents.filter((p) => ran.includes(p.split('/').pop()))])];
  const owner = String(ownerText || '').replace(/\\/g, '/');
  const written = owner.match(/[\p{L}\d_./-]+\.[A-Za-z0-9]{1,5}/gu) || [];
  const all = [...new Set([...seen, ...documents])];
  // a bare name the owner wrote stands for a file only when one file has it (not every config.json)
  const byName = written.filter((w) => !w.includes('/')).map((w) => all.filter((p) => p.split('/').pop() === w)).filter((l) => l.length === 1).map((l) => l[0]);
  const named = [...new Set([...written, ...byName, ...all.filter((p) => owner.includes(p))])].filter((p) => usableNamed(p) && read(p));
  // with named sources only documents are added: other configs and pages are examples, not sources
  const opens = seen.filter((p) => usable(p) && !named.includes(p) && (!named.length || TEXT_EXT.has(extOf(p))) && read(p));
  const small = (p) => TEXT_EXT.has(extOf(p)) || (!named.length && DATA_EXT.has(extOf(p)) && !/(^|\/)(package|tsconfig|jsconfig)[^/]*\.json$/.test(p) && read(p).length <= MAX_DATA_DOC);
  const rest = documents.filter((p) => usable(p) && !named.includes(p) && !opens.includes(p) && small(p) && read(p)).slice(0, MAX_DOCS);
  return [
    ...named.map((p) => ({ path: p, text: read(p), named: true })),
    ...opens.map((p) => ({ path: p, text: read(p), named: false, opened: true })),
    ...rest.map((p) => ({ path: p, text: read(p), named: false })),
  ];
}

const cost = (s) => estimateTokens([{ content: s }]);

/** The start of a text that fits the budget. */
function cutTo(text, budget) {
  if (budget <= 0) return '';
  const c = cost(text);
  return c <= budget ? text : text.slice(0, Math.floor(text.length * (budget / c) * 0.95));
}

/**
 * The text of the call within [budget] tokens: the owner's words, the sources, the added text (at most half is reserved for it).
 * cutSources: a source did not fit, so "nothing says this" cannot be claimed. cutAdded: not all new text was checked.
 */
function buildContext({ ownerText, sources, texts, budget }) {
  let cutSources = false;
  let cutAdded = false;
  const owner = cutTo(String(ownerText || ''), Math.floor(budget * 0.25));
  let left = budget - cost(owner);
  const addedCost = texts.reduce((n, f) => n + cost(f.added), 0);
  let forSources = left - Math.min(addedCost, Math.floor(left * 0.5));
  const src = [];
  for (const f of sources) {
    const part = cutTo(f.text, forSources);
    // a cut of the files nobody asked for does not matter while the named or opened ones are whole
    if (part !== f.text && (f.named || f.opened || !sources.some((x) => x.named || x.opened))) cutSources = true;
    if (!part) continue;
    forSources -= cost(part);
    left -= cost(part);
    src.push(`--- ${f.path}${f.named ? ' (named by the owner)' : ' (another file of the project; it may be an example about somebody else)'}\n${part}`);
  }
  const add = [];
  for (const f of texts) {
    const part = cutTo(f.added, left);
    if (part !== f.added) cutAdded = true;
    if (!part) continue;
    left -= cost(part);
    add.push(`--- ${f.path}\n${part}`);
  }
  const content = `THE OWNER'S WORDS:\n${owner}\n\nSOURCE MATERIALS:\n${src.join('\n\n') || '(none)'}\n\nADDED TEXT:\n${add.join('\n\n')}`;
  return { content, cutSources, cutAdded };
}

/** The findings of an answer that code can confirm. Returns {findings, dropped}. */
function verify(items, { texts, ownerText, sources }) {
  const src = [ownerText, ...sources.map((s) => s.text)];
  const findings = [];
  const unverified = [];
  const confirmed = [];
  let dropped = 0;
  let numbersOk = 0;
  const byCode = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const quote = String(it.claim_quote || '').replace(/\s+/g, ' ').trim();
    const named = texts.find((f) => f.path === it.file);
    const file = [...(named ? [named] : []), ...texts].find((f) => inTexts(quote, [f.added], MIN_CLAIM_QUOTE) && inTexts(quote, [f.full], MIN_CLAIM_QUOTE));
    if (!file) { dropped += 1; continue; }
    const note = String(it.note || '').replace(/\s+/g, ' ').trim(); // the whole note goes to the judge
    const base = { file: file.path, quote, note: note.slice(0, 200) };
    if (it.status === 'guess' && HEDGE_RE.test(quote)) continue; // worded as a guess already
    if (it.status === 'no_source' || it.status === 'guess') findings.push({ ...base, status: it.status });
    else if (it.status === 'conflict' || it.status === 'differs') {
      // only the quotes that exist count: two different ones are a contradiction of the sources, one is a text that says otherwise
      const real = [it.source_quote, it.source_quote2].filter((q) => inTexts(q, src, MIN_SOURCE_QUOTE)).map((q) => String(q).trim());
      if (!real.length) dropped += 1;
      else if (it.status === 'conflict' && real.length === 2 && trimQuote(real[0]) !== trimQuote(real[1])) findings.push({ ...base, status: 'conflict', sources: real });
      else {
        // the code checks the line numbers and the quotes, and the counts the model did in its head
        const j = judge({ claim: it.claim_quote, note, sourceQuote: it.source_quote, sourceQuote2: it.source_quote2, sources });
        if (j.action === 'drop') { numbersOk += 1; byCode.push({ file: file.path, quote, reason: j.reason }); }
        else if (j.action === 'recount') findings.push({ ...base, note: String(j.note).slice(0, 200), status: 'recount', sources: [real[0]] });
        else findings.push({ ...base, note: String(j.note).slice(0, j.reason === 'moved' ? 400 : 200), status: 'differs', sources: j.sources || [real[0]] });
      }
    } else if (inTexts(it.source_quote, src, MIN_SOURCE_QUOTE)) confirmed.push(base);
    else {
      dropped += 1;
      // "supported" with a quote that does not exist: not sent to the agent, the owner is told
      if (it.status === 'supported') unverified.push(base);
    }
  }
  return { findings, unverified, confirmed, dropped, numbersOk, byCode };
}

const overlap = (a, b) => {
  const x = trimQuote(a);
  const y = trimQuote(b);
  return x.includes(y) || y.includes(x);
};

/** The same remark: the same words of the text, or (contradiction, other value) the same words of the sources. */
function sameRemark(group, f) {
  // a recount is never joined with another remark by the place; a recount again on the same place joins the old one
  const rc = f.status === 'recount';
  if (rc !== (group.status === 'recount')) return false;
  if (group.places.some((p) => overlap(p.quote, f.quote))) return true;
  if (rc || f.status === 'no_source' || f.status === 'guess' || group.status !== f.status) return false;
  return group.sources.length === f.sources.length && f.sources.every((q) => group.sources.some((g) => overlap(g, q)));
}

/** Adds a finding to its group, or starts one. Returns the new group, or null when it joined an old one. */
function addToGroups(groups, f) {
  const place = { file: f.file, quote: f.quote };
  const old = groups.find((g) => sameRemark(g, f));
  if (old) {
    if (!old.places.some((p) => p.file === place.file && trimQuote(p.quote) === trimQuote(place.quote))) old.places.push(place);
    return null;
  }
  const group = { status: f.status, sources: f.sources || [], note: f.note, places: [place] };
  groups.push(group);
  return group;
}

// the report is for the owner: its own words are in his language (the message to the agent stays English)
const WORDS = {
  English: {
    conflict: 'the sources contradict each other', differs: 'not what the source says', guess: 'a guess about a cause stated as a fact', none: 'not in the source materials',
    head: 'Not confirmed by the sources, please check:', unsure: 'not confirmed by a source', holds: 'values written into the script, from', more: (n) => `and ${n} more`,
    unchecked: 'No sources found, the statements were not checked against them.',
  },
  Russian: {
    conflict: 'источники противоречат друг другу', differs: 'в источнике сказано иначе', guess: 'догадка о причине подана как факт', none: 'нет в исходных материалах',
    head: 'Не подтверждено источниками, проверьте:', unsure: 'не подтвердил источником', holds: 'в скрипт вписаны значения из', more: (n) => `и ещё ${n}`,
    unchecked: 'Источников не нашёл, утверждения не сверял.',
  },
  Ukrainian: {
    conflict: 'джерела суперечать одне одному', differs: 'у джерелі сказано інакше', guess: 'здогад про причину подано як факт', none: 'немає у вихідних матеріалах',
    head: 'Не підтверджено джерелами, перевірте:', unsure: 'не підтвердив джерелом', holds: 'у скрипт вписано значення з', more: (n) => `і ще ${n}`,
    unchecked: 'Джерел не знайшов, твердження не звіряв.',
  },
};

const why = (g, w) => {
  if (g.status === 'conflict') return `${w.conflict}: "${g.sources[0]}" / "${g.sources[1]}"`;
  if (g.status === 'differs') return `${w.differs}: "${g.sources[0]}"`;
  return g.status === 'guess' ? w.guess : w.none;
};
const short = (t, n = 80) => (t.length > n ? `${t.slice(0, n)}...` : t);
/** One line of the report: the first place, the number of the others, the reason; no notes of the model. */
function reportLine(g, w) {
  const [p] = g.places;
  const others = g.places.length > 1 ? ` (+${g.places.length - 1})` : '';
  const reason = g.status === 'conflict' || g.status === 'differs' ? why({ ...g, sources: g.sources.map((q) => short(q, 60)) }, w) : why(g, w);
  return `- ${p.file}: "${short(p.quote)}"${others} - ${reason}`;
}
const places = (list) => list.map((p) => `${p.file}: "${p.quote}"`).join('; ');
const line = (g, w = WORDS.English) => `${places(g.places)} - ${why(g, w)}${g.note ? ` (${g.note})` : ''}`;
const hardLine = (h, w = WORDS.English) => `${h.file}:${h.line}${h.name ? ` (${h.name})` : ''} - ${w.holds} ${h.data.join(', ')}: ${h.values.join(', ')}`;

function returnMessage(findings, { byCommand = false } = {}) {
  const regular = findings.filter((f) => f.status !== 'recount');
  const recount = findings.filter((f) => f.status === 'recount');
  const parts = [];
  if (regular.length) parts.push(`The new text for readers says things that the source materials do not confirm. For each point: remove it, or replace it with what the source says (keep the language of the text; do not reword the same claim), in every place and every file where it is said. A guess about a cause must be worded as a guess or removed. Do not invent anything to fill the gap. What is missing in the sources, or where they contradict each other, put to the owner as a question in your report.${byCommand ? ' A file written by a script is fixed in the script: change it and run it again.' : ''}\n\n${regular.map((f, i) => `${i + 1}. ${line(f)}`).join('\n')}`);
  if (recount.length) parts.push(`The checker disputes a number (or a line number) in these places. It counted in its head and may well be wrong. Its own numbers are hidden as "?". Recount each one with a command over the source file. If your number is right, leave the text as it is; change it only if the command shows another one.\n\n${recount.map((g, i) => `${i + 1}. ${places(g.places)} (source: "${g.sources[0]}")${g.note ? ` - the checker says: ${g.note}` : ''}`).join('\n')}`);
  return parts.join('\n\n');
}

const hardMessage = (list) => `Values of the data file are written into the code of a script. The script must compute them from the data it reads: on other data this text or number would be wrong. Fix these places and run the script again.\n\n${list.map((h, i) => `${i + 1}. ${hardLine(h)}`).join('\n')}`;

/**
 * The check of one run.
 * ownerText: the owner's words (a string or a function). read(path): the current text or ''. original(edit): the text before
 * this edit ('' when there was no file, null when unknown). ask({system, content, schema, noThink}) -> answer text.
 * room(): tokens for the content. documents(): the files the project had. outputs(): [{path, before}] changed or written
 * by commands. language(): of the report.
 * check({edits, readFiles, mayReturn}) -> {back: message or null, event: object or null}; a failure of the call is an event.
 * report(): the lines for the final report: what is still in the files.
 */
function createClaimsCheck({ ownerText, read, original, ask, room, documents = () => [], outputs = () => [], commands = () => [], language = () => 'English', llama = false }) {
  const groups = []; // remarks; one remark may stand in several places
  const unverified = new Map(); // normalized quote -> place
  let rounds = 0;
  let calls = 0;
  let checked = '';
  let partial = false;
  let hardSent = false;
  let unchecked = false; // no source (or a cut one): absence was not claimed
  let lastEdits = [];

  const ownerWords = () => String((typeof ownerText === 'function' ? ownerText() : ownerText) || '');
  const words = () => WORDS[language()] || WORDS.English;

  /** Every file the run changed, by its edits or by a command: path -> {before, byCommand}. */
  function changes(edits) {
    const all = new Map();
    for (const e of edits) if (!all.has(e.path)) all.set(e.path, { before: original(e), byCommand: false });
    for (const o of outputs()) if (!all.has(o.path)) all.set(o.path, { before: o.before, byCommand: true });
    return all;
  }

  /** The changed files with new text for people, and the text of every changed file before the run. */
  function collect(all) {
    const texts = [];
    const befores = [];
    for (const [path, c] of all) {
      // a table a command writes is data, not a text
      if (skipPath(path) || (c.byCommand && /\.(csv|tsv|jsonl)$/i.test(path))) continue;
      const full = read(path);
      if (c.before === null || !full) continue;
      const t = textOfChange(path, c.before, full);
      if (!t) continue;
      texts.push({ ...t, full, byCommand: c.byCommand });
      if (c.before) befores.push({ path: `${path} (before the change)`, text: c.before, named: true });
    }
    return { texts, befores };
  }

  /** Values of the data written into the scripts of the run (no model). */
  function hardcoded(all) {
    const file = (p) => ({ path: p, text: read(p) });
    const scripts = [...all.keys()].filter((p) => CODE_EXT.has(extOf(p)) && !skipPath(p)).map(file);
    if (!scripts.length) return [];
    const data = documents().filter((p) => /\.(csv|tsv|jsonl|json)$/i.test(p) && !all.has(p) && !skipPath(p)).slice(0, 20).map(file);
    return findHardcoded({ scripts, data, ownerText: ownerWords() });
  }

  async function claimsOf({ all, readFiles, mayReturn }) {
    const none = { back: null, event: null };
    if (rounds >= MAX_ROUNDS || calls >= MAX_CALLS) return none;
    const { texts, befores } = collect(all);
    if (texts.reduce((n, t) => n + t.words, 0) < MIN_PROSE_WORDS) return none;
    const signature = texts.map((t) => `${t.path}\0${t.added}`).join('\0');
    if (signature === checked) return none;
    checked = signature;
    calls += 1;
    const owner = ownerWords();
    const found = [...sourceFiles({ ownerText: owner, readFiles, commands: commands(), documents: documents(), changed: new Set(all.keys()), read })];
    const sources = [...found, ...befores];
    const lang = language();
    const system = `${CLAIMS_SYSTEM}${lang === 'English' ? '' : `\nWrite every "note" in ${lang}.`}${llama ? `\n${SHAPE}` : ''}`;
    const ctx = buildContext({ ownerText: owner, sources, texts, budget: room() - cost(system) });
    const request = { system, content: ctx.content, schema: CLAIMS_SCHEMA };
    let parsed = jsonanswer.parseItems(await ask(request));
    // the reasoning may eat the whole answer: once more without it
    if (!parsed) parsed = jsonanswer.parseItems(await ask({ ...request, noThink: true }));
    if (!parsed) return { back: null, event: { error: 'the answer of the check of claims could not be read' } };
    const v = verify(parsed.items, { texts, ownerText: owner, sources });
    // no source, or one that did not fit, may say it: absence cannot be claimed then
    unchecked = !found.length || ctx.cutSources;
    const absent = (f) => f.status === 'no_source' || f.status === 'guess';
    const sure = v.findings.filter((f) => !(unchecked && absent(f)));
    partial = ctx.cutSources || ctx.cutAdded || parsed.partial;
    const event = { files: texts.map((t) => t.path), sources: sources.map((s) => s.path), dropped: v.dropped, ...(v.numbersOk ? { numbersOk: v.numbersOk } : {}), ...(partial ? { partial: true } : {}), ...(unchecked ? { unchecked: true } : {}) };
    const total = v.findings.length + v.confirmed.length + v.unverified.length + v.numbersOk;
    const absentCount = v.findings.filter((f) => f.status === 'no_source').length;
    if (total >= SUSPECT_MIN && absentCount > total * SUSPECT_SHARE) return { back: null, event: { ...event, findings: [], round: rounds, suspect: true, noSource: absentCount, total } };
    const fresh = [];
    for (const f of sure) {
      if (groups.length >= MAX_FINDINGS && !groups.some((g) => sameRemark(g, f))) continue;
      const group = addToGroups(groups, f);
      if (group) fresh.push(group);
    }
    for (const u of v.confirmed) unverified.delete(trimQuote(u.quote));
    for (const u of v.unverified) unverified.set(trimQuote(u.quote), u);
    const send = fresh.length > 0 && mayReturn;
    if (send) rounds += 1;
    Object.assign(event, { findings: fresh.map((g) => ({ status: g.status, places: g.places })), round: rounds });
    return { back: send ? returnMessage(fresh, { byCommand: texts.some((t) => t.byCommand) }) : null, event };
  }

  async function check({ edits, readFiles, mayReturn }) {
    lastEdits = edits;
    const all = changes(edits);
    if (!all.size) return { back: null, event: null };
    // the script check goes back once and costs no call
    const hard = !hardSent && mayReturn ? hardcoded(all) : [];
    if (hard.length) hardSent = true;
    let claims = { back: null, event: null };
    try {
      claims = await claimsOf({ all, readFiles, mayReturn });
    } catch (e) {
      if (!hard.length) throw e;
      claims = { back: null, event: { error: String(e.message || e) } }; // the script remark still goes back
    }
    if (!hard.length) return claims;
    return {
      back: [hardMessage(hard), claims.back].filter(Boolean).join('\n\n'),
      event: { ...claims.event, hardcoded: hard },
    };
  }

  const stillThere = (p) => inTexts(p.quote, [read(p.file)], MIN_CLAIM_QUOTE);

  /** At most MAX_REPORT_LINES lines in the owner's language: the worst first. */
  function report() {
    const w = words();
    const rank = ['conflict', 'differs', 'guess', 'no_source'];
    const open = groups.filter((g) => g.status !== 'recount').map((g) => ({ ...g, places: g.places.filter(stillThere) })).filter((g) => g.places.length)
      .sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status));
    const unsure = [...unverified.values()]
      .filter((u) => stillThere(u) && !open.some((g) => g.places.some((p) => overlap(p.quote, u.quote))))
      .slice(0, MAX_UNVERIFIED);
    const items = [
      ...hardcoded(changes(lastEdits)).map((h) => `- ${h.file}:${h.line}${h.name ? ` (${h.name})` : ''} - ${w.holds} ${h.data.join(', ')}: ${h.values.join(', ')}`),
      ...open.map((g) => reportLine(g, w)),
      ...unsure.map((u) => `- ${u.file}: "${short(u.quote)}" - ${w.unsure}`),
    ];
    const head = unchecked ? [w.unchecked] : [];
    if (!items.length) return head.join('\n');
    const room = MAX_REPORT_LINES - head.length - 1;
    const shown = items.length > room ? [...items.slice(0, room - 1), w.more(items.length - room + 1)] : items;
    return [...head, w.head, ...shown].join('\n');
  }

  return { check, report };
}

module.exports = { createClaimsCheck, textOfChange, sourceFiles, buildContext, verify, inTexts, returnMessage, CLAIMS_SCHEMA, CLAIMS_SYSTEM };
