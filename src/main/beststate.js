// Best checked state of a run: after each gate evaluation the files the agent changed are remembered when the
// evaluation is the best so far; at the end of the run a worse state is rolled back to the best one.
// Pure module: every file operation comes in as a function (no fs, no engine). Only compareScore is imported.
const { compareScore } = require('./gate');

/** Number of checks that pass in the evaluation. */
function passedOf(ev) {
  return (ev.visible.ran && ev.visible.ok ? 1 : 0) + ev.accept.pass + ev.limits.filter((l) => l.ok).length;
}

/** Number of checks in the evaluation. */
function totalOf(ev) {
  return (ev.visible.ran ? 1 : 0) + ev.accept.total + ev.limits.length;
}

/**
 * Names of the checks that fail in the evaluation.
 * @param {object} ev Evaluation
 * @returns {Set<string>}
 */
function failingNames(ev) {
  const names = new Set();
  if (!ev.visible.ok) names.add('project tests');
  for (const f of ev.accept.failed) names.add(`requirement ${f.id}`);
  for (const l of ev.limits) if (!l.ok) names.add(`limit ${l.id}`);
  if (ev.behaviour.count > 0) names.add('behaviour');
  return names;
}

/**
 * createBestState({ readFile, writeFile, removeFile, origRead, origHas, isExcluded }).
 * readFile(path) -> text or null (no file). writeFile(path, text). removeFile(path).
 * origRead(path) -> text or null (the file at the start of this task). origHas(path) -> bool.
 * isExcluded(path) -> bool (default: never). Excluded paths (scratch tests) are not in the snapshot and are never
 * written, removed or restored by restoreIfBetter.
 * @returns {{consider, best, restoreIfBetter}}
 */
function createBestState({ readFile, writeFile, removeFile, origRead, origHas, isExcluded = () => false }) {
  let bestRec = null; // { score, at, evaluation, passed, total, snapshot: Map path -> text, gone: Set path, failing: Set }

  /**
   * Takes the evaluation of the current state. Keeps it as the best when it is not worse than the best so far.
   * @returns {{improved: boolean, regressed: string[]}} regressed: checks that pass in the best state and fail now.
   */
  function consider(evaluation, touchedPaths) {
    const failing = failingNames(evaluation);
    const regressed = bestRec ? [...failing].filter((name) => !bestRec.failing.has(name)) : [];
    const improved = !bestRec || compareScore(evaluation.score, bestRec.score) > 0;
    if (!bestRec || compareScore(evaluation.score, bestRec.score) >= 0) {
      const snapshot = new Map();
      const gone = new Set(); // touched paths that have no file in the best state
      for (const p of new Set(touchedPaths || [])) {
        if (isExcluded(p)) continue;
        const text = readFile(p);
        if (text != null) snapshot.set(p, text);
        else gone.add(p);
      }
      bestRec = {
        score: [...evaluation.score],
        at: evaluation.at,
        evaluation,
        passed: passedOf(evaluation),
        total: totalOf(evaluation),
        snapshot,
        gone,
        failing,
      };
    }
    return { improved, regressed };
  }

  /** The best state so far: { score, at, evaluation, passed, total } or null. */
  function best() {
    if (!bestRec) return null;
    return { score: bestRec.score, at: bestRec.evaluation.at, evaluation: bestRec.evaluation, passed: bestRec.passed, total: bestRec.total };
  }

  /**
   * Rolls the files back to the best state when the current state is worse.
   * @returns {{restored: boolean, from: string|null, to: string|null, files: string[]}}
   */
  function restoreIfBetter(current, touchedPathsNow) {
    if (!bestRec || compareScore(bestRec.score, current.score) <= 0) {
      return { restored: false, from: null, to: null, files: [] };
    }
    const files = [];
    for (const p of new Set(touchedPathsNow || [])) {
      if (isExcluded(p)) continue;
      if (bestRec.snapshot.has(p)) {
        const text = bestRec.snapshot.get(p);
        if (readFile(p) !== text) {
          writeFile(p, text);
          files.push(p);
        }
      } else if (bestRec.gone.has(p)) {
        // the file had no text in the best state (absent or deleted there): it must not come back from the original,
        // so only a file the agent created after the best state is removed
        if (readFile(p) !== null) {
          removeFile(p);
          files.push(p);
        }
      } else if (origHas(p)) {
        const orig = origRead(p);
        if (orig == null) continue; // no original text to write back: the file is left as it is
        if (readFile(p) !== orig) {
          writeFile(p, orig);
          files.push(p);
        }
      } else if (readFile(p) !== null) {
        removeFile(p);
        files.push(p);
      }
    }
    return {
      restored: files.length > 0,
      from: `${passedOf(current)} of ${totalOf(current)}`,
      to: `${bestRec.passed} of ${bestRec.total}`,
      files,
    };
  }

  return { consider, best, restoreIfBetter };
}

module.exports = { createBestState, passedOf, totalOf, failingNames };
