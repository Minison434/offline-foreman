// The second review of the project agent: before the agent reports, an independent model reads the task statement and the files the agent
// changed and names the requirements that are certainly not met (each with an input and the result the statement demands).
// Prompts here only describe the job and the format: no refusal rules, no lectures.

const { statementOf } = require('./taskwords');
const { parseObject } = require('./jsonanswer');

const AGENT_REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    unmet: {
      type: 'array',
      items: {
        type: 'object',
        properties: { requirement: { type: 'string' }, counterexample: { type: 'string' } },
        required: ['requirement', 'counterexample'],
      },
    },
  },
  required: ['unmet'],
};

const AGENT_REVIEW_SYSTEM = `You are an independent reviewer of a software agent's work. You get the TASK STATEMENT and the files the agent changed.
Step 1: split the statement into separate requirements: every rule, limit, special case, error case, input type and output format it names.
Step 2: for each requirement decide from the code whether it is CERTAINLY not met (the code does something else, or the case is not handled at all).
Report only those. Do not report style, taste, missing extras the statement does not ask for, or doubts. If a requirement is met, or you are not sure, leave it out.
For every reported requirement give a counterexample: one concrete input and the result the statement demands, so that the agent can turn it into a test.
If every requirement is met, "unmet" is an empty list. Reply with JSON only.`;

/** Task statement plus the changed files, cut to [budget] characters in total so that a slow reviewer reads little. */
function agentReviewMessages({ task, files, report = '', budget = 7000, window }) {
  const texts = files.map((f) => String(f.text));
  const caps = fileShares(texts.map((t) => t.length), budget, 800);
  const parts = [
    ...(task.owner_words
      ? [`TASK STATEMENT:\n${statementOf(task, window)}`]
      : [`TASK STATEMENT:\n${String(task.goal).slice(0, 3000)}`, task.source ? `THE PERSON'S MESSAGE:\n${String(task.source).slice(0, 1500)}` : '']),
    ...files.map((f, i) => `FILE ${f.path}:\n${headOf(texts[i], caps[i])}`),
    report ? `THE AGENT'S REPORT:\n${String(report).slice(0, 800)}` : '',
  ].filter(Boolean);
  return [
    { role: 'system', content: AGENT_REVIEW_SYSTEM },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/** Splits [budget] between files of [sizes]: small files take what they need, the rest is shared by the larger ones; never under [floor]. */
function fileShares(sizes, budget, floor) {
  const caps = new Array(sizes.length);
  let left = budget;
  sizes.map((size, i) => i).sort((a, b) => sizes[a] - sizes[b]).forEach((i, done) => {
    caps[i] = Math.max(floor, Math.floor(left / (sizes.length - done)));
    left -= Math.min(sizes[i], caps[i]);
  });
  return caps;
}

/** The first [cap] characters of a file; a cut file says how much is missing, so that nothing is reported about it. */
function headOf(text, cap) {
  if (text.length <= cap) return text;
  const rest = text.slice(cap);
  return `${text.slice(0, cap)}\n... (${rest.split('\n').length} more lines, ${rest.length} characters of this file are not shown: report nothing about them)`;
}

/** Never throws; an answer that cannot be read means "nothing found" and never blocks the agent. */
function parseAgentReview(text) {
  try {
    const obj = parseObject(text);
    if (!obj || !Array.isArray(obj.unmet)) return [];
    return obj.unmet
      .filter((x) => x && typeof x.requirement === 'string' && x.requirement.trim())
      .map((x) => ({ requirement: x.requirement.trim().slice(0, 300), counterexample: String(x.counterexample || '').trim().slice(0, 300) }))
      .slice(0, 6);
  } catch {
    return [];
  }
}

/** True when the answer reads as an object with an unmet array (the second review). */
function agentReviewReadable(text) {
  const obj = parseObject(text);
  return Boolean(obj && Array.isArray(obj.unmet));
}

/** True when the answer reads as an object with an issues array or a boolean ok (the strict review). */
function strictReviewReadable(text) {
  const obj = parseObject(text);
  return Boolean(obj && (Array.isArray(obj.issues) || typeof obj.ok === 'boolean'));
}

/** The message that sends the findings back to the agent. */
function agentReviewPrompt(unmet) {
  const lines = unmet.map((u, i) => `${i + 1}. ${u.requirement}${u.counterexample ? ` (for example: ${u.counterexample})` : ''}`);
  return `An independent reviewer compared your work with the task statement and thinks these requirements are NOT met:\n${lines.join('\n')}\n\nCheck each one against your code. If it is really missing, fix the code and add a test for it. If the reviewer is wrong, leave the code as it is. Then run the tests and report.`;
}

// The strict review (setting agentStrictReview): a reviewer with a fresh context gets the task, the diff of the changes and the
// input/error matrix, and answers whether the work is complete. Its own schema and prompts; the second review above stays as it is.

const STRICT_REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'issues'],
};

