// Audit: compare the project with its documents and the task before a change, and check the changes after it.
// Pure functions: no files, no network, no state. The engine reads the files and asks the model; these helpers
// pick the files, cut them to the budget, check the quotes the model gives, and build the messages.
const { estimateTokens } = require('./context');
const { verifyRules } = require('./evidence');
const { quoteInText } = require('./spec');
const jsonanswer = require('./jsonanswer');
const { isTestPath } = require('./agentboost');

const AUDIT_FILES_PREFIX = 'PROJECT FILES WITH LINE NUMBERS';
const FULL_FILE_LIMIT = 300; // more paths than this: no full load, only documents and named files
const PRIVATE_KEY_MARK = 'PRIVATE KEY-----';
const SECRET_EXT = new Set(['pem', 'key', 'pfx', 'p12', 'p8', 'keystore', 'jks', 'crt', 'cer', 'der', 'kdbx', 'gpg', 'asc']);
const SECRET_NAMES = new Set(['.npmrc', '.pypirc', '.netrc', '.htpasswd', 'credentials', 'credentials.json', 'secret', 'secrets']);
const SECRET_SEGMENTS = new Set(['.ssh', '.aws', 'secrets']);
const TEXT_EXT = new Set([
  'md', 'rst', 'adoc', 'txt', 'js', 'cjs', 'mjs', 'ts', 'tsx', 'jsx', 'json', 'py', 'rb', 'go', 'rs', 'java', 'kt',
  'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh', 'ps1', 'bat', 'html', 'css', 'scss', 'yml', 'yaml', 'toml', 'ini', 'cfg',
  'xml', 'sql', 'vue', 'svelte', 'dart', 'swift', 'lua',
]);
const TEXT_NAMES = new Set(['Makefile', 'Dockerfile']);
const LOCK_NAMES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']);
const DOC_EXT = new Set(['md', 'rst', 'adoc', 'txt']);
const STATUSES = ['holds', 'violated', 'missing', 'unclear'];
const OPEN_STATUSES = ['violated', 'missing', 'unclear'];
const REVIEW_STATUSES = ['holds', 'violated'];
const ANSWER_TOKENS = 14000; // room for the answer itself (the items), on top of the reasoning
const AUDIT_SHAPE = 'The reply is one JSON object of this form: {"items":[{"rule":"...","doc_file":"...","doc_line":1,"quote":"...","code_file":"...","code_line":1,"status":"holds|violated|missing|unclear","note":"..."}]}';
const REVIEW_SHAPE = 'The reply is one JSON object of this form: {"items":[{"n":1,"status":"holds|violated","note":"..."}]}';
const EVIDENCE_ASK = ' For every rule you call "violated" also give the evidence: "file" and "line" of the place in the given files (for something missing: the file where it belongs and the line it should follow), or "quote": words copied exactly from one line of a given file, without the line number.';
const REVIEW_SHAPE_EVIDENCE = 'The reply is one JSON object of this form: {"items":[{"n":1,"status":"holds|violated","note":"...","file":"...","line":1,"quote":"..."}]}';

function normPath(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/');
}

function baseName(p) {
  const n = normPath(p);
  const i = n.lastIndexOf('/');
  return i < 0 ? n : n.slice(i + 1);
}

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

