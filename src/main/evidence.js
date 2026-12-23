// Evidence checks of a run: the project rules for "do it like the others" tasks, a check that each rule quote is really
// in the file, one more try to write a test for a requirement that has none, and the evidence (file and line) for a
// requirement that no test checks. Pure module: file reads come in as functions (no fs).
const { stripWrapper, tryJson, scanJsonText } = require('./edgetests');

const RULE_EXTS = ['.md', '.rst', '.adoc', '.js', '.cjs', '.mjs', '.ts', '.json', '.txt', '.py', '.html', '.css'];
const RULE_FILES_MAX = 60;
const FILE_CONTEXT_MAX = 8000; // characters of one file in the rules context
const DOC_CONTEXT_MAX = 16000; // characters of one documentation file in the rules context
const RULES_MAX = 8; // rules kept after the check
const QUOTE_MIN = 8; // shortest rule quote that counts as proof
const TESTABLE = ['behaviour', 'preserve', 'limit'];

// "like the other files" style phrases. Russian has no \b here: \b does not work with Cyrillic letters.
const NEIGHBORS_RU = /как (и )?(у )?(соседн|остальн|друг(ие|их|ой|ая|ую))|так(ой|ая|ое|ие)? же,? (как|образом)|в (том|таком) же (стиле|духе|формате|виде)|в стиле (проекта|остальн|соседн|существующ)|по образцу|по аналогии|аналогично|как (это )?(уже )?(сделан|принят|оформлен|устроен)|как (в остальн|везде)/i;
const NEIGHBORS_EN = /\b(like (the )?(other|rest|neighbou?ring|existing|sibling)|same (way|style|pattern|format|convention)s? (as|like)|in the (same|existing) (style|way|manner)|just like|consistent with|follow(ing)? (the )?(existing|same|project|established)|as (the )?(other|existing|rest)|match(ing)? the (existing|other|style)|same (way|style|pattern|format|convention)s? (that )?(the |all )?(other|existing|rest|neighbou?ring|sibling)|the way (the |all )?(other|existing|rest of the|neighbou?ring|sibling) )/i;

/** True when the task asks to do the work the way the neighbouring code already does it (Russian or English phrases). */
function asksLikeNeighbors(text) {
  const s = String(text == null ? '' : text);
  return NEIGHBORS_RU.test(s) || NEIGHBORS_EN.test(s);
}

const RULES_SCHEMA = {
  type: 'object',
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          rule: { type: 'string' },
          quote: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'number' },
        },
        required: ['rule', 'quote', 'file', 'line'],
      },
    },
  },
  required: ['rules'],
};

const RULES_SYSTEM = `Find the rules of the project that apply to this task and that the result must obey: what the documentation of the project says must hold, and conventions that the code and the tests of the given files really show (how neighbouring things are named, registered, documented, validated, reported, tested). Prefer rules that can be checked by running code. For each rule write \"rule\": one short sentence; \"quote\": words copied exactly, character for character, from one line of a given file that show the rule; \"file\": its path; \"line\": the line number printed before that line, without the number itself in the quote. Give only rules that matter for this task, at most 8. Do not invent. Reply with JSON only.`;

