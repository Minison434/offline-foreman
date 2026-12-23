// Quality gate of a run: checks the project tests, the requirement tests, the limits and (for a refactor task)
// the behaviour against the original code. Returns the text for the model when the work is not accepted yet.
// Pure module: every dependency comes in as a function (no fs, no engine). Only preservesBehaviour is imported.
const { preservesBehaviour } = require('./edgetests');

const TAIL_KEEP = 600; // characters of the project test output kept in the text for the model
const ACCEPT_TEXT_KEEP = 300; // characters of a failed requirement test output in the text
const BEHAVIOUR_TEXT_KEEP = 150; // characters of a value in a behaviour line
const BEHAVIOUR_KEEP = 5; // behaviour diffs kept in the evaluation
const BEHAVIOUR_SHOWN = 3; // behaviour diffs shown in the text
const ACCEPT_SHOWN = 3; // failed requirement tests shown in one round
const GATE_OUTPUT_KEEP = 400; // characters of a failed requirement test output in the gate event (traceTurns only)
const UNITS = { codeLines: 'code lines', lines: 'lines', bytes: 'bytes' };
const RETURN_FOOTER =
  'Fix the code with small edits, then call ws_check. Do not edit .hub-accept or .hub-orig. ' +
  'If a requirement test contradicts the task statement, call ws_dispute with its id and the reason.';

/** Collapses whitespace and cuts the text to `keep` characters. */
function clean(value, keep) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').slice(0, keep);
}

/**
 * Compares two scores element by element.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number} > 0 when a is better, < 0 when b is better, 0 when equal.
 */