function oneLine(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function uniq(list) {
  return Array.from(new Set(list));
}

/** A file that must never be sent to a model: keys, env files, credentials, ssh and cloud folders. */
function isSecretPath(p) {
  const n = normPath(p).toLowerCase();
  const name = baseName(n);
  if (name === '.env' || name.startsWith('.env.')) return true;
  if (SECRET_EXT.has(extOf(name))) return true;
  if (name.startsWith('id_rsa') || name.startsWith('id_ed25519') || name.startsWith('id_ecdsa')) return true;
  if (SECRET_NAMES.has(name) || name.startsWith('secret.') || name.startsWith('secrets.')) return true;
  return n.split('/').some((s) => SECRET_SEGMENTS.has(s));
}

/** A text file the audit may read: a source, a document or a test. Not a secret, not a lock file, not inside the project's own tools folders. */
function isTextPath(p) {
  const n = normPath(p);
  if (!n) return false;
  if (isSecretPath(n)) return false;
  if (n.startsWith('/') || /^[A-Za-z]:/.test(n)) return false;
  const segs = n.split('/');
  if (segs.some((s) => s === '..')) return false;
  if (segs.some((s) => s === 'node_modules' || s === '.git' || s.startsWith('.hub-'))) return false;
  const base = baseName(n);
  if (LOCK_NAMES.has(base) || base.toLowerCase().endsWith('.lock')) return false;
  if (TEXT_EXT.has(extOf(base))) return true;
  return TEXT_NAMES.has(base);
}

/** A document by its name and folder: a text document (not requirements.txt, not a license) or any file in docs/ or doc/. */
function isDocLike(p) {
  const n = normPath(p);
  const base = baseName(n);
  const lower = base.toLowerCase();
  if (DOC_EXT.has(extOf(base)) && lower !== 'requirements.txt' && !lower.startsWith('license')) return true;
  return n.split('/').some((s) => s.toLowerCase() === 'docs' || s.toLowerCase() === 'doc');
}

/**
 * The files of the project the audit looks at, each list sorted by path with no duplicates:
 * named (files whose path or name is written in the task, any extension, no secrets), docs, tests, sources.
 */
function selectFiles(allPaths, taskText) {
  const all = uniq((Array.isArray(allPaths) ? allPaths : []).filter((p) => typeof p === 'string' && p.length > 0)).sort();
  const task = String(taskText == null ? '' : taskText).toLowerCase();
  const named = all.filter((p) => !isSecretPath(p)
    && (task.includes(normPath(p).toLowerCase()) || task.includes(baseName(p).toLowerCase())));
  const docs = all.filter((p) => isTextPath(p) && isDocLike(p));
  const docSet = new Set(docs);
  const tests = all.filter((p) => isTextPath(p) && !docSet.has(p) && isTestPath(p));
  const testSet = new Set(tests);
  const sources = all.filter((p) => isTextPath(p) && !docSet.has(p) && !testSet.has(p));
  return { named, docs, sources, tests };
}

/** Tokens for the project text of one audit call: half the context at most, and what is left after the prompt and the reasoning. */
function filesBudget({ ctx, maxTokens, reasoning }) {
  return Math.max(0, Math.min(maxTokens, Math.floor(ctx * 0.5), ctx - 6000 - 4000 - reasoning));
}

/** Reasoning tokens for one call: the setting, cut to what the context has room for. */
function reasoningFor({ ctx, promptTokens, setting }) {
  return Math.max(0, Math.min(setting, ctx - promptTokens - ANSWER_TOKENS - 256));
}

/** Output tokens for one call: the answer room plus the reasoning, cut to what the context has room for. */
function predictFor({ ctx, promptTokens, reasoning }) {
  return Math.max(1, Math.min(ANSWER_TOKENS + reasoning, ctx - promptTokens - 256));
}

/** One file as numbered lines: a header line with the path, then "N| text" for each line. */
function numbered(path, text) {
  const lines = String(text == null ? '' : text).split('\n');
  return `--- ${path}\n` + lines.map((ln, i) => `${i + 1}| ${ln}`).join('\n');
}

function blockTokens(block) {
  return estimateTokens([{ content: block }]);
}

/**
 * The project files for the audit prompt. Full load when every file fits the budget and the project has fewer
 * than 300 paths; otherwise only named files and documents, each file whole or not at all.
 * read(path) gives the text, '' when the file is missing or cannot be read. Files with a private key are left out.
 * Returns {full, content, included, omitted}.
 */
function loadProject({ selection, allPaths, read, budget, truncatedList }) { // eslint-disable-line no-unused-vars
  const sel = selection || {};
  const order = uniq([...(sel.docs || []), ...(sel.sources || []), ...(sel.tests || []), ...(sel.named || [])]);
  const paths = (Array.isArray(allPaths) ? allPaths : []).filter((p) => !isSecretPath(p));
  const blocks = new Map();
  for (const p of order) {
    if (isSecretPath(p)) continue;
    let text = '';
    try {
      text = read(p);
    } catch (e) {
      text = '';
    }
    if (typeof text !== 'string' || !text || text.includes(PRIVATE_KEY_MARK)) continue;
    blocks.set(p, numbered(p, text));
  }
  const ready = order.filter((p) => blocks.has(p));
  const total = ready.reduce((n, p) => n + blockTokens(blocks.get(p)), 0);
  const full = total <= budget && (Array.isArray(allPaths) ? allPaths.length : 0) < FULL_FILE_LIMIT;
  let included;
  if (full) {
    included = ready;
  } else {
    const cands = uniq([...(sel.named || []), ...(sel.docs || [])]).filter((p) => blocks.has(p));
    let used = 0;
    included = [];
    for (const p of cands) {
      const cost = blockTokens(blocks.get(p));
      if (used + cost <= budget) {
        used += cost;
        included.push(p);
      }
    }
  }
  const omitted = order.filter((p) => !included.includes(p));
  const head = full
    ? 'PROJECT FILES WITH LINE NUMBERS (all text files of the project):'
    : 'PROJECT FILES WITH LINE NUMBERS (documents and files named in the task; read the rest yourself):';
  const content = [head, `FILE LIST:\n${paths.join('\n')}`, ...included.map((p) => blocks.get(p))].join('\n\n');
  return { full, content, included, omitted };
}

const AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          rule: { type: 'string' },
          doc_file: { type: 'string' },
          doc_line: { type: 'number' },
          quote: { type: 'string' },
          code_file: { type: 'string' },
          code_line: { type: 'number' },
          status: { type: 'string', enum: STATUSES },
          note: { type: 'string' },
        },
        required: ['rule', 'doc_file', 'doc_line', 'quote', 'code_file', 'code_line', 'status', 'note'],
      },
    },
  },
  required: ['items'],
};

