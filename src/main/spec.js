// Spec checks: the schema, the prompt, the context and the parser for the model's list of requirements,
// and the filter that keeps only the requirements that really come from the task text.
// Pure functions: no files, no network.

const { stripWrapper, scanJsonText, tryJson } = require('./edgetests');

const KINDS = ['behaviour', 'preserve', 'limit', 'other'];
const TESTABLE = ['behaviour', 'preserve', 'limit'];
const METRICS = ['codeLines', 'lines', 'bytes'];

const SPEC_SCHEMA = {
  type: 'object',
  properties: {
    requirements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          quote: { type: 'string' },
          kind: { type: 'string', enum: KINDS },
          test: { type: 'string' },
          limit: {
            anyOf: [
              { type: 'null' },
              {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  metric: { type: 'string', enum: METRICS },
                  max: { type: 'number' },
                },
                required: ['path', 'metric', 'max'],
              },
            ],
          },
        },
        required: ['quote', 'kind'],
      },
    },
  },
  required: ['requirements'],
};

const SPEC_SYSTEM = `You turn a task statement into checks. Go through the statement and list every separate requirement: each rule, special case, error case, output format, numeric limit, and each thing that must stay as it is. For each one copy the words of the statement exactly into "quote". For a requirement about behaviour write "test": one self-contained CommonJS script that runs as if it were a file in the project folder (require('./src/file.js')), uses node:assert, checks this one requirement, and exits with an error when it is not met. Take inputs and expected values only from the statement; if the statement does not give the expected value, leave "test" empty. For a numeric limit on a file (lines of code, size) fill "limit" instead of a test. kind: "preserve" when the statement says existing behaviour must stay, "limit" for a numeric limit, "behaviour" for new or fixed behaviour, "other" when it cannot be checked by running code. Do not invent requirements. Reply with JSON only.`;

const FILES_MAX_EACH = 6000;
const FILES_MAX_TOTAL = 12000;
const EXAMPLE_LINES = 40;

/** The user message for the spec model: task, project tree, files named in the task, an example of how the tests load modules. */
function specContext({ taskText, tree, files, testExample } = {}) {
  const parts = [];
  parts.push(`TASK:\n${taskText == null ? '' : taskText}`);
  parts.push(`PROJECT FILES:\n${tree == null ? '' : tree}`);

  const blocks = [];
  let budget = FILES_MAX_TOTAL;
  for (const f of (Array.isArray(files) ? files : []).slice(0, 3)) {
    if (budget <= 0) break;
    const text = String(f && f.text != null ? f.text : '').slice(0, Math.min(FILES_MAX_EACH, budget));
    budget -= text.length;
    blocks.push(`--- ${f && f.path != null ? f.path : ''}\n${text}`);
  }
  parts.push(`FILES NAMED IN THE TASK:\n${blocks.join('\n')}`);

  const example = testExample == null ? '' : String(testExample);
  if (example.trim()) {
    parts.push(`HOW THE PROJECT'S TESTS LOAD MODULES (example):\n${example.split('\n').slice(0, EXAMPLE_LINES).join('\n')}`);
  }
  return parts.join('\n\n');
}