/** Path normalized: slashes, no leading ./, trimmed. */
function normPath(p) {
  return String(p == null ? '' : p).trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/** True for paths that must never be read: absolute, with a '..' part, or with a part that starts with '.hub-'. */
function unsafePath(p) {
  const n = normPath(p);
  if (!n || n.startsWith('/') || /^[A-Za-z]:/.test(n)) return true;
  return n.split('/').some((seg) => seg === '..' || seg.startsWith('.hub-'));
}

/** Lowercase extension of a path ('' when none). */
function extOf(p) {
  const m = /\.[^./]+$/.exec(normPath(p));
  return m ? m[0].toLowerCase() : '';
}

/** Words of the task (4 or more letters or digits, lowercase, unique). */
function taskWords(text) {
  const words = new Set();
  for (const m of String(text == null ? '' : text).toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (m[0].length >= 4) words.add(m[0]);
  }
  return [...words];
}

/** Documentation extensions: a file with one of them is documentation wherever it is (requirements.txt and LICENSE* are not). */
const DOC_EXTS = ['.md', '.rst', '.adoc', '.txt'];

/**
 * True when the task text refers to the project documentation: a path in docs/ or doc/, a name of a *.md, *.rst or *.adoc
 * file, README, "documented", "documentation", "in the docs", "specification", or the Russian words for the same.
 */
function refersToDocs(text) {
  const s = String(text == null ? '' : text);
  return (
    /\bdocs?\//i.test(s) ||
    /\.(md|rst|adoc)\b/i.test(s) ||
    /\bREADME\b/i.test(s) ||
    /\b(documented|documentation|in the docs|specification)\b/i.test(s) ||
    /документац|задокументирован|в доках|по докам|описан(о|а|ы)? в /i.test(s)
  );
}

/**
 * True for a documentation file: .md .rst .adoc .txt anywhere, or a file with a readable extension inside a docs/ or doc/
 * folder. Never requirements.txt, LICENSE*, anything in node_modules or .git, nor a .hub-* part.
 */
function isDocPath(p) {
  const n = normPath(p);
  if (!n || unsafePath(n)) return false;
  const segs = n.split('/');
  if (segs.some((seg) => seg === 'node_modules' || seg === '.git')) return false;
  const base = segs[segs.length - 1].toLowerCase();
  if (base === 'requirements.txt' || base.startsWith('license')) return false;
  const ext = extOf(n);
  if (DOC_EXTS.includes(ext)) return true;
  return segs.slice(0, -1).some((seg) => seg.toLowerCase() === 'docs' || seg.toLowerCase() === 'doc') && RULE_EXTS.includes(ext);
}

/**
 * How much a documentation file relates to the task: +100 when its full path or its file name is in the task text,
 * +20 when its folder is named in the task as "folder/", +5 per task word in the path, and (with readText) +3 per module
 * name that is in both the task and the document, +1 per task word in the document.
 */
function docScore(p, { taskLower, words, modules, readText }) {
  const n = normPath(p);
  const nl = n.toLowerCase();
  const segs = nl.split('/');
  const base = segs[segs.length - 1];
  const dir = segs.length > 1 ? segs.slice(0, -1).join('/') : '';
  let score = 0;
  if (taskLower.includes(nl) || taskLower.includes(base)) score += 100;
  if (dir && taskLower.includes(`${dir}/`)) score += 20;
  for (const w of words) if (nl.includes(w)) score += 5;
  if (typeof readText === 'function') {
    let text = '';
    try {
      const t = readText(p);
      text = typeof t === 'string' ? t.toLowerCase() : '';
    } catch (e) {
      text = '';
    }
    for (const m of modules) if (taskLower.includes(m) && text.includes(m)) score += 3;
    for (const w of words) if (text.includes(w)) score += 1;
  }
  return score;
}

/**
 * Files to read for the project rules, in this order: the files the task names; the documentation files (isDocPath),
 * the most related to the task first (docScore), ties by path; then the other files sorted by how many task words their
 * path has (more first), non-json before json, then by name. Max 60. readText(path) -> text is optional.
 */
function pickRuleFiles(namedPaths, allPaths, taskText, readText) {
  const usable = (p) => {
    const n = normPath(p);
    if (!n || unsafePath(n)) return false;
    const segs = n.split('/');
    if (segs.some((seg) => seg === 'node_modules' || seg === '.git')) return false;
    if (segs[segs.length - 1] === 'package-lock.json') return false;
    return RULE_EXTS.includes(extOf(n));
  };
  const out = [];
  const seen = new Set();
  const add = (p) => {
    const key = normPath(p);
    if (seen.has(key) || out.length >= RULE_FILES_MAX) return;
    seen.add(key);
    out.push(p);
  };

  (Array.isArray(namedPaths) ? namedPaths : []).filter(usable).forEach(add);
  const all = (Array.isArray(allPaths) ? allPaths : []).filter(usable);

  const words = taskWords(taskText);
  const taskLower = String(taskText == null ? '' : taskText).toLowerCase();
  const modules = [
    ...new Set(
      all
        .filter((p) => !isDocPath(p))
        .map((p) => normPath(p).split('/').pop().replace(/\.[^./]+$/, '').toLowerCase())
        .filter((m) => m.length >= 3),
    ),
  ];
  const docs = all
    .filter((p) => isDocPath(p))
    .map((p) => ({ p, score: docScore(p, { taskLower, words, modules, readText }) }));
  docs.sort((a, b) => {
    const x = normPath(a.p);
    const y = normPath(b.p);
    return (b.score - a.score) || (x < y ? -1 : x > y ? 1 : 0);
  });
  docs.forEach((d) => add(d.p));

  const rest = all
    .filter((p) => !isDocPath(p))
    .map((p) => {
      const n = normPath(p).toLowerCase();
      const score = words.filter((w) => n.includes(w)).length;
      return { p, n, score, rank: extOf(p) === '.json' ? 1 : 0 };
    });
  rest.sort((a, b) => (b.score - a.score) || (a.rank - b.rank) || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
  rest.forEach((r) => add(r.p));
  return out;
}

/**
 * The user message for the rules model and which files went in: {content, included, truncated, omitted} (paths).
 * Task, project tree, then file contents with line numbers ("1| text"). A documentation file gets at most DOC_CONTEXT_MAX
 * characters, other files FILE_CONTEXT_MAX; all blocks together at most maxChars; cut by whole lines.
 * included: all lines in; truncated: some lines in; omitted: nothing in (no text, or no budget left).
 */
function rulesContextInfo({ taskText, tree, files, maxChars = 30000 } = {}) {
  const treeText = Array.isArray(tree) ? tree.join('\n') : String(tree == null ? '' : tree);
  const head = `TASK:\n${taskText == null ? '' : taskText}\n\nPROJECT FILES:\n${treeText}\n\nFILE CONTENTS:\n`;
  let budget = maxChars;
  const blocks = [];
  const included = [];
  const truncated = [];
  const omitted = [];
  for (const f of Array.isArray(files) ? files : []) {
    const path = f && f.path != null ? String(f.path) : '';
    const text = f && f.text != null ? String(f.text) : '';
    if (!text || budget <= 0) {
      omitted.push(path);
      continue;
    }
    const header = `--- ${path}\n`;
    const cap = isDocPath(path) ? DOC_CONTEXT_MAX : FILE_CONTEXT_MAX;
    const limit = Math.min(cap, budget - header.length);
    const rows = [];
    let used = 0;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const row = `${i + 1}| ${lines[i]}`;
      const cost = row.length + (rows.length ? 1 : 0);
      if (used + cost > limit) break;
      used += cost;
      rows.push(row);
    }
    if (rows.length === 0) {
      omitted.push(path);
      continue;
    }
    const block = header + rows.join('\n');
    budget -= block.length;
    blocks.push(block);
    (rows.length === lines.length ? included : truncated).push(path);
  }
  return { content: head + blocks.join('\n'), included, truncated, omitted };
}

/** The user message for the rules model (see rulesContextInfo). */
function rulesContext(args) {
  return rulesContextInfo(args).content;
}

/** Collapses whitespace; '' for a value that is not a string. */
function oneLine(v) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
}