const AUDIT_SYSTEM = `You compare a project with its documents before any change is made. List every rule of the documents and of the task statement that concerns the parts of the project the task touches. For each rule say whether the code satisfies it now: status "holds", "violated", "missing" (nothing in the code does it yet) or "unclear" (it cannot be told from what you see). Every symptom that the task describes must be explained by at least one item. Do not stop at the first cause: go on through all the rules. For each item write "rule": one short sentence; "doc_file" and "doc_line": where the rule is written, or "task" and 0 when it comes from the task statement; "quote": words copied exactly, character for character, from one line of that file or of the task statement, without the line number; "code_file" and "code_line": the place in the code that satisfies or breaks it, or an empty string and 0; "note": what is wrong or why it holds, in one sentence. Do not invent rules. Reply with JSON only.`;

/** The task statement and the project content, for the audit call. */
function auditContext({ taskText, content }) {
  return `TASK:\n${taskText == null ? '' : taskText}\n\n${content}`;
}

/** The items of a model answer with the partial flag: {items, partial}, or null. The parsed value stays inside jsonanswer. */
function parseItems(text) {
  const p = jsonanswer.parseItems(text);
  return p ? { items: p.items, partial: p.partial } : null;
}

function normItem(x) {
  if (!x || typeof x !== 'object') return null;
  const rule = oneLine(x.rule);
  const quote = oneLine(x.quote);
  if (!rule || !quote) return null;
  const given = oneLine(x.status);
  return {
    rule,
    doc_file: oneLine(x.doc_file),
    doc_line: toInt(x.doc_line),
    quote,
    code_file: oneLine(x.code_file),
    code_line: toInt(x.code_line),
    status: STATUSES.includes(given) ? given : 'unclear',
    note: oneLine(x.note),
  };
}

/** The items of the audit answer with the partial flag: {items, partial, salvaged}, or null when nothing can be read. */
function parseAuditInfo(text) {
  const p = parseItems(text);
  if (!p) return null;
  const items = p.items.map(normItem).filter(Boolean);
  return { items, partial: p.partial, salvaged: p.partial ? items.length : 0 };
}

/** The items of the audit answer, or null when the answer cannot be read. */
function parseAudit(text) {
  const info = parseAuditInfo(text);
  return info ? info.items : null;
}

/** Where the rule is written, as the item lines show it: the document with its line and the quote, or the task. */
function where(it) {
  const f = oneLine(it.doc_file);
  if (!f || f.toLowerCase() === 'task') return `task "${it.quote}"`;
  return `${f}:${it.doc_line} "${it.quote}"`;
}

/**
 * Checks each item's quote: a task quote must be in the task text, a document quote must be in that file (the line
 * number is fixed to the real one). Drops duplicates by rule and anything past max. Gives ids A1, A2, ...
 * Returns {items, rejected}; a rejected item carries why: quote, dup or over.
 */
