// The plan of a project agent: 3 to 8 short items, one of them in progress at a time, and an input/error matrix.
// The agent writes the plan with the ws_plan tool at the start and moves the items on as it works.
// The matrix lists every input and edge case with the expected behaviour; the agent marks each one with how it was checked.
const STATUSES = ['pending', 'in_progress', 'done'];
const MIN_ITEMS = 3;
const MAX_ITEMS = 8;
const TEXT_MAX = 160; // characters of one item
const MATRIX_TEXT_MAX = 200; // characters of one matrix row and of one "how"
const MATRIX_MIN = 1;
const MATRIX_MAX = 12;
const BAD_COUNT = `a plan needs ${MIN_ITEMS} to ${MAX_ITEMS} items`;
const BAD_MATRIX = `a matrix needs ${MATRIX_MIN} to ${MATRIX_MAX} rows`;
const NO_MATRIX = 'there is no input/error matrix yet: give "matrix" first';
const MATRIX_NEEDED = 'The plan needs the input/error matrix: add "matrix": a list of inputs and edge cases with the expected behaviour for each (e.g. "null -> returns null")';

/** A new, empty plan. Methods: set, update, items, has, block, allDone, setMatrix, hasMatrix, matrix, check, unchecked, pin, marks, toJSON. */
function createPlan() {
  let list = [];
  let rows = []; // the input/error matrix: {text, checked, how}
  let pinned = []; // audit points (lines): kept across set() calls from the model
  // progress: the first successful check of a matrix row and the first done of a plan item count once each.
  // A number or a text (trim, lowercase, spaces collapsed) that has counted once does not count again.
  let marks = 0;
  const seen = { matrix: { nums: new Set(), texts: new Set() }, items: { nums: new Set(), texts: new Set() } };
  const norm = (t) => String(t ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  /** Records a mark of [kind] (matrix or items) on number [i] with [text]: counts only if neither was seen before. */
  function note(kind, i, text) {
    const s = seen[kind];
    const key = norm(text);
    if (!s.nums.has(i) && !s.texts.has(key)) marks += 1;
    s.nums.add(i);
    s.texts.add(key);
  }

  /** Replaces the plan. [items] are strings or {text, status}; the plan needs 3 to 8 items. */
  function set(items) {
    if (!Array.isArray(items)) return { ok: false, result: BAD_COUNT };
    const next = [];
    for (const item of items) {
      const raw = typeof item === 'string' ? { text: item } : (item || {});
      // a live run named the field "item" and was refused three times
      const text = String(raw.text ?? raw.item ?? raw.title ?? '').trim().slice(0, TEXT_MAX);
      if (!text) continue;
      next.push({ text, status: STATUSES.includes(raw.status) ? raw.status : 'pending' });
    }
    if (next.length < MIN_ITEMS || next.length > MAX_ITEMS) return { ok: false, result: BAD_COUNT };
    let working = false;
    for (const item of next) {
      if (item.status !== 'in_progress') continue;
      if (working) item.status = 'pending';
      working = true;
    }
    list = next;
    list.forEach((item, k) => { if (item.status === 'done') { seen.items.nums.add(k + 1); seen.items.texts.add(norm(item.text)); } });
    return { ok: true, result: `plan saved (${list.length} items)` };
  }

  /** Sets the status of item [index] (from 1). Only one item is in progress: the other one goes back to pending. */
  function update(index, status) {
    const i = Number(index);
    if (!list.length) return { ok: false, result: 'there is no plan yet: give the items first' };
    if (!Number.isInteger(i) || i < 1 || i > list.length) return { ok: false, result: `no plan item ${index} (the plan has ${list.length} items)` };
    if (!STATUSES.includes(status)) return { ok: false, result: 'status must be pending, in_progress or done' };
    if (status === 'in_progress') {
      for (const item of list) if (item.status === 'in_progress') item.status = 'pending';
    }
    list[i - 1].status = status;
    if (status === 'done') note('items', i, list[i - 1].text);
    return { ok: true, result: `item ${i} is ${status}` };
  }

  /** Replaces the matrix. [arr] are strings or {text}; 1 to 12 rows, each cut to 200 characters. */
  function setMatrix(arr) {
    if (!Array.isArray(arr)) return { ok: false, result: BAD_MATRIX };
    const next = [];
    for (const item of arr) {
      const raw = typeof item === 'string' ? { text: item } : (item || {});
      const text = String(raw.text ?? '').trim().slice(0, MATRIX_TEXT_MAX);
      if (text) next.push({ text, checked: false, how: '' });
    }
    if (next.length < MATRIX_MIN || next.length > MATRIX_MAX) return { ok: false, result: BAD_MATRIX };
    rows = next;
    return { ok: true, result: `matrix saved (${rows.length} rows)` };
  }

  /** Marks row [index] (from 1) as checked, with [how] it was checked. */
  function check(index, how) {
    const i = Number(index);
    if (!rows.length) return { ok: false, result: NO_MATRIX };
    if (!Number.isInteger(i) || i < 1 || i > rows.length) return { ok: false, result: `no matrix row ${index} (the matrix has ${rows.length} rows)` };
    const text = String(how ?? '').trim().slice(0, MATRIX_TEXT_MAX);
    if (!text) return { ok: false, result: 'how is required: the test or the evidence for this row' };
    rows[i - 1].checked = true;
    rows[i - 1].how = text;
    note('matrix', i, rows[i - 1].text);
    return { ok: true, result: `matrix row ${i} checked` };
  }

  /** Audit points: lines the agent must fix or show as holding. They stay even when the model replaces the plan. */
  function pin(lines) {
    pinned = (Array.isArray(lines) ? lines : []).map((l) => String(l == null ? '' : l).trim()).filter(Boolean);
  }

  const items = () => list.map((item) => ({ ...item }));
  const marksCount = () => marks;
  const has = () => list.length > 0 || pinned.length > 0;
  const allDone = () => list.length > 0 && list.every((item) => item.status === 'done');
  const hasMatrix = () => rows.length > 0;
  const matrix = () => rows.map((row) => ({ ...row }));
  const unchecked = () => rows.flatMap((row, i) => (row.checked ? [] : [{ i: i + 1, text: row.text }]));

  /** Short text of the plan and the matrix for the agent's prompt, or '' when there is neither. */
  function block() {
    const parts = [];
    if (pinned.length) parts.push(`Audit points (fix each or show that it holds):\n${pinned.map((l) => `- ${l}`).join('\n')}`);
    if (list.length) parts.push(`Plan:\n${list.map((item, i) => `${i + 1}. [${item.status}] ${item.text}`).join('\n')}`);
    if (rows.length) parts.push(`Input/error matrix:\n${rows.map((row, i) => (row.checked ? `${i + 1}. [x] ${row.text} — ${row.how}` : `${i + 1}. [ ] ${row.text}`)).join('\n')}`);
    return parts.join('\n\n');
  }

  return { set, update, items, has, block, allDone, setMatrix, hasMatrix, matrix, check, unchecked, pin, marks: marksCount, toJSON: items };
}

/** The ws_plan tool for the agent: items and matrix to create the plan, update + status to move one item, check + how to mark a matrix row. */
const PLAN_TOOL = {
  type: 'function',
  function: {
    name: 'ws_plan',
    description: 'Keep a short plan for the task: at the start give 3 to 8 items AND a matrix of inputs and edge cases (input -> expected behaviour), then mark each item with its status (pending, in_progress, done) as you go, and mark each matrix row with check and how (the test or evidence) before you report.',
    parameters: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'string' }, description: 'the plan items (3 to 8), to create the plan' },
        matrix: { type: 'array', items: { type: 'string' }, description: 'the input/error matrix, one row per input or edge case as "input -> expected behaviour" (1 to 12 rows): null, undefined, wrong type, empty, boundaries, error cases, taken from the task text' },
        update: { type: 'array', items: { type: 'integer' }, description: 'numbers of the plan items to change (from 1); several at once in one call' },
        status: { type: 'string', enum: STATUSES, description: 'the new status of that item' },
        check: { type: 'array', items: { type: 'integer' }, description: 'numbers of the matrix rows that are now covered (from 1): mark all of them in one call, not one call per row' },
        how: { type: 'string', description: 'the test or the evidence that covers these matrix rows' },
      },
    },
  },
};