function compareScore(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/** True when the evaluation has no problems at all. */
function computeOk(ev) {
  return (
    ev.visible.ok &&
    ev.accept.failed.length === 0 &&
    ev.limits.every((l) => l.ok) &&
    ev.behaviour.count === 0 &&
    ev.visible.ownBlamed.length === 0 &&
    !(ev.evidence && ev.evidence.missing.length > 0)
  );
}

/**
 * Short lines of every failed check (used when the gate gives up and lets the report through).
 * @param {object} ev Evaluation
 * @returns {string[]}
 */
function problemsOf(ev) {
  const problems = [];
  if (!ev.visible.ok) problems.push('the project tests fail');
  for (const p of ev.visible.ownBlamed) problems.push(`own test file fails: ${p}`);
  for (const f of ev.accept.failed) problems.push(`requirement ${f.id} test fails: "${f.quote}"`);
  if (ev.evidence) for (const m of ev.evidence.missing) problems.push(`requirement ${m.id} not proven: "${m.quote}"`);
  for (const l of ev.limits) if (!l.ok) problems.push(`limit ${l.id} not met: ${l.path}`);
  if (ev.behaviour.count > 0) problems.push('behaviour differs from the original code');
  return problems;
}

/**
 * createGate({ s, task, accept, limitsOf, metricsOf, runVisible, ownTests, hideFiles, behaviourDiffs, arbiter, emit }).
 * onEvaluate(ev): optional hook, called after each evaluation (errors are ignored).
 * accept: createAcceptance(...) result or null. runVisible() -> {ran, ok, tail}. ownTests() -> [paths].
 * hideFiles(paths) -> async restore(). behaviourDiffs() -> [{file, fn, kind, args, old, now}]. arbiter({id, quote, code, output, reason}) -> {verdict, reason}.
 * @returns {{evaluate, beforeReport, dispute, rounds, evaluationText, lastEvaluation}}
 */
function createGate({ s, task, accept, limitsOf, metricsOf, runVisible, ownTests, hideFiles, behaviourDiffs, arbiter, emit, onEvaluate, editsCount, unproven, checksMissing }) {
  const settings = s || {};
  const maxRounds = settings.agentGateRounds ?? 4;
  const maxDisputes = settings.agentDisputeMax ?? 3;
  let roundCount = 0;
  let disputeCount = 0;
  let lastEv = null;
  let evalCount = 0; // evaluations so far
  let editsAtPrevEval = 0; // editsCount() at the end of the previous evaluation
  let freshEval = false; // the last evaluation came after a change (or was the first one): strikes on check count
  let redSig = ''; // signature of the last red evaluation ('' when it passed)
  let redCount = 0; // evaluations in a row with the same red signature
  const NO_CHECKS_DEFAULT = 'no executable check of any requirement';
  // checksMissing() -> reason string or null: with the option, noChecks marks an evaluation with no requirement check at all
  const noChecksOf = (ev) => {
    if (typeof checksMissing !== 'function') return;
    const r = checksMissing();
    if (typeof r === 'string' || (ev.accept.total === 0 && ev.limits.length === 0)) {
      ev.noChecks = true;
      ev.noChecksReason = (typeof r === 'string' && r) || NO_CHECKS_DEFAULT;
    }
  };
  // a copy of an evaluation after removedCount requirement tests were withdrawn by the arbiter
  const afterRemoval = (ev, removedCount) => {
    if (typeof checksMissing !== 'function' || ev.noChecks) return ev;
    if (ev.accept.total - removedCount === 0 && ev.limits.length === 0) {
      return { ...ev, noChecks: true, noChecksReason: NO_CHECKS_DEFAULT };
    }
    return ev;
  };
  const countEdits = () => (typeof editsCount === 'function' ? Number(editsCount()) || 0 : 0);
  // evidence part of an evaluation: only when the unproven option is given (else nothing is added)
  const evidenceOf = () => (typeof unproven === 'function' ? { evidence: { missing: unproven() } } : {});

  const send = (event) => {
    if (typeof emit === 'function') emit(event);
  };

  /** Project tests; when they are red and the agent has its own test files, runs once more without them. */
  async function checkVisible() {
    const r = await runVisible();
    if (!r || !r.ran) return { ran: false, ok: true, tail: '', ownBlamed: [] };
    const tail = String(r.tail == null ? '' : r.tail);
    if (r.ok) return { ran: true, ok: true, tail, ownBlamed: [] };
    const own = typeof ownTests === 'function' ? await ownTests() || [] : [];
    if (own.length === 0) return { ran: true, ok: false, tail, ownBlamed: [] };
    const restore = await hideFiles(own);
    let r2;
    let left = [];
    try {
      r2 = await runVisible({ probe: true }); // a service run: the project state is not changed by it
    } finally {
      left = await restore();
    }
    if (Array.isArray(left) && left.length > 0) send({ type: 'own-test', paths: left, action: 'stuck' });
    if (r2 && r2.ok) {
      send({ type: 'own-test', paths: own, action: 'blamed' });
      return { ran: true, ok: true, tail, ownBlamed: own };
    }
    return { ran: true, ok: false, tail, ownBlamed: [] };
  }

  /** Limits from limitsOf() measured by metricsOf(); value null means the file does not exist. */
  function checkLimits() {
    const list = (typeof limitsOf === 'function' ? limitsOf() : null) || [];
    return list.map((l) => {
      const m = typeof metricsOf === 'function' ? metricsOf(l.path) : null;
      let value = m ? m[l.metric] : null;
      if (value === undefined) value = null;
      const ok = value !== null && value <= l.max;
      return { id: l.id, path: l.path, metric: l.metric, value, max: l.max, ok };
    });
  }

  /** Behaviour diffs against the original code; only for a task that asks to keep the behaviour. */
  async function checkBehaviour() {
    const off = { ran: false, count: 0, diffs: [] };
    if (settings.agentGateBehaviour === false || !preservesBehaviour(task)) return off;
    let list;
    try {
      list = await behaviourDiffs();
    } catch (e) {
      return off;
    }
    const diffs = Array.isArray(list) ? list : [];
    return { ran: true, count: diffs.length, diffs: diffs.slice(0, BEHAVIOUR_KEEP) };
  }

  /**
   * Runs all checks, remembers the result as lastEvaluation() and emits a 'gate' event.
   * @param {string} reason
   * @returns {Promise<object>} Evaluation
   */
  async function evaluate(reason) {
    const editsNow = countEdits();
    freshEval = evalCount === 0 || editsNow > editsAtPrevEval;
    const visible = await checkVisible();
    const accRes = accept ? await accept.runAll() : { total: 0, pass: 0, failed: [] };
    const failed = (accRes.failed || []).map((f) => ({ id: f.id, quote: f.quote, output: f.output }));
    const limits = checkLimits();
    const behaviour = await checkBehaviour();
    const okLimits = limits.filter((l) => l.ok).length;
    const ev = {
      reason,
      at: Date.now(),
      visible,
      accept: { total: accRes.total, pass: accRes.pass, failed },
      limits,
      behaviour,
      score: [visible.ok ? 1 : 0, accRes.pass + okLimits, -behaviour.count],
      ...evidenceOf(),
      ok: false,
    };
    ev.ok = computeOk(ev);
    noChecksOf(ev);
    lastEv = ev;
    const sigIds = ev.accept.failed.map((f) => f.id).sort();
    const sigLimits = ev.limits.filter((l) => !l.ok).map((l) => l.id);
    const sig = ev.ok ? '' : JSON.stringify(ev.evidence
      ? [sigIds, ev.visible.ok, sigLimits, ev.evidence.missing.map((m) => m.id).sort()]
      : [sigIds, ev.visible.ok, sigLimits]);
    if (sig === '') redCount = 0;
    else if (sig === redSig) redCount += 1;
    else redCount = 1;
    redSig = sig;
    editsAtPrevEval = editsNow;
    evalCount += 1;

    const traceTurns = !!settings.traceTurns;
    send({
      type: 'gate',
      round: roundCount,
      reason,
      ok: ev.ok && !ev.noChecks,
      ...(ev.noChecks ? { noChecks: true, noChecksReason: ev.noChecksReason } : {}),
      visible: { ran: visible.ran, ok: visible.ok },
      accept: {
        total: ev.accept.total,
        pass: ev.accept.pass,
        failed: failed.map((f) => (traceTurns ? { id: f.id, quote: f.quote, output: clean(f.output, GATE_OUTPUT_KEEP) } : { id: f.id, quote: f.quote })),
      },
      limits,
      behaviour: { ran: behaviour.ran, count: behaviour.count },
      score: ev.score,
      ...(ev.evidence ? { evidence: { missing: ev.evidence.missing.map((m) => m.id) } } : {}),
    });
    // a failing hook never breaks the gate
    if (typeof onEvaluate === 'function') {
      try {
        onEvaluate(ev);
      } catch (e) {
        /* the hook is optional: its error is dropped */
      }
    }
    return ev;
  }

  /**
   * Lines about the problems of an evaluation, in the model's language.
   * @param {object} ev Evaluation
   * @returns {string[]}
   */
  function evaluationText(ev) {
    const lines = [];
    if (!ev.visible.ok) {
      lines.push(`- project tests: FAILED\n  ${String(ev.visible.tail || '').slice(-TAIL_KEEP)}`);
    }
    if (ev.visible.ownBlamed.length > 0) {
      lines.push(
        `- your own test file fails while the project's tests pass without it: ${ev.visible.ownBlamed.join(', ')}. Fix it by the task text or delete it.`,
      );
    }
    for (const f of ev.accept.failed) {
      lines.push(`- requirement ${f.id} "${f.quote}": its test fails: ${String(f.output || '').slice(0, ACCEPT_TEXT_KEEP)}`);
    }
    if (ev.evidence) {
      for (const m of ev.evidence.missing) {
        lines.push(`- requirement ${m.id} "${m.quote}": no test checks it. Show where the code satisfies it (make it do so first if it does not): call ws_evidence with id, file, line.`);
      }
    }
    for (const l of ev.limits) {
      if (l.ok) continue;
      if (l.value === null) {
        lines.push(`- limit ${l.id}: ${l.path} does not exist`);
      } else {
        lines.push(`- limit ${l.id}: ${l.path} has ${l.value} ${UNITS[l.metric] || l.metric}, the task allows at most ${l.max}`);
      }
    }
    for (const d of ev.behaviour.diffs.slice(0, BEHAVIOUR_SHOWN)) {
      const plain = d.kind === 'removed' || d.kind === 'value';
      const args = Array.isArray(d.args) ? d.args.map((a) => clean(a, BEHAVIOUR_TEXT_KEEP)).join(', ') : '';
      const head = plain ? String(d.fn) : `${d.fn}(${args})`;
      lines.push(
        `- behaviour differs from the original code: ${head}: was ${clean(d.old, BEHAVIOUR_TEXT_KEEP)}, now ${clean(d.now, BEHAVIOUR_TEXT_KEEP)}`,
      );
    }
    return lines;
  }

  /**
   * Asks the arbiter whether a requirement test is wrong. Limited by agentDisputeMax; test_wrong retires the test.
   * @param {string} id Requirement id
   * @param {string} reasonText Reason from the agent ('' for the automatic dispute)
   * @param {string} by 'agent' or 'auto'
   * @returns {Promise<{verdict: string, reason: string}>}
   */
  async function dispute(id, reasonText, by = 'agent') {
    if (disputeCount >= maxDisputes) return { verdict: 'code_wrong', reason: 'dispute limit reached' };
    const entry = accept ? accept.list().find((e) => e.id === id) : null;
    if (!entry || entry.status !== 'active') return { verdict: 'code_wrong', reason: 'unknown or retired requirement' };
    disputeCount += 1;
    const failed = lastEv ? lastEv.accept.failed.find((f) => f.id === id) : null;
    const output = failed ? String(failed.output || '') : '';
    let res = null;
    let error = false; // the arbiter threw or its answer was not read: counted as a failure, not as a verdict
    try {
      res = await arbiter({ id, quote: entry.quote, code: accept.script(id), output, reason: reasonText });
    } catch (e) {
      res = null;
      error = true;
    }
    let verdict = 'code_wrong';
    let reason = 'arbiter failed';
    if (res && (res.verdict === 'test_wrong' || res.verdict === 'code_wrong')) {
      verdict = res.verdict;
      reason = res.reason == null ? '' : String(res.reason);
    } else {
      error = true;
    }
    if (verdict === 'test_wrong') accept.retire(id, reason);
    send({ type: 'dispute', id, verdict, reason, by, ...(error ? { error: true } : {}) });
    return { verdict, reason };
  }

  /**
   * Adds a strike to every failed requirement test (up to `limit` shown). On the second strike the system disputes
   * the test itself (by 'auto'); test_wrong removes it from the list.
   * @param {object} ev Evaluation
   * @param {number} limit How many failed tests to show
   * @returns {Promise<{shown: object[], removed: Set<string>}>}
   */
  async function strikeFailed(ev, limit) {
    const shown = [];
    const removed = new Set();
    for (const f of ev.accept.failed) {
      if (shown.length >= limit) break;
      const n = accept.strike(f.id);
      if (n === 2) {
        const v = await dispute(f.id, '', 'auto');
        if (v.verdict === 'test_wrong') {
          removed.add(f.id);
          continue;
        }
      }
      shown.push(f);
    }
    return { shown, removed };
  }

  /**
   * Strikes on a 'check' evaluation: only when there is no editsCount() option or nothing changed since the previous
   * evaluation, no strike is counted. Tests withdrawn by the arbiter are taken off the evaluation.
   * @param {object} ev Evaluation of the check
   * @returns {Promise<object>} the evaluation without the withdrawn tests (or ev itself)
   */
  async function checkStrikes(ev) {
    if (typeof editsCount !== 'function' || !freshEval || !accept) return ev;
    const { removed } = await strikeFailed(ev, Infinity);
    if (removed.size === 0) return ev;
    const rest = afterRemoval({ ...ev, accept: { ...ev.accept, failed: ev.accept.failed.filter((f) => !removed.has(f.id)) }, ...evidenceOf() }, removed.size);
    rest.ok = computeOk(rest);
    lastEv = rest;
    return rest;
  }

  /**
   * The first line of a check answer: project tests, requirements and limits in numbers.
   * @param {object} ev Evaluation
   * @returns {string}
   */
  function scoreLine(ev) {
    const tests = ev.visible.ran ? (ev.visible.ok ? 'ok' : 'FAILED') : 'not run';
    const okLimits = ev.limits.filter((l) => l.ok).length;
    const missing = ev.evidence ? ev.evidence.missing.length : 0;
    const proven = missing > 0 ? ` | not proven: ${missing}` : '';
    const none = ev.noChecks ? ' | requirement checks: none' : '';
    return `project tests: ${tests} | requirements: ${ev.accept.pass} of ${ev.accept.total} | limits: ${okLimits} of ${ev.limits.length}${proven}${none}`;
  }

  /**
   * Called before the agent's report. Returns {accept:true, evaluation, problems} or {accept:false, text, evaluation}.
   * While rounds are left, the text lists the problems; after that the report goes through with the problems listed.
   * @param {{final?: boolean}} [opts]
   */
  async function beforeReport({ final = false } = {}) {
    const ev = await evaluate('report');
    if (ev.ok) return { accept: true, evaluation: ev, problems: [] };

    if (!final && roundCount < maxRounds) {
      roundCount += 1;
      const { shown, removed } = await strikeFailed(ev, ACCEPT_SHOWN);

      const rest = afterRemoval({ ...ev, accept: { ...ev.accept, failed: ev.accept.failed.filter((f) => !removed.has(f.id)) }, ...evidenceOf() }, removed.size);
      rest.ok = computeOk(rest);
      if (rest.ok) {
        lastEv = rest;
        return { accept: true, evaluation: rest, problems: [] };
      }

      const notShown = ev.accept.failed.length - shown.length - removed.size;
      const body = evaluationText({ ...rest, accept: { ...rest.accept, failed: shown } });
      const text = [
        'The system checked your work and does not accept it yet:',
        ...body,
        ...(notShown > 0 ? [`(and ${notShown} more failing requirement tests)`] : []),
        RETURN_FOOTER,
      ].join('\n');
      return { accept: false, text, evaluation: ev };
    }

    return { accept: true, evaluation: ev, problems: problemsOf(ev) };
  }

  return {
    evaluate,
    beforeReport,
    dispute,
    checkStrikes,
    rounds: () => roundCount,
    evaluationText,
    lastEvaluation: () => lastEv,
    redStreak: () => redCount,
    problems: (ev) => problemsOf(ev),
    scoreLine,
    footer: RETURN_FOOTER,
  };
}

module.exports = { createGate, compareScore, RETURN_FOOTER };