function verifyItems(items, { read, taskText, max }) {
  const cap = typeof max === 'number' ? max : Infinity;
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    const docFile = oneLine(it.doc_file);
    let row;
    if (!docFile || docFile.toLowerCase() === 'task') {
      if (!quoteInText(it.quote, taskText)) {
        rejected.push({ ...it, why: 'quote' });
        continue;
      }
      row = { ...it, doc_file: 'task', doc_line: 0 };
    } else {
      const r = verifyRules([{ rule: it.rule, quote: it.quote, file: docFile, line: it.doc_line }], read, { max: 1 });
      if (!r.confirmed.length) {
        rejected.push({ ...it, why: r.rejected.length ? r.rejected[0].why : 'quote' });
        continue;
      }
      row = { ...it, doc_file: r.confirmed[0].file, doc_line: r.confirmed[0].line };
    }
    const key = String(row.rule || '').toLowerCase().trim();
    if (seen.has(key)) {
      rejected.push({ ...it, why: 'dup' });
      continue;
    }
    if (accepted.length >= cap) {
      rejected.push({ ...it, why: 'over' });
      continue;
    }
    seen.add(key);
    accepted.push({ ...row, id: `A${accepted.length + 1}` });
  }
  return { items: accepted, rejected };
}

/** The items that are not satisfied or not confirmed yet. */
function openItems(items) {
  return (Array.isArray(items) ? items : []).filter((it) => OPEN_STATUSES.includes(it.status));
}

/** One item as a line: "A1. [violated] rule (doc:line "quote") code: file:line - note". */
function itemLine(it) {
  let s = `${it.id}. [${it.status}] ${it.rule} (${where(it)})`;
  if (it.code_file) s += ` code: ${it.code_file}:${it.code_line}`;
  if (it.note) s += ` - ${it.note}`;
  return s;
}

const REPORT_PLACE = /(в конце|наприкінці|у кінці|в кінці|at the end|final (report|answer|reply)|in (the|your) (report|answer|reply)|в (своём |итоговом )?(отчёте|отчете|ответе)|у (своєму |підсумковому )?(звіті|відповіді))(?![\p{L}])/iu;
const REPORT_VERB = /(напи[сш]|укаж|указ|сообщ|перечисл|объясн|вкаж|вказ|повідом|поясн|перелічи|write|state|say|tell|list|mention|explain|report)/iu;

/** A rule of the task about the report itself ("at the end write the cause"): it can be judged only with the report. */
function isReportRule(it) {
  const where = String((it && it.doc_file) || '').toLowerCase();
  const text = `${(it && it.rule) || ''} ${(it && it.quote) || ''}`;
  return (!where || where === 'task') && REPORT_PLACE.test(text) && REPORT_VERB.test(text);
}

// the point numbers are for the hub and the agent: the owner does not know them
const NO_NUMBERS = ' In your report do not write the numbers of the points (A1, A2, ...): the owner does not see this list.';

const NOTE_TEXTS = {
  Russian: { head: 'Сверка с заданием', notDone: 'не выполнено', unsure: 'не подтверждено', more: (n) => `и ещё ${n}`, fail: (r) => `не проведена: ${r}`, skipped: (r) => `после последних правок не проведена${r ? `: ${r}` : ''}`, reasons: { 'the step budget is used': 'кончились шаги', 'the time budget is used': 'кончилось время', 'the changed files do not fit the context window': 'изменённые файлы не помещаются в контекст', 'the answer of the check could not be read': 'ответ проверки не читается' }, other: 'ошибка проверки' },
  Ukrainian: { head: 'Звірка із завданням', notDone: 'не виконано', unsure: 'не підтверджено', more: (n) => `і ще ${n}`, fail: (r) => `не проведена: ${r}`, skipped: (r) => `після останніх правок не проведена${r ? `: ${r}` : ''}`, reasons: { 'the step budget is used': 'скінчилися кроки', 'the time budget is used': 'скінчився час', 'the changed files do not fit the context window': 'змінені файли не вміщаються в контекст', 'the answer of the check could not be read': 'відповідь перевірки не читається' }, other: 'помилка перевірки' },
  English: { head: 'Not verified by the audit', notDone: 'not done', unsure: 'not confirmed', more: (n) => `and ${n} more`, fail: (r) => `the check did not run: ${r}`, skipped: (r) => `the changes were not checked against the task${r ? `: ${r}` : ''}`, reasons: {}, other: null },
};

