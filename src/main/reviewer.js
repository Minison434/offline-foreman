// The reviewer checks a worker's answer against the task; the fix prompt sends the problems back to the worker.
// Prompts here only describe the job and the format: no refusal rules, no lectures.

const { parseObject } = require('./jsonanswer');

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['ok', 'problem'] },
    issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'issues'],
};

const REVIEWER_SYSTEM = `You check a worker's answer against the task it was given.
Report only real defects: a wrong result, a crash, a requirement from the task that is missing or broken, a security hole in code.
Style and taste are not defects. "This might fail", a doubt about a library version, or a missing extra the task did not ask for are not defects either: name only what is certainly wrong. If the answer does what the task asks, the verdict is "ok" and issues is empty.
If it does not, the verdict is "problem" and every issue is one short, concrete sentence that says what is wrong and where.
Reply with JSON only.`;

/** opts.matrixRows (even empty) with opts.matrix === true: the reviewer also checks the worker's input/error matrix. */
function reviewMessages(task, answer, opts = {}) {
  const matrix = opts.matrix === true && Array.isArray(opts.matrixRows) ? reviewMatrixBlock(opts.matrixRows) : '';
  const lines = [
    `TASK: ${task.title}`,
    `GOAL: ${task.goal}`,
    task.constraints.length ? `CONSTRAINTS:\n${task.constraints.map((x) => `- ${x}`).join('\n')}` : '',
    task.reply_language ? `Write the issues in ${task.reply_language}.` : '',
    task.acceptance.length ? `ACCEPTANCE CRITERIA:\n${task.acceptance.map((x) => `- ${x}`).join('\n')}` : '',
    matrix,
    `WORKER ANSWER:\n${String(answer).slice(0, 24000)}`,
  ].filter(Boolean);
  return [
    { role: 'system', content: REVIEWER_SYSTEM },
    { role: 'user', content: lines.join('\n\n') },
  ];
}

/** Never throws. An answer that cannot be read counts as "unclear" and does not block the result. */
function parseReview(text) {
  try {
    const obj = parseObject(text);
    if (!obj) return { verdict: 'unclear', issues: [] };
    const issues = Array.isArray(obj.issues) ? obj.issues.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 400)).slice(0, 8) : [];
    if (obj.verdict === 'ok') return { verdict: 'ok', issues: [] };
    if (obj.verdict === 'problem') return { verdict: 'problem', issues: issues.length ? issues : ['the reviewer found a problem but did not say which'] };
  } catch {
    /* fall through */
  }
  return { verdict: 'unclear', issues: [] };
}

/** The follow-up message that asks the worker to repair its answer. */
function fixPrompt(problems) {
  return (
    `Your answer has these problems:\n${problems.map((p) => `- ${p}`).join('\n')}\n\n` +
    'Fix them. Give the complete corrected answer in the same format as before, not only the changed parts.'
  );
}

const { reviewMatrixBlock } = require('./codermatrix');

// ---- test arbiter: is a failing assertion itself right? ----
const ARBITER_SCHEMA = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    correct_value: { type: 'string' },
    expected_is_correct: { type: 'boolean' },
    comparison_is_valid: { type: 'boolean' },
    fixed_line: { type: 'string' },
  },
  required: ['reason', 'correct_value', 'expected_is_correct', 'comparison_is_valid', 'fixed_line'],
};

const ARBITER_SYSTEM = `You check one failing test assertion against the specification of a task.
A test written by someone else may contain a wrong expected value. Work out by hand, step by step, what the specification requires for this exact input, and write that work in "reason".
Then give the value the specification requires in "correct_value", and set "expected_is_correct" to true only when the expected value in the assertion equals it.
Also check that the comparison itself can ever succeed for a correct solution. In Dart, == and != on lists and maps compare identity, not content, so such a test always fails (compare toString() or element by element instead). In JavaScript, assert.strictEqual on arrays or objects compares identity (use assert.deepStrictEqual). Set "comparison_is_valid" to false when the comparison is broken like this, and then write the corrected statement as one line in "fixed_line" (same expected value, same variables); otherwise leave "fixed_line" empty.
Reply with JSON only.`;

function arbiterMessages(task, assertionLine, output) {
  const parts = [
    `TASK: ${task.title}`,
    `GOAL: ${task.goal}`,
    task.constraints.length ? `CONSTRAINTS:\n${task.constraints.map((x) => `- ${x}`).join('\n')}` : '',
    task.acceptance.length ? `ACCEPTANCE CRITERIA:\n${task.acceptance.map((x) => `- ${x}`).join('\n')}` : '',
    task.source ? `SPECIFICATION TEXT:\n${String(task.source).slice(0, 12000)}` : '',
    `FAILING ASSERTION:\n${assertionLine.trim()}`,
    `ERROR OUTPUT (first lines):\n${String(output).split('\n').slice(0, 6).join('\n')}`,
  ].filter(Boolean);
  return [
    { role: 'system', content: ARBITER_SYSTEM },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/** {correct: true | false | null (unreadable), reason, value}. Never throws. */
function parseArbiter(text) {
  try {
    const o = parseObject(text);
    if (!o || typeof o.expected_is_correct !== 'boolean') return { correct: null, reason: '', value: '' };
    const fixed = typeof o.fixed_line === 'string' && !o.fixed_line.includes('\n') ? o.fixed_line.trim().slice(0, 300) : '';
    return {
      correct: o.expected_is_correct,
      reason: String(o.reason || '').slice(0, 500),
      value: String(o.correct_value || '').slice(0, 100),
      comparisonValid: o.comparison_is_valid !== false,
      fixedLine: fixed,
    };
  } catch {
    return { correct: null, reason: '', value: '' };
  }
}

/** The line number in tests.js where a test run failed, from the stack in [output], or null. */
function failLocation(output) {
  const m = /tests\.(?:js|dart):(\d+)/.exec(String(output)) || /tests\.py",? line (\d+)/.exec(String(output));
  return m ? Number(m[1]) : null;
}

/** [tests] with line [lineNo] replaced by [newLine] (same indentation), or null when the line does not exist or the new one is empty. */
function replaceLine(tests, lineNo, newLine) {
  const lines = String(tests).split('\n');
  if (lines[lineNo - 1] === undefined || !String(newLine).trim()) return null;
  const indent = /^\s*/.exec(lines[lineNo - 1])[0];
  lines[lineNo - 1] = indent + String(newLine).trim();
  return lines.join('\n');
}

/** [tests] without the single assertion on [lineNo] (replaced by a comment), or null when that line is not one assertion statement. */
function dropLine(tests, lineNo, language = 'javascript') {
  const lines = String(tests).split('\n');
  const line = lines[lineNo - 1];
  const python = language === 'python';
  const oneStatement = python ? true : /;\s*(\/\/.*)?$/.test(String(line).trim());
  if (line === undefined || !/\bassert|expect/i.test(line) || !oneStatement) return null;
  lines[lineNo - 1] = `  ${python ? '#' : '//'} dropped: the expected value here was wrong (${line.trim().slice(0, 60)})`;
  return lines.join('\n');
}

module.exports = { ARBITER_SCHEMA, arbiterMessages, parseArbiter, failLocation, dropLine, replaceLine, REVIEW_SCHEMA, REVIEWER_SYSTEM, reviewMessages, parseReview, fixPrompt };