/** Parses a model answer: plain JSON first, then the repaired text. null when nothing parses. */
function parseJsonSafe(text) {
  const base = stripWrapper(String(text == null ? '' : text));
  const first = tryJson(base);
  if (first.ok) return first.value;
  const second = tryJson(scanJsonText(base).out);
  return second.ok ? second.value : null;
}

/** The rules of a model answer: [{rule, quote, file, line}]. Never throws; bad items are skipped. */
function parseRules(text) {
  try {
    const value = parseJsonSafe(text);
    const list = value && typeof value === 'object' && Array.isArray(value.rules) ? value.rules : [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rule = oneLine(item.rule);
      const quote = oneLine(item.quote);
      const file = typeof item.file === 'string' ? item.file.trim() : '';
      if (!rule || !quote || !file) continue;
      const line = typeof item.line === 'number' && Number.isFinite(item.line) ? Math.trunc(item.line) : 0;
      out.push({ rule, quote, file, line });
    }
    return out;
  } catch (e) {
    return [];
  }
}

/**
 * Finds the quote in the file (spaces collapsed, case kept; the quote may run over a line end).
 * Returns the 1-based line where the quote starts, the hit nearest to [declared], or null when it is not in the file.
 */
function locateQuote(text, quote, declared) {
  const starts = [];
  let flat = '';
  text.split(/\r?\n/).forEach((ln, i) => {
    const seg = ln.replace(/\s+/g, ' ').trim();
    if (!seg) return;
    if (flat) flat += ' ';
    starts.push({ start: flat.length, line: i + 1 });
    flat += seg;
  });
  const q = quote.replace(/\s+/g, ' ').trim();
  const lineAt = (pos) => {
    let best = starts[0].line;
    for (const s of starts) {
      if (s.start > pos) break;
      best = s.line;
    }
    return best;
  };
  const hits = [];
  let from = 0;
  for (;;) {
    const p = flat.indexOf(q, from);
    if (p < 0) break;
    hits.push(lineAt(p));
    from = p + 1;
  }
  if (hits.length === 0) return null;
  let best = hits[0];
  for (const h of hits) {
    if (Math.abs(h - declared) < Math.abs(best - declared)) best = h;
  }
  return best;
}

