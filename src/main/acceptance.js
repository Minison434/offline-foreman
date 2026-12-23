// Acceptance checks of a run: the requirements of the task turned into tests that run in the sandbox.
// A behaviour/preserve test is checked for syntax, run on the original copy (.hub-orig, when origstore is on) and then
// run on the project after each change (runAll). Limit and other requirements are only listed, not run.
// The tests are kept in memory; the accepted ones are also written to .hub-accept/<id>.cjs by the caller's writeFile.
const { normalizeEdgeTest } = require('./edgetests');
const { testSyntaxError } = require('./checks');

const FAIL_OUTPUT_KEEP = 400;
const ORIG_NOTE_KEEP = 200; // characters of the run on the original copy kept in origNote
const RUNNABLE = ['behaviour', 'preserve'];

/**
 * createAcceptance({sandbox, origDir, root, writeFile, timeoutSec = 10, runAllMs = 60000}) -> {install, runAll, strike, retire, list, script}.
 * sandbox: createSandbox(...) result (runCode). origDir: the .hub-orig folder, or falsy when origstore is off.
 * root: the project folder (unused by the checks themselves, kept for the caller's contract). writeFile(relPath, text).
 * runAllMs: one time limit for the whole runAll pass; a test that starts after it is not run and counts as failed.
 */
function createAcceptance({ sandbox, origDir, root, writeFile, timeoutSec = 10, runAllMs = 60000 }) {
  let entries = []; // {id, quote, kind, code, limit, origPass, status, strikes, lastOk, reason, origNote}
  let byId = new Map();

  // The quote is put on one line (and cut) so a multi-line quote cannot leave the comment.
  const hdr = (id, quote) => {
    const one = String(quote == null ? '' : quote).replace(/\s+/g, ' ').slice(0, 300);
    return `// requirement ${id}: "${one}" (run by ws_check from the project folder; do not edit)\n`;
  };

  /**
   * Checks and runs the requirements; returns {active, limits, other, dropped, tests, droppedItems}.
   * Requirements dropped for syntax/oracle/timeout are kept as kind 'other' entries (reason set), so they are not lost.
   */
  async function install({ requirements, preserve } = {}) {
    const list = Array.isArray(requirements) ? requirements : [];
    const dropped = { syntax: 0, oracle: 0, timeout: 0 };
    const active = [];
    const limits = [];
    const other = [];
    const droppedItems = [];
    entries = [];
    byId = new Map();

    for (let i = 0; i < list.length; i += 1) {
      const r = list[i] || {};
      const id = `R${i + 1}`;
      const quote = typeof r.quote === 'string' ? r.quote : '';
      const kind = r.kind;

      if (kind === 'limit') {
        const lim = r.limit || {};
        const e = { id, quote, kind, code: '', limit: lim, origPass: null, status: 'active', strikes: 0, lastOk: null, reason: null, origNote: '' };
        entries.push(e);
        byId.set(id, e);
        limits.push({ id, quote, path: lim.path, metric: lim.metric, max: lim.max });
        continue;
      }
      if (kind !== 'behaviour' && kind !== 'preserve') {
        const reason = typeof r.reason === 'string' ? r.reason : null;
        const e = { id, quote, kind: 'other', code: '', limit: null, origPass: null, status: 'active', strikes: 0, lastOk: null, reason, origNote: '' };
        entries.push(e);
        byId.set(id, e);
        other.push({ id, quote, reason });
        continue;
      }

      const code = normalizeEdgeTest(r.test);
      const dropEntry = (why, origNote) => {
        const e = { id, quote, kind: 'other', code: '', limit: null, origPass: null, status: 'active', strikes: 0, lastOk: null, reason: why, origNote };
        entries.push(e);
        byId.set(id, e);
        other.push({ id, quote, reason: why });
        droppedItems.push({ id, quote, kind, why, code, origNote });
      };
      if (testSyntaxError(code)) {
        dropped.syntax += 1;
        dropEntry('syntax', '');
        continue;
      }

      let origPass = null;
      let origNote = '';
      if (origDir) {
        const res = await sandbox.runCode({ code, base: origDir, timeoutSec });
        origNote = String(res.output || '').slice(0, ORIG_NOTE_KEEP);
        if (res.timedOut) {
          dropped.timeout += 1;
          dropEntry('timeout', origNote);
          continue;
        }
        if ((preserve || kind === 'preserve') && !res.ok) {
          dropped.oracle += 1;
          dropEntry('oracle', origNote);
          continue;
        }
        origPass = !!res.ok;
      }

      const e = { id, quote, kind, code, limit: null, origPass, status: 'active', strikes: 0, lastOk: null, reason: null, origNote };
      entries.push(e);
      byId.set(id, e);
      active.push({ id, quote, kind, origPass, origNote });
      await writeFile(`.hub-accept/${id}.cjs`, hdr(id, quote) + code);
    }

    const tests = active.map((a) => ({ id: a.id, code: byId.get(a.id).code }));
    return { active, limits, other, dropped, tests, droppedItems };
  }

  /**
   * Runs every active behaviour/preserve test on the project folder (not on .hub-orig).
   * The whole pass has one limit (runAllMs): each test gets the time left, and a test that finds no time left is not run.
   */
  async function runAll() {
    const runnable = entries.filter((e) => e.status === 'active' && RUNNABLE.includes(e.kind));
    const deadline = Date.now() + runAllMs;
    const failed = [];
    let pass = 0;
    for (const e of runnable) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        e.lastOk = false;
        failed.push({ id: e.id, quote: e.quote, output: 'timeout: not run, the time limit of the checks was reached' });
        continue;
      }
      const sec = Math.max(1, Math.min(timeoutSec, Math.ceil(remaining / 1000)));
      const res = await sandbox.runCode({ code: e.code, timeoutSec: sec });
      if (res.ok) {
        pass += 1;
        e.lastOk = true;
      } else {
        e.lastOk = false;
        failed.push({ id: e.id, quote: e.quote, output: String(res.output || '').slice(0, FAIL_OUTPUT_KEEP) });
      }
    }
    const retired = entries.filter((e) => e.status === 'retired').map((e) => e.id);
    return { total: runnable.length, pass, failed, retired };
  }

  /** Adds one strike to the test; returns the new count (0 for an unknown id). */
  function strike(id) {
    const e = byId.get(id);
    if (!e) return 0;
    e.strikes += 1;
    return e.strikes;
  }

  /** Takes the test out of runAll; the reason is kept in the entry. */
  function retire(id, reason) {
    const e = byId.get(id);
    if (!e) return;
    e.status = 'retired';
    e.reason = reason == null ? null : String(reason);
  }

  function list() {
    return entries.map((e) => ({
      id: e.id,
      quote: e.quote,
      kind: e.kind,
      status: e.status,
      strikes: e.strikes,
      origPass: e.origPass,
      lastOk: e.lastOk,
      origNote: e.origNote,
      reason: e.reason,
    }));
  }

  /** Text of the test (the normalized code); '' for an unknown id or a limit/other requirement. */
  function script(id) {
    const e = byId.get(id);
    return e ? e.code : '';
  }

  return { install, runAll, strike, retire, list, script };
}

module.exports = { createAcceptance };