function normPath(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** The paths from [allPaths] that the task text names (by a .js, .cjs, .mjs or .json name), unique, in order of the text. */
function namedFiles(taskText, allPaths) {
  const known = new Map();
  for (const p of Array.isArray(allPaths) ? allPaths : []) {
    const key = normPath(p);
    if (!known.has(key)) known.set(key, p);
  }
  const out = [];
  const seen = new Set();
  const re = /[\w./-]+\.json|[\w./-]+\.(?:c|m)?js/g;
  for (const m of String(taskText == null ? '' : taskText).matchAll(re)) {
    const key = normPath(m[0]);
    if (!known.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(known.get(key));
  }
  return out;
}

/** The requirements of a model answer, with a repair log. Never throws. {requirements, error, repaired}. */
function parseSpec(text, opts) {
  const kinds = KINDS.concat(opts && Array.isArray(opts.extraKinds) ? opts.extraKinds : []);
  try {
    return parseSpecUnsafe(text, kinds);
  } catch (e) {
    return { requirements: [], error: `parse failed: ${String(e && e.message || e)}`, repaired: false };
  }
}

function parseSpecUnsafe(text, kinds = KINDS) {
  const raw = text == null ? '' : String(text);
  let value = null;
  let repaired = false;
  let error = null;
  const first = tryJson(raw);
  if (first.ok) {
    value = first.value;
  } else {
    error = first.error;
    const base = stripWrapper(raw);
    const scanned = scanJsonText(base);
    const attempts = [base, scanned.out];
    for (const end of completeItemEnds(scanned.out).reverse()) {
      attempts.push(scanned.out.slice(0, end.end) + end.closers);
    }
    for (const cand of attempts) {
      const r = tryJson(cand);
      if (!r.ok) continue;
      if (r.value && typeof r.value === 'object' && Array.isArray(r.value.requirements)) {
        value = r.value;
        repaired = true;
        error = null;
        break;
      }
    }
  }
  if (!value || typeof value !== 'object' || !Array.isArray(value.requirements)) {
    return { requirements: [], error: error || 'no requirements array', repaired };
  }
  const requirements = [];
  for (const item of value.requirements) {
    const r = normalizeRequirement(item, kinds);
    if (r) requirements.push(r);
  }
  return { requirements, error: null, repaired };
}

/**
 * Positions right after each complete object that sits directly in an array (a requirement), with the closers
 * needed to finish the text right there. Works on the text already repaired by scanJsonText.
 */
function completeItemEnds(src) {
  const ends = [];
  const stack = [];
  let inStr = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (inStr) {
      if (c === '\\') i += 1;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') stack.push(c);
    else if (c === '}' || c === ']') {
      const opened = stack.pop();
      if (c === '}' && opened === '{' && stack[stack.length - 1] === '[') {
        ends.push({ end: i + 1, closers: stack.map((x) => (x === '{' ? '}' : ']')).reverse().join('') });
      }
    }
  }
  return ends;
}

function normalizeRequirement(item, kinds = KINDS) {
  if (!item || typeof item !== 'object') return null;
  // One line, at most 300 characters: a long or multi-line quote must not break the test header later.
  const quote = typeof item.quote === 'string' ? item.quote.replace(/\s+/g, ' ').trim().slice(0, 300).trim() : '';
  if (!quote) return null;
  if (typeof item.kind !== 'string' || !kinds.includes(item.kind)) return null;
  const test = typeof item.test === 'string' ? item.test : '';
  let limit = null;
  const l = item.limit;
  if (l && typeof l === 'object' && typeof l.path === 'string' && METRICS.includes(l.metric) && typeof l.max === 'number') {
    limit = { path: l.path, metric: l.metric, max: l.max };
  }
  return { quote, kind: item.kind, test, limit };
}

const DQUOTE_RE = /[“”„‟«»‹›″‶＂]/g;
const SQUOTE_RE = /[‘’ʼ`´]/g;

function normText(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(DQUOTE_RE, '"')
    .replace(SQUOTE_RE, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the quote (normalized: case, spaces, quote marks) is at least 8 characters and is a substring of the task text. */
function quoteInText(quote, taskText) {
  const q = normText(quote);
  if (q.length < 8) return false;
  return normText(taskText).includes(q);
}

function validLimit(l) {
  return !!l && typeof l === 'object' && typeof l.path === 'string' && l.path.trim().length > 0
    && METRICS.includes(l.metric) && typeof l.max === 'number' && Number.isFinite(l.max) && l.max > 0;
}

/** Every number written in the text: digit groups with thousands separators (',' or '_') and decimals, as Numbers. */
function numbersIn(text) {
  const out = new Set();
  for (const m of String(text == null ? '' : text).matchAll(/\d[\d,_]*(?:\.\d+)?/g)) {
    const n = Number(m[0].replace(/[,_]/g, ''));
    if (Number.isFinite(n)) out.add(n);
  }
  return out;
}

/**
 * Keeps the requirements that really come from the task text.
 * (a) drops those whose quote is not in the source (source, when it is not blank, else the task text);
 * (b) behaviour/preserve without a test and limit without a valid limit become kind 'other' (kept, not dropped), reason 'empty';
 * (c) a limit whose path is not among [paths] (when paths is given) or whose max number is not in the text
 *     becomes kind 'other', reason 'limit-path' / 'limit-number';
 * (d) drops duplicates by normalized quote (the first stays);
 * (e) keeps at most [max] testable items (behaviour, preserve, limit); 'other' is not limited. An item over the cap
 *     is not lost: it stays in kept as kind 'other' with reason 'over' (test and limit cleared), and is listed in droppedItems.
 * {kept, dropped: {quote, empty, dup, over, limit}, droppedItems: [{quote, kind, why, code, origNote}]} (why: quote|dup|over).
 */
function filterSpec({ requirements, taskText, max, source, paths } = {}) {
  const dropped = { quote: 0, empty: 0, dup: 0, over: 0, limit: 0 };
  const droppedItems = [];
  const list = Array.isArray(requirements) ? requirements : [];
  const hasSource = typeof source === 'string' && source.trim() !== '';
  const quoteSource = hasSource ? source : taskText;
  const numSource = `${source == null ? '' : source}\n${taskText == null ? '' : taskText}`;
  const numbers = numbersIn(numSource);
  const pathSet = Array.isArray(paths) ? new Set(paths.map(normPath)) : null;

  const step1 = [];
  for (const r of list) {
    const rr = r || {};
    const quote = typeof rr.quote === 'string' ? rr.quote : '';
    const test = typeof rr.test === 'string' ? rr.test : '';
    if (!quoteInText(quote, quoteSource)) {
      dropped.quote += 1;
      droppedItems.push({ quote, kind: rr.kind, why: 'quote', code: test, origNote: '' });
      continue;
    }
    const limit = rr.limit == null ? null : rr.limit;
    const emptyTest = (rr.kind === 'behaviour' || rr.kind === 'preserve') && test.trim() === '';
    const badLimit = rr.kind === 'limit' && !validLimit(limit);
    if (emptyTest || badLimit) {
      dropped.empty += 1;
      step1.push({ item: { ...rr, quote, kind: 'other', test: '', limit: null, reason: 'empty' }, kind0: rr.kind, code0: test });
      continue;
    }
    if (rr.kind === 'limit' && pathSet && !pathSet.has(normPath(limit.path))) {
      dropped.limit += 1;
      step1.push({ item: { ...rr, quote, kind: 'other', test: '', limit: null, reason: 'limit-path' }, kind0: rr.kind, code0: test });
      continue;
    }
    if (rr.kind === 'limit' && !numbers.has(limit.max)) {
      dropped.limit += 1;
      step1.push({ item: { ...rr, quote, kind: 'other', test: '', limit: null, reason: 'limit-number' }, kind0: rr.kind, code0: test });
      continue;
    }
    step1.push({ item: { ...rr, quote, test, limit }, kind0: rr.kind, code0: test });
  }

  const seen = new Set();
  const step2 = [];
  for (const s of step1) {
    const key = normText(s.item.quote);
    if (seen.has(key)) {
      dropped.dup += 1;
      droppedItems.push({ quote: s.item.quote, kind: s.kind0, why: 'dup', code: s.code0, origNote: '' });
      continue;
    }
    seen.add(key);
    step2.push(s);
  }

  const cap = typeof max === 'number' && !Number.isNaN(max) ? Math.max(0, Math.floor(max)) : Infinity;
  const kept = [];
  let testable = 0;
  for (const s of step2) {
    const r = s.item;
    if (TESTABLE.includes(r.kind)) {
      if (testable >= cap) {
        dropped.over += 1;
        droppedItems.push({ quote: r.quote, kind: s.kind0, why: 'over', code: s.code0, origNote: '' });
        kept.push({ ...r, kind: 'other', test: '', limit: null, reason: 'over' });
        continue;
      }
      testable += 1;
    }
    kept.push(r);
  }
  return { kept, dropped, droppedItems };
}

module.exports = { SPEC_SCHEMA, SPEC_SYSTEM, specContext, namedFiles, parseSpec, quoteInText, filterSpec };