/**
 * Keeps the rules whose quote is really in the file. readText(path) -> text ('' when no file).
 * A confirmed rule gets the line where its quote starts. Returns {confirmed, rejected}; rejected has why:
 * path | file | quote | dup | over.
 */
function verifyRules(rules, readText, { max = RULES_MAX } = {}) {
  const confirmed = [];
  const rejected = [];
  const seen = new Set();
  const read = (p) => {
    try {
      const t = readText(p);
      return typeof t === 'string' ? t : '';
    } catch (e) {
      return '';
    }
  };
  for (const r of Array.isArray(rules) ? rules : []) {
    const rule = String(r && r.rule != null ? r.rule : '');
    const quote = String(r && r.quote != null ? r.quote : '');
    const line = r && typeof r.line === 'number' ? r.line : 0;
    const path = normPath(r && r.file);
    const base = { rule, quote, file: path, line };
    if (!path || unsafePath(path)) {
      rejected.push({ ...base, why: 'path' });
      continue;
    }
    const text = read(path);
    if (!text.trim()) {
      rejected.push({ ...base, why: 'file' });
      continue;
    }
    const q = quote.replace(/\s+/g, ' ').trim();
    const found = q.length >= QUOTE_MIN ? locateQuote(text, q, line) : null;
    if (found === null) {
      rejected.push({ ...base, why: 'quote' });
      continue;
    }
    const key = rule.toLowerCase().trim();
    if (seen.has(key)) {
      rejected.push({ ...base, why: 'dup' });
      continue;
    }
    seen.add(key);
    if (confirmed.length >= max) {
      rejected.push({ ...base, why: 'over' });
      continue;
    }
    confirmed.push({ rule, quote, file: path, line: found });
  }
  return { confirmed, rejected };
}

/** A kept requirement for a confirmed project rule: no test yet, so it goes to the retry step. */
function ruleRequirement(r) {
  return {
    quote: `${r.rule} [project rule, ${r.file}:${r.line}: "${r.quote}"]`.slice(0, 300),
    kind: 'other',
    test: '',
    limit: null,
    reason: 'empty',
  };
}

const RETRY_SCHEMA = {
  type: 'object',
  properties: {
    tests: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          n: { type: 'number' },
          kind: { type: 'string', enum: ['behaviour', 'preserve'] },
          test: { type: 'string' },
        },
        required: ['n', 'kind', 'test'],
      },
    },
  },
  required: ['tests'],
};

const RETRY_SYSTEM = `Some requirements of a task still have no test. For each numbered requirement that can be checked by running code write \"test\": one self-contained CommonJS script that runs as if it were a file in the project folder (require('./src/file.js')), uses node:assert, checks this one requirement, and exits with an error when it is not met. Take inputs and expected values only from the task statement, the quoted project rule and the project files. Give its number in \"n\" and kind: \"preserve\" when existing behaviour must stay, else \"behaviour\". Leave out a requirement that cannot be checked by running code; never write a test that cannot fail. Reply with JSON only.`;

