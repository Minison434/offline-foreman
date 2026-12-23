// The input/error matrix for coder tasks: the worker writes its matrix first, the reviewer checks the code against it,
// and the worker's own selftest block runs next to the manager's tests. Pure functions: no files, no network.

const EDGE_CHECKLIST = [
  'EDGE CHECKLIST (apply every item that fits the task):',
  '(a) Keys and names taken from the input, such as "toString", "constructor", "__proto__", "hasOwnProperty": look up own properties only (Object.hasOwn, a Map, or Object.create(null)), never a lookup through the prototype chain.',
  '(b) Boundaries: "up to and including" / "at most" means <=; "less than" / "strictly less" means <. Check the value exactly on the boundary, one below and one above.',
  '(c) Validation of options and arguments: wrong type, NaN, negative, zero, not an integer, empty, null, undefined. Throw the error the task names, of exactly that class (TypeError, RangeError, SyntaxError, ReferenceError), not another class.',
  '(d) Read operations (has, peek, size, get) have no side effects: they do not change the order, the recency or the statistics, unless the task asks for it. Replacing an existing key counts as an update (order, TTL).',
  '(e) Empty input, extra trailing input, an unclosed item, two operators in a row: a syntax error of the class the task names.',
  '(f) The error must be of the class the task names; its message text does not matter.',
  '(g) Paths: decide what is rejected (null or an error) and what is normalised. Decode percent-encoding once; reject a NUL byte, a backslash or a drive letter. Check with path.resolve and path.relative, rejecting \'..\', \'..\' + path.sep and absolute results, never a plain startsWith. The root itself and "/" come from the task text.',
  '(h) Equality and special values: name the equality the task needs (===, Object.is, SameValueZero). Check NaN, -0, 1 vs \'1\', duplicates, order, and any count or size limit the task names.',
  '(i) If the task changes existing code with the same behaviour, the old implementation is the oracle: compare with it on generated and edge inputs.',
].join('\n');

/** The worker's prompt that asks for the matrix (and, in JavaScript, a selftest block) before the code. */
function coderMatrixPrompt(language) {
  const head =
    'Before the code write a section that starts with the line `MATRIX:` and lists 8-16 rows `- input -> expected result or error class`, derived from the task text, covering every item of the checklist below that applies. Then give the module in the ONE code block as before.';
  const selftest =
    ' After it give a SECOND code block with the info string `selftest` (```javascript selftest) that requires \'./solution\' and checks every matrix row with node:assert (plain script, no node:test, process exits non-zero on failure).';
  const tail = ' Take expected values only from the task text, never from your code.';
  const body = language === 'javascript' ? head + selftest + tail : head + tail;
  return `${body}\n\n${EDGE_CHECKLIST}`;
}

const MATRIX_HEAD_RE = /^\s*[*#`]*\s*MATRIX:/;
const ROW_RE = /^\s*(?:[-*]|\d+[.)])\s+(.+?)\s*$/;

/** The matrix rows (text without the bullet, at most 200 characters, at most 20) that follow the `MATRIX:` line, or []. */
function extractMatrix(answer) {
  const lines = String(answer == null ? '' : answer).split('\n');
  const start = lines.findIndex((l) => MATRIX_HEAD_RE.test(l));
  if (start < 0) return [];
  const rows = [];
  let seenRow = false;
  for (let i = start + 1; i < lines.length && rows.length < 20; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line) || /^\s*#/.test(line)) break;
    if (!line.trim()) {
      if (seenRow) break;
      continue; // blank lines right after the heading are tolerated
    }
    const m = ROW_RE.exec(line);
    if (m) {
      seenRow = true;
      rows.push(m[1].slice(0, 200));
    }
  }
  return rows;
}

/** The code of the last ```javascript selftest block (info string contains "selftest", case-insensitive), or null. */
function extractSelfTests(answer) {
  const blocks = [...String(answer == null ? '' : answer).matchAll(/```([^\n]*)\n([\s\S]*?)```/g)];
  const found = blocks.filter((m) => {
    const words = m[1].trim().split(/\s+/);
    return /^(javascript|js)$/i.test(words[0] || '') && words.some((w) => /^selftest$/i.test(w));
  });
  return found.length ? found[found.length - 1][2] : null;
}

/** The reviewer's text: the rows the worker committed to, then the edge checklist. Without rows only the checklist. */
function reviewMatrixBlock(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return EDGE_CHECKLIST;
  return (
    `INPUT/ERROR MATRIX the worker committed to:\n- ${rows.join('\n- ')}\n\n` +
    'Go through the matrix row by row and through the edge checklist: for each row decide from the code whether it is handled. ' +
    'A row that the code CERTAINLY does not handle is a defect: give the input and the expected result.\n\n' +
    EDGE_CHECKLIST
  );
}

const CANDIDATE_TEMPERATURES = [0.5, 0.8, 1.0];

/**
 * The chat options of each best-of-N candidate: [0] is the plain request as before (no temperature),
 * the rest get a temperature in turn and their own seed. n < 1 or not a number gives one plain request.
 */
function candidateOptions(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 1) return [{}];
  const count = Math.floor(n);
  return Array.from({ length: count }, (_, i) => (i === 0 ? {} : { temperature: CANDIDATE_TEMPERATURES[(i - 1) % CANDIDATE_TEMPERATURES.length], seed: 1000 + i }));
}

/** The score of one candidate: -1 without code; 2 for green manager tests, 1 more for a green selftest. */
function scoreCandidate({ hasCode, testsOk, selfOk }) {
  if (!hasCode) return -1;
  return (testsOk ? 2 : 0) + (selfOk === true ? 1 : 0);
}

/**
 * true when candidate c beats b: the higher score, then the higher edgePassed (missing = 0), then the shorter code,
 * then the smaller index.
 */
function beats(c, b) {
  if (c.score !== b.score) return c.score > b.score;
  const ce = c.edgePassed || 0;
  const be = b.edgePassed || 0;
  if (ce !== be) return ce > be;
  if (c.length !== b.length) return c.length < b.length;
  return c.index < b.index;
}

/** The index of the winner: the highest score, then the higher edgePassed, then the shorter code, then the smaller index. -1 for an empty list. */
function pickCandidate(list) {
  if (!Array.isArray(list) || list.length === 0) return -1;
  let best = null;
  for (const c of list) {
    if (!best || beats(c, best)) best = c;
  }
  return best.index;
}

/**
 * true when the edge tests do not tell the candidates apart: edgeCount > 0, at least 2 candidates with code,
 * and every candidate with code passes all edgeCount edge tests. [scored] is the list the candidates loop builds.
 */
function edgeNonDiscriminating(scored, edgeCount) {
  if (!Array.isArray(scored) || !(edgeCount > 0)) return false;
  const withCode = scored.filter((x) => x && x.code);
  return withCode.length >= 2 && withCode.every((x) => x.edgePassed === edgeCount);
}

module.exports = { EDGE_CHECKLIST, coderMatrixPrompt, extractMatrix, extractSelfTests, reviewMatrixBlock, candidateOptions, scoreCandidate, pickCandidate, edgeNonDiscriminating };