/** One mark or several in one call ([1, 2, 3]): every number is applied, the failed ones are named. */
function each(value, apply) {
  const list = Array.isArray(value) ? value : /^\s*\[?\s*\d+(\s*,\s*\d+)+\s*\]?\s*$/.test(String(value)) ? String(value).match(/\d+/g) : [value];
  const done = list.map(apply);
  if (done.length === 1) return done[0];
  return { ok: done.some((r) => r.ok), result: done.map((r) => r.result).join('; ') || 'no numbers given' };
}

/**
 * Runs one ws_plan call on [plan]: {ok, result}.
 * opts.requireMatrix: items without a matrix (in this call or before) are refused with a hint.
 */
function applyPlanCall(plan, args = {}, opts = {}) {
  const a = args || {};
  if (a.items) {
    if (opts.requireMatrix && !a.matrix && !plan.hasMatrix()) return { ok: false, result: MATRIX_NEEDED };
    const r = plan.set(a.items);
    if (!r.ok) return r;
    if (a.matrix) {
      const m = plan.setMatrix(a.matrix);
      if (!m.ok) return m;
    }
    return r;
  }
  if (a.matrix) {
    const m = plan.setMatrix(a.matrix);
    if (!m.ok) return m;
    if (a.check == null && a.update == null) return m;
  }
  if (a.check != null) return each(a.check, (n, i) => plan.check(n, Array.isArray(a.how) ? a.how[i] ?? a.how[0] : a.how));
  if (a.update != null) return each(a.update, (n, i) => plan.update(n, Array.isArray(a.status) ? a.status[i] ?? a.status[0] : a.status));
  return { ok: false, result: 'give items and matrix to create the plan, update and status to change an item, or check and how to mark a matrix row' };
}

/**
 * True when this ws_plan call must be refused: it creates or changes plan items (no check field) and the agent has
 * already made [limit] ws_plan calls in a row (streak). Marking a matrix row (check) is never refused.
 */
function planCallBlocked(args, streak, limit) {
  const a = args || {};
  if (a.check != null) return false;
  return streak >= limit;
}

module.exports = { createPlan, PLAN_TOOL, applyPlanCall, planCallBlocked, STATUSES };