/** The requirements that are kept as kind 'other' with reason 'empty' (no test yet), same objects, same order. */
function needsTest(kept) {
  return (Array.isArray(kept) ? kept : []).filter((k) => k && k.kind === 'other' && k.reason === 'empty');
}

/** The base context plus the numbered requirements that still have no test. */
function retryContext(baseContext, items) {
  const list = Array.isArray(items) ? items : [];
  const lines = list.map((it, i) => `${i + 1}. ${it.quote}`);
  return `${baseContext}\n\nREQUIREMENTS THAT HAVE NO TEST YET:\n${lines.join('\n')}`;
}

/**
 * Puts the tests of the retry answer into the requirements. A record counts when n points to one of [items], kind is
 * behaviour or preserve and test is not blank; the first record per n is the one used. Kept total of testable kinds
 * (behaviour, preserve, limit) never goes over max. Returns a new array; [kept] is not changed.
 */
function mergeRetry(kept, items, text, { max = Infinity } = {}) {
  const result = Array.isArray(kept) ? kept.slice() : [];
  const list = Array.isArray(items) ? items : [];
  let value = null;
  try {
    value = parseJsonSafe(text);
  } catch (e) {
    value = null;
  }
  const tests = value && typeof value === 'object' && Array.isArray(value.tests) ? value.tests : [];
  let testable = result.filter((k) => k && TESTABLE.includes(k.kind)).length;
  const done = new Set();
  for (const t of tests) {
    if (!t || typeof t !== 'object') continue;
    const n = t.n;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > list.length) continue;
    if (t.kind !== 'behaviour' && t.kind !== 'preserve') continue;
    if (typeof t.test !== 'string' || t.test.trim() === '') continue;
    if (done.has(n)) continue;
    done.add(n);
    const item = list[n - 1];
    const idx = result.indexOf(item);
    if (idx < 0) continue;
    if (testable >= max) continue;
    const { reason, ...rest } = item;
    result[idx] = { ...rest, kind: t.kind, test: t.test };
    testable += 1;
  }
  return result;
}

const EVIDENCE_TOOL = {
  type: 'function',
  function: {
    name: 'ws_evidence',
    description: 'For a requirement that no test checks: show the place in the project that satisfies it. Give the id of the requirement, the file and the line number. The system checks that the line exists.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'requirement id, for example R2' },
        file: { type: 'string', description: 'file path relative to the project folder' },
        line: { type: 'number', description: 'line number in that file' },
      },
      required: ['id', 'file', 'line'],
    },
  },
};

/**
 * Evidence store. list() is accept.list(). A requirement needs evidence when it is kind 'other' or retired.
 * A proof is good only while its file exists and one of its lines (trimmed) still equals the saved text.
 */
function createEvidence({ readText, list } = {}) {
  const read = (p) => {
    try {
      const t = typeof readText === 'function' ? readText(p) : '';
      return typeof t === 'string' ? t : '';
    } catch (e) {
      return '';
    }
  };
  const entries = () => {
    try {
      return (typeof list === 'function' ? list() : null) || [];
    } catch (e) {
      return [];
    }
  };
  const proofById = new Map();

  const needed = () => entries()
    .filter((e) => e && (e.kind === 'other' || e.status === 'retired'))
    .map((e) => ({ id: e.id, quote: e.quote }));

  const validProof = (p) => {
    const text = read(p.file);
    if (!text) return null;
    return text.split(/\r?\n/).some((l) => l.trim() === p.text) ? p : null;
  };

  const proofFor = (id) => {
    const p = proofById.get(id);
    return p ? validProof(p) : null;
  };

  /** Stores the evidence for one requirement. Returns {ok, result}; result is the text for the model. */
  function submit({ id, file, line } = {}) {
    const fail = (why) => ({ ok: false, result: why });
    if (!needed().some((n) => n.id === id)) {
      return fail(`${id} is not a requirement that needs evidence`);
    }
    const path = normPath(file);
    if (!path || unsafePath(path)) {
      return fail(`${id}: file must be a path inside the project folder, relative to it`);
    }
    const text = read(path);
    if (!text) return fail(`${id}: file ${path} not found`);
    const lines = text.split(/\r?\n/);
    if (!Number.isInteger(line) || line < 1 || line > lines.length) {
      return fail(`${id}: line ${line} does not exist in ${path} (the file has ${lines.length} lines)`);
    }
    const t = lines[line - 1].trim();
    if (!/[\p{L}\p{N}]/u.test(t)) {
      return fail(`${id}: line ${line} of ${path} has no letters or digits, give the line of code that does the job`);
    }
    proofById.set(id, { id, file: path, line, text: t });
    return { ok: true, result: `${id}: evidence accepted (${path}:${line})` };
  }

  /** Requirements that need evidence and have no valid proof now. */
  function open() {
    return needed().filter((n) => !proofFor(n.id));
  }

  /** Valid proofs of the requirements that need evidence: [{id, file, line}]. */
  function proofs() {
    const out = [];
    for (const n of needed()) {
      const p = proofFor(n.id);
      if (p) out.push({ id: p.id, file: p.file, line: p.line });
    }
    return out;
  }

  return { needed, open, submit, proofs };
}