/** The message that puts the open points into the agent plan. */
function planMessage(open) {
  return 'The project was checked against its documents and the task. The points below are not satisfied or not confirmed yet. Fix each one, or show that it already holds. For each point add a test to the test folder of the project, in the style of the tests there; these tests stay in the project: give them normal names, never *.tmp.test.js, and do not delete them.' + NO_NUMBERS + '\n\n'
    + (Array.isArray(open) ? open : []).map(itemLine).join('\n');
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          n: { type: 'number' },
          status: { type: 'string', enum: REVIEW_STATUSES },
          note: { type: 'string' },
        },
        required: ['n', 'status', 'note'],
      },
    },
  },
  required: ['items'],
};

const REVIEW_SYSTEM = `You check finished work that you have not seen being made. You get the task statement, the documents of the project, a list of rules and the current text of the files concerned. For every numbered rule decide from these texts alone: "holds" or "violated". Answer "holds" only when the text you are given shows that the rule is satisfied. Give "n" (the number of the rule), "status" and "note": one sentence naming what is missing. Do not skip a rule. Reply with JSON only.`;

const FILE_MISSING = '(the file does not exist)';

/**
 * The text of the independent check: the task, the rules (numbered, no status), the changed files first, then the
 * other files, then the documents. TASK and RULES always go in; the rest is whole files only, within the budget.
 * Returns {content, omitted, omittedChanged}.
 */
function reviewContext({ taskText, items, files, docs, budget }) {
  const cost = (s) => estimateTokens([{ content: s }]);
  const list = Array.isArray(items) ? items : [];
  const taskPart = `TASK:\n${taskText == null ? '' : taskText}`;
  const rulesPart = `RULES:\n${list.map((it, i) => `${i + 1}. ${it.rule} (${where(it)})`).join('\n')}`;
  let used = cost(taskPart) + cost(rulesPart);
  const fileList = Array.isArray(files) ? files : [];
  const ordered = [...fileList.filter((f) => f.changed), ...fileList.filter((f) => !f.changed)];
  const omitted = [];
  const omittedChanged = [];
  const fileBlocks = [];
  for (const f of ordered) {
    const tag = f.changed ? ' (changed)' : ' (not changed)';
    const text = typeof f.text === 'string' ? f.text : '';
    const block = text ? numbered(f.path + tag, text) : `--- ${f.path}${tag}\n${FILE_MISSING}`;
    const c = cost(block);
    if (used + c <= budget) {
      used += c;
      fileBlocks.push(block);
    } else {
      (f.changed ? omittedChanged : omitted).push(f.path);
    }
  }
  const docBlocks = [];
  for (const d of Array.isArray(docs) ? docs : []) {
    const block = numbered(d.path, typeof d.text === 'string' ? d.text : '');
    const c = cost(block);
    if (used + c <= budget) {
      used += c;
      docBlocks.push(block);
    } else {
      omitted.push(d.path);
    }
  }
  const content = [
    taskPart,
    rulesPart,
    `FILES:\n${fileBlocks.join('\n\n')}`,
    `DOCUMENTS:\n${docBlocks.join('\n\n')}`,
  ].join('\n\n');
  return { content, omitted, omittedChanged };
}

// The same schema plus optional evidence fields; REVIEW_SCHEMA itself stays as it is.
const REVIEW_SCHEMA_EVIDENCE = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          n: { type: 'number' },
          status: { type: 'string', enum: REVIEW_STATUSES },
          note: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'number' },
          quote: { type: 'string' },
        },
        required: ['n', 'status', 'note'],
      },
    },
  },
  required: ['items'],
};

/**
 * The answer of the independent check: {violated: [{item, note}], unanswered: [id]}, or null when the answer is
 * not usable. The first answer for each rule number counts; a status other than holds or violated is no answer.
 */
function parseReview(text, items) {
  const obj = parseItems(text);
  if (!obj) return null;
  const list = Array.isArray(items) ? items : [];
  const answered = new Map();
  const seenN = new Set();
  let good = 0;
  for (const x of obj.items) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
    const n = toInt(x.n);
    if (n < 1 || n > list.length || seenN.has(n)) continue;
    seenN.add(n);
    const status = oneLine(x.status);
    if (!REVIEW_STATUSES.includes(status)) continue;
    good += 1;
    const file = oneLine(x.file);
    const quote = oneLine(x.quote);
    const evidence = file || quote ? { file, line: toInt(x.line), quote } : null;
    answered.set(n, { status, note: oneLine(x.note), evidence });
  }
  if (list.length && good === 0) return null;
  const violated = [];
  const unanswered = [];
  list.forEach((it, i) => {
    const a = answered.get(i + 1);
    if (!a) unanswered.push(it.id);
    else if (a.status === 'violated') violated.push(a.evidence ? { item: it, note: a.note, evidence: a.evidence } : { item: it, note: a.note });
  });
  const out = { violated, unanswered };
  if (obj.partial) {
    out.partial = true;
    out.salvaged = good;
  }
  return out;
}