const STRICT_REVIEW_SYSTEM = `You are an independent reviewer with fresh context. You get the TASK, the DIFF of the changes made by a software agent, and the INPUT/ERROR MATRIX of the task.
Step 1: check each row of the matrix against the diff: does the code do the expected behaviour for that input?
Step 2: check each requirement of the task against the diff the same way.
Report only CERTAIN defects. For each one give a concrete input and the result the task demands, in one short sentence. No style remarks, no taste, no doubts, no extras the task does not ask for.
Reply with JSON only: {"ok": boolean, "issues": [string]}. "ok" is true if and only if "issues" is empty.`;

const STRICT_TASK_MAX = 3000;
const DIFF_MIN = 6000;
const STRICT_SOURCE_MAX = 1500;
const STRICT_ISSUE_MAX = 300;
const STRICT_ISSUES_MAX = 6;

// Said only when something of the diff was left out: a request whose diff fits stays as it was.
const STRICT_REVIEW_CUT_NOTE = 'Parts of the DIFF marked "not shown" exist but were left out to save space. Report no defect about code that is not shown: do not call it missing or wrong.';

const STRICT_BUDGET_MIN = 9000;
const STRICT_BUDGET_MAX = 30000; // about 8-9 thousand tokens: a few seconds of prompt reading on the local model

/** Characters for one strict review by the reviewer's [window] in tokens: a quarter of the number, 9000..30000. A reviewer on the CPU reads slowly and keeps 9000 (llama: models ignore that setting). */
function strictReviewBudget(window, { cpu = false } = {}) {
  if (cpu || !Number.isFinite(window)) return STRICT_BUDGET_MIN;
  return Math.min(STRICT_BUDGET_MAX, Math.max(STRICT_BUDGET_MIN, Math.floor(window / 4)));
}

/** Task, input/error matrix and the diff, the diff cut to [budget] characters in total. Every file block keeps its header line. */
function strictReviewMessages({ task, diff = '', matrix = [], budget = STRICT_BUDGET_MIN, window }) {
  // the person's words go in whole (cut only by the window); the diff keeps at least DIFF_MIN characters
  const head = (task.owner_words
    ? [`TASK:\n${statementOf(task, window)}`]
    : [`TASK:\n${String(task.goal || '').slice(0, STRICT_TASK_MAX)}`, task.source ? `THE PERSON'S MESSAGE:\n${String(task.source).slice(0, STRICT_SOURCE_MAX)}` : '']).filter(Boolean);
  const rows = (Array.isArray(matrix) ? matrix : []).map((row, i) => `${i + 1}. ${String(row && row.text !== undefined ? row.text : row)}`);
  const matrixPart = `INPUT/ERROR MATRIX:\n${rows.length ? rows.join('\n') : '(none)'}`;
  const left = Math.max(task.owner_words ? DIFF_MIN : 0, budget - head.join('\n\n').length - matrixPart.length - 'DIFF:\n'.length);
  const full = String(diff || '(no diff)');
  const shown = cutDiff(full, left);
  const user = [...head, matrixPart, `DIFF:\n${shown}`].join('\n\n');
  return [
    { role: 'system', content: shown === full ? STRICT_REVIEW_SYSTEM : `${STRICT_REVIEW_SYSTEM}\n${STRICT_REVIEW_CUT_NOTE}` },
    { role: 'user', content: user },
  ];
}

/**
 * Makes a diff of several files fit [limit] characters. A diff that fits is returned as it is. Else the files that are small
 * stay whole, the others share what is left; inside a file the added lines go before the removed ones and what is left out is
 * counted. Header lines are always kept, so only a limit too small for them alone is exceeded.
 */