const FACT_SENTENCE =
  ' Some sentences of the statement only describe the current situation: a symptom that was seen, what exists or where it is, what passes today. They ask nothing of the result: give them kind "fact" and no test. When in doubt, it is a requirement, not a fact.';

/** Adds 'fact' to every kind enum of the schema (in place on the copy). */
function addFactKind(node) {
  if (Array.isArray(node)) {
    node.forEach(addFactKind);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const kind = node.properties && node.properties.kind;
  if (kind && Array.isArray(kind.enum) && !kind.enum.includes('fact')) kind.enum.push('fact');
  Object.values(node).forEach(addFactKind);
}

/** The system text and the schema for a statement that may have facts: a copy of the schema with 'fact' in kind. Inputs are not changed. */
function withFacts(system, schema) {
  const copy = JSON.parse(JSON.stringify(schema == null ? null : schema));
  addFactKind(copy);
  return { system: String(system == null ? '' : system) + FACT_SENTENCE, schema: copy };
}

// Words that say a sentence asks for something: EN with word bounds, RU without (\b does not work with Cyrillic).
const EN_REQUIRED = /\b(must|should|shall|needs?|needed|requires?|required|expects?|expected|fix|add|make|keep|implement|change|remove|rename|support|ensure|returns?|rejects?|refuses?|never|always|without|do not|don't|cannot|can't|may not|only)\b/i;
const RU_REQUIRED = /нужно|нужен|нужна|надо|должен|должна|должно|должны|исправ|добав|сделай|сделать|сохран|реализ|перепиш|убер|удали|переимен|нельзя|не меня|всегда|никогда|только|без/i;

/** True when the quote has a word of obligation or request (any case). */
function soundsRequired(quote) {
  const s = String(quote == null ? '' : quote);
  return EN_REQUIRED.test(s) || RU_REQUIRED.test(s);
}

/**
 * Splits the kept requirements: kind 'fact' without a request word goes to facts ({quote}); kind 'fact' with one becomes a
 * requirement of kind 'other' with no test (reason 'empty'); other items stay as they are, in order. Input is not changed.
 */
function splitFacts(kept) {
  const requirements = [];
  const facts = [];
  for (const item of Array.isArray(kept) ? kept : []) {
    if (item && item.kind === 'fact') {
      if (!soundsRequired(item.quote)) facts.push({ quote: item.quote });
      else requirements.push({ ...item, kind: 'other', test: '', limit: null, reason: 'empty' });
    } else {
      requirements.push(item);
    }
  }
  return { requirements, facts };
}

module.exports = {
  asksLikeNeighbors,
  refersToDocs,
  isDocPath,
  rulesContextInfo,
  withFacts,
  soundsRequired,
  splitFacts,
  RULES_SCHEMA,
  RULES_SYSTEM,
  pickRuleFiles,
  rulesContext,
  parseRules,
  verifyRules,
  ruleRequirement,
  RETRY_SCHEMA,
  RETRY_SYSTEM,
  needsTest,
  retryContext,
  mergeRetry,
  EVIDENCE_TOOL,
  createEvidence,
};