function lineCount(text) {
  const s = String(text == null ? '' : text);
  return s.endsWith('\n') ? s.split('\n').length - 1 : s.split('\n').length;
}

function pathKey(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

/**
 * Splits the violated items of the check into grounded and ungrounded ones. files = [{path, text}], the files the checker saw.
 * An item is grounded when: (a) evidence.file is one of the files and evidence.line is a line of it;
 * (b) evidence.quote (without a leading "N| ") is at least 8 characters and is in the text of one of the files;
 * (c) the note has "path:number" for one of the files with a line number in the file.
 */
function groundedViolations(violated, files) {
  const list = Array.isArray(violated) ? violated : [];
  const fs = (Array.isArray(files) ? files : []).map((f) => ({ key: pathKey(f && f.path), text: f && typeof f.text === 'string' ? f.text : '', lines: lineCount(f && f.text) }));
  const grounded = [];
  const ungrounded = [];
  for (const v of list) {
    const ev = v && v.evidence;
    const note = String((v && v.note) || '');
    let ok = false;
    if (ev && ev.file) {
      const f = fs.find((x) => x.key === pathKey(ev.file));
      if (f && Number.isInteger(ev.line) && ev.line >= 1 && ev.line <= f.lines) ok = true;
    }
    if (!ok && ev && ev.quote) {
      const q = String(ev.quote).trim().replace(/^\d+\|\s?/, '').trim();
      if (q.length >= 8 && fs.some((x) => quoteInText(q, x.text))) ok = true;
    }
    if (!ok) {
      for (const m of note.matchAll(/([^\s:()"'`]+):(\d+)/g)) {
        const f = fs.find((x) => x.key === pathKey(m[1]));
        const n = Number(m[2]);
        if (f && n >= 1 && n <= f.lines) { ok = true; break; }
      }
    }
    (ok ? grounded : ungrounded).push(v);
  }
  return { grounded, ungrounded };
}

/** The message that sends the agent back with the rules the independent check found not satisfied. */
function returnMessage(violated) {
  return 'An independent check of the changes found rules that are still not satisfied. Fix each one (with a test), then report.' + NO_NUMBERS + '\n\n'
    + (Array.isArray(violated) ? violated : []).map((v) => `${v.item.id}. ${v.item.rule} (${where(v.item)}) - ${v.note}`).join('\n');
}

/**
 * The key of a finding for the repeat check: the item id and the note, lower case, punctuation and symbols
 * replaced by spaces, spaces collapsed. The same item with another text is another finding.
 */
function findingKey(v) {
  const id = v && v.item ? v.item.id : '';
  return `${id}|${String((v && v.note) || '')}`.toLowerCase().replace(/[\p{P}\p{S}]/gu, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The state of one task's audit: the items, the rounds used, the last check result, and the problems to report.
 * fail(reason) is a failed audit (no editsCount); fail(reason, editsCount) is a failed check of the changes.
 */
function createAuditState({ rounds, exempt }) {
  const isExempt = typeof exempt === 'function' ? exempt : () => false; // (asklimits): points that do not count as not done
  const maxRounds = Math.max(0, Math.trunc(Number(rounds) || 0));
  let items = [];
  let used = 0;
  const sent = new Set(); // keys of the findings already sent back to the agent
  let auditFail = null; // first reason the audit itself failed
  let reviewFail = null; // first reason the check of the changes failed; the next good record clears it
  let reviewedAt = null; // editsCount at the last check
  let violated = [];
  let unanswered = [];
  let skipReason = null; // why the changes were not checked (a budget used up before the check); cleared by the next record

  function fail(reason, editsCount) {
    if (editsCount === undefined || editsCount === null) {
      if (auditFail === null) auditFail = String(reason);
      return;
    }
    reviewedAt = editsCount;
    if (reviewFail === null) reviewFail = String(reason);
  }

  function record(result, editsCount) {
    const r = result || {};
    violated = Array.isArray(r.violated) ? r.violated : [];
    unanswered = Array.isArray(r.unanswered) ? r.unanswered : [];
    reviewedAt = editsCount === undefined ? null : editsCount;
    reviewFail = null;
    skipReason = null;
  }

  function problems(editsCount) {
    const reason = auditFail !== null ? auditFail : reviewFail;
    if (reason !== null) return [`audit: ${reason}`];
    if (editsCount === 0) return openItems(items).filter((it) => !isReportRule(it) && !isExempt(it)).map((it) => `not done (audit ${it.id}): ${it.rule}`);
    if (reviewedAt !== editsCount && items.length) {
      return [`audit: the changes were not checked against the list${skipReason !== null ? `: ${skipReason}` : ''}`];
    }
    const out = violated.filter((v) => !isExempt(v.item)).map((v) => `not done (audit ${v.item.id}): ${v.item.rule}`);
    for (const id of unanswered) {
      const it = items.find((x) => x.id === id);
      if (it && isExempt(it)) continue;
      out.push(`not confirmed (audit ${id}): ${it ? it.rule : ''}`);
    }
    return out;
  }

  return {
    setItems(list) {
      items = Array.isArray(list) ? list.slice() : [];
    },
    fail,
    record,
    skip(reason) {
      skipReason = String(reason);
    },
    // the findings that were not sent back to the agent yet
    unsent: (list) => (Array.isArray(list) ? list : []).filter((v) => !sent.has(findingKey(v))),
    markSent(list) {
      for (const v of Array.isArray(list) ? list : []) sent.add(findingKey(v));
    },
    canReturn: () => used < maxRounds,
    useRound() {
      used += 1;
      return used;
    },
    round: () => used,
    items: () => items.slice(),
    reviewedAt: () => reviewedAt,
    checked: (editsCount) => reviewedAt === editsCount && reviewFail === null && auditFail === null,
    problems,
    // the lines for the report: the owner's language, no point numbers, two lines at most
    note(editsCount, language) {
      const p = problems(editsCount);
      if (!p.length) return '';
      const t = NOTE_TEXTS[language] || NOTE_TEXTS.English;
      const why = (r) => (r === null ? null : t.reasons[r] || t.other || r);
      const reason = auditFail !== null ? auditFail : reviewFail;
      if (reason !== null) return `${t.head}: ${t.fail(why(reason))}.`;
      if (editsCount !== 0 && reviewedAt !== editsCount && items.length) return `${t.head}: ${t.skipped(why(skipReason))}.`;
      const line = (label, rules) => {
        const shown = rules.slice(0, 3).map((r) => { const x = oneLine(r).replace(/[.;]+$/, ''); return x.length > 120 ? `${x.slice(0, 117)}...` : x; });
        return `${label}: ${shown.join('; ')}${rules.length > 3 ? `; ${t.more(rules.length - 3)}` : ''}.`;
      };
      const rulesOf = (mark) => p.filter((x) => x.startsWith(mark)).map((x) => x.replace(/^[^:]*: /, ''));
      const lines = [['not done', t.notDone], ['not confirmed', t.unsure]].map(([mark, label]) => [label, rulesOf(mark)]).filter(([, rules]) => rules.length).map(([label, rules]) => line(label, rules));
      return `${t.head}: ${lines.join('\n')}`;
    },
  };
}

module.exports = {
  isSecretPath,
  isTextPath,
  selectFiles,
  filesBudget,
  reasoningFor,
  numbered,
  loadProject,
  AUDIT_SCHEMA,
  AUDIT_SYSTEM,
  AUDIT_FILES_PREFIX,
  auditContext,
  ANSWER_TOKENS,
  AUDIT_SHAPE,
  REVIEW_SHAPE,
  predictFor,
  parseItems,
  parseAuditInfo,
  parseAudit,
  verifyItems,
  openItems,
  itemLine,
  planMessage,
  REVIEW_SCHEMA,
  REVIEW_SCHEMA_EVIDENCE,
  REVIEW_SYSTEM,
  EVIDENCE_ASK,
  REVIEW_SHAPE_EVIDENCE,
  groundedViolations,
  reviewContext,
  parseReview,
  returnMessage,
  isReportRule,
  createAuditState,
};