function cutDiff(diff, limit) {
  if (diff.length <= limit) return diff;
  const blocks = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ') || !blocks.length) blocks.push([line]);
    else blocks[blocks.length - 1].push(line);
  }
  const whole = blocks.map((block) => block.join('\n'));
  const out = [...whole];
  let left = limit + 1; // every block is counted with the line break after it
  whole.map((text, i) => i).sort((a, b) => whole[a].length - whole[b].length).forEach((i, done) => {
    const share = Math.floor(left / (blocks.length - done));
    if (whole[i].length + 1 > share) out[i] = cutBlock(blocks[i], share - 1);
    left -= out[i].length + 1;
  });
  return out.join('\n');
}

const CARRIED_RUN = 4; // this many added lines in a row that were also removed are old code carried over

/** The lines of one file block in the order they are worth showing: new code, then carried over code, then the rest, then removals. */
function lineOrder(body) {
  const removed = new Set(body.filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim()));
  const carried = body.map((l) => l.startsWith('+ ') && removed.has(l.slice(2).trim()));
  const tier = body.map((l) => (l.startsWith('+ ') ? 0 : l.startsWith('- ') ? 3 : 2));
  for (let i = 0; i < body.length; i += 1) {
    let end = i;
    while (carried[end]) end += 1;
    if (end - i >= CARRIED_RUN) tier.fill(1, i, end);
    if (end > i) i = end - 1;
  }
  return body.map((l, i) => i).filter((i) => !body[i].startsWith('@@ ')).sort((a, b) => tier[a] - tier[b] || a - b);
}

/** One file block cut to [room] characters: its header, the @@ lines, as many lines as fit, and a count of every gap. */
function cutBlock(block, room) {
  const [header, ...body] = block;
  const order = lineOrder(body);
  const longest = Math.max(160, Math.floor(room / 4));
  const clip = (l) => (l.length > longest ? `${l.slice(0, longest)}... (${l.length - longest} more characters of this line not shown)` : l);
  const render = (count, hunks = true) => {
    const chosen = new Set(order.slice(0, count));
    const out = [header];
    const gap = { added: 0, removed: 0, other: 0 };
    const flush = () => {
      if (gap.removed) out.push(`... (${gap.removed} removed lines not shown)`);
      if (gap.added) out.push(`... (${gap.added} added lines not shown)`);
      if (gap.other) out.push(`... (${gap.other} lines not shown)`);
      gap.added = 0; gap.removed = 0; gap.other = 0;
    };
    body.forEach((l, i) => {
      if (chosen.has(i) || (hunks && l.startsWith('@@ '))) {
        flush();
        out.push(clip(l));
      } else if (!l.startsWith('@@ ')) gap[l.startsWith('+ ') ? 'added' : l.startsWith('- ') ? 'removed' : 'other'] += 1;
    });
    flush();
    return out.join('\n');
  };
  let best = render(0);
  if (best.length > room) return render(0, false);
  let lo = 0;
  let hi = order.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const text = render(mid);
    if (text.length <= room) { lo = mid; best = text; } else hi = mid - 1;
  }
  return best;
}

/** Never throws. An answer that cannot be read, or an empty one, means "ok" with no issues. Ok and issues must agree. */
function parseStrictReview(text) {
  const fine = { ok: true, issues: [] };
  try {
    const obj = parseObject(text);
    if (!obj) return fine;
    const issues = (Array.isArray(obj.issues) ? obj.issues : [])
      .filter((x) => typeof x === 'string' && x.trim())
      .map((x) => x.trim().slice(0, STRICT_ISSUE_MAX))
      .slice(0, STRICT_ISSUES_MAX);
    if (!issues.length) return fine;
    return { ok: false, issues };
  } catch {
    return fine;
  }
}

/** The message that sends the strict review's issues back to the agent. */
function strictReviewPrompt(issues) {
  const lines = issues.map((x, i) => `${i + 1}. ${x}`);
  return `A reviewer with fresh context thinks these defects exist:\n${lines.join('\n')}\n\nCheck each one against the code. Fix the real ones and add a test for each. If the reviewer is wrong, leave the code as it is. Then run the tests and report.`;
}

module.exports = { AGENT_REVIEW_SCHEMA, AGENT_REVIEW_SYSTEM, agentReviewMessages, parseAgentReview, agentReviewReadable, agentReviewPrompt, STRICT_REVIEW_SCHEMA, STRICT_REVIEW_SYSTEM, strictReviewMessages, strictReviewBudget, parseStrictReview, strictReviewReadable, strictReviewPrompt };
