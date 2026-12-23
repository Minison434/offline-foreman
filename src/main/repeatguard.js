// The guard against doing the same call again when nothing has changed: a weak model can read, search or test in a circle for
// hundreds of steps. An "epoch" counts the changes of state; a call is refused only if it already ran in the current epoch.
// No model calls, the only look at the disk is fileSig.

// Tools whose answer is only worth skipping while the earlier answer is still in the history.
const VISIBLE = new Set(['ws_read', 'ws_read_result', 'ws_search', 'ws_find', 'ws_tree', 'ws_test', 'ws_run', 'ws_metrics', 'ws_node', 'ws_task']);
const CHANGES = new Set(['ws_edit', 'ws_write', 'ws_delete']);
const GUARDED = new Set([...VISIBLE, ...CHANGES, 'ws_note', 'ws_plan']);
const WAITS = /\b(sleep|wait|timeout|watch|status|poll|ps|tail|curl|health)\b/i; // such a command gives news without any change

const HINTS = {
  ws_read: 'use what you already read, or read another file or other lines.',
  ws_read_result: 'use what you already read, or ask for another part.',
  ws_search: 'search for something else, or work with the matches you have.',
  ws_find: 'search for something else, or work with the matches you have.',
  ws_tree: 'open one of the files you have already seen listed.',
  ws_test: 'change the code first, then test again.',
  ws_run: 'change something first, or run a different command.',
  ws_metrics: 'use the numbers you have, or change the code first.',
  ws_node: 'run a different script, or act on the output you have.',
  ws_task: 'use the summary you got, or ask a different question.',
  ws_note: 'the note is already kept; go on with the next step.',
  ws_plan: 'the plan is already set; do the next item.',
  ws_edit: 'the file already has this content; go on with the next step.',
  ws_write: 'the file already has this content; go on with the next step.',
  ws_delete: 'the file is already deleted; go on with the next step.',
};

// Durations differ between two runs of the same command: they are not news.
const quiet = (text) => text
  .replace(/\b(duration(_ms)?|time)\b[ \t]*[:=]?[ \t]*\d+(\.\d+)?[ \t]*(ms|s)?\b/gi, '$1')
  .replace(/\b\d+(\.\d+)?[ \t]*(ms|µs|ns|s|sec|secs|seconds?|milliseconds)\b/g, 'N');

/** JSON with sorted keys, so that the order of the arguments does not matter. */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** The files a ws_read call reads: the parts in reads (a list or its JSON text) when given, else path. */
function readPaths(args) {
  let reads = args.reads;
  if (reads === undefined || reads === null || reads === '') return [String(args.path ?? '')];
  if (typeof reads === 'string') {
    try { reads = JSON.parse(reads); } catch { return []; }
  }
  return Array.isArray(reads) ? reads.map((x) => String((x && x.path) ?? '')) : [];
}

/**
 * fileSig(relPath) -> signature (mtime+size) of a project file, or ''.
 * contentOf(relPath) -> hash of the file bytes, or '' (no file). Without it the content rule (below) is off.
 * Content rule: a change call (ws_write, ws_edit, ws_delete) is refused too when it is the same call applied to the same
 * content as its last application, and since then no reason came: a red ws_test/ws_run, or a change of another file.
 * check(name, args, messages) -> null (run the call) or {ok, result} (do not run it; ok is that of the earlier result).
 * record(name, args, step, r, sent) after an executed call. changed() when the world changed from outside.
 */
function createRepeatGuard({ fileSig, contentOf }) {
  const seen = new Map(); // key -> {epoch, step, ok, sent, result, times, sigs, sig, before, seq}
  const pending = new Map(); // key -> content before the call, from check to record
  let epoch = 0;
  let seq = 0; // counts the reasons: red tests and real changes
  let redSeq = 0; // seq of the last red ws_test/ws_run
  const touched = new Map(); // path -> seq of its last real change
  let lastPlan = '';
  let blocked = 0; // refused calls in a row

  const keyOf = (name, args) => (name === 'ws_note'
    ? `${name} ${String(args.text ?? '').replace(/\s+/g, ' ').trim()}`
    : `${name} ${stable(args)}`);
  const pathOf = (args) => String(args.path ?? '');
  const sigsOf = (args) => stable(readPaths(args).map((p) => [p, fileSig(p)]));

  // the same call on the same content as its last application, and no reason since (a red test or run, or another file changed)
  const sameContent = (args, e, before) => before !== undefined && e.ok && e.before === before
    && !(redSeq > e.seq || [...touched].some(([p, q]) => p !== pathOf(args) && q > e.seq));
  const epochRepeat = (args, e) => e.epoch === epoch && e.sig === fileSig(pathOf(args));

  function isRepeat(name, args, key, e, messages, before) {
    if (name === 'ws_note') return true;
    if (name === 'ws_plan') return key === lastPlan;
    if (CHANGES.has(name)) return epochRepeat(args, e) || sameContent(args, e, before);
    if (e.epoch !== epoch) return false;
    if (name === 'ws_run' && (e.times < 2 || WAITS.test(String(args.command ?? '')))) return false;
    if (VISIBLE.has(name) && !messages.some((m) => m.role === 'tool' && m.content === e.sent)) return false;
    return name !== 'ws_read' || e.sigs === sigsOf(args);
  }

  function check(name, args = {}, messages = []) {
    const key = keyOf(name, args || {});
    const e = GUARDED.has(name) ? seen.get(key) : undefined;
    const before = CHANGES.has(name) && contentOf ? contentOf(pathOf(args || {})) : undefined;
    if (before !== undefined) pending.set(key, before);
    if (!e || !isRepeat(name, args || {}, key, e, messages, before)) {
      blocked = 0;
      return null;
    }
    blocked += 1;
    const stop = blocked >= 3 ? ' If the work is finished, reply with your report and call no tool.' : '';
    if (CHANGES.has(name) && !epochRepeat(args || {}, e)) {
      return { ok: false, result: `Not run: this exact call was already applied to the exact same file content at step ${e.step}, and the file went back: you are going in circles; run the tests or do something different.${stop}` };
    }
    const hint = CHANGES.has(name) && !e.ok ? 'it failed then and will fail again; read the file and change the call.' : HINTS[name];
    return { ok: e.ok, result: `Not run: this exact call was already done at step ${e.step} and nothing has changed since, so the result is the same (see above). Do something different: ${hint}${stop}` };
  }

  function record(name, args = {}, step, r, sent) {
    if (!GUARDED.has(name) || !r || r.denied) return;
    const a = args || {};
    const key = keyOf(name, a);
    if (name === 'ws_note' && !r.ok) return; // nothing was noted
    const prev = seen.get(key);
    const result = String(r.result);
    const before = pending.get(key);
    pending.delete(key);
    let times = 1;
    if (CHANGES.has(name)) {
      const d = r.edit;
      if (r.ok && d && (d.created || d.deleted || (d.added || 0) + (d.removed || 0) > 0)) {
        epoch += 1;
        seq += 1;
        touched.set(pathOf(a), seq);
      }
    } else if (name === 'ws_run') {
      if (!prev || quiet(prev.result) !== quiet(result)) epoch += 1;
      else if (prev.epoch === epoch) times = prev.times + 1;
    } else if (name === 'ws_plan' && r.ok) lastPlan = key;
    if ((name === 'ws_test' || name === 'ws_run') && !r.ok) {
      seq += 1;
      redSeq = seq;
    }
    seen.set(key, { epoch, step, ok: r.ok, sent, result, times, sigs: name === 'ws_read' ? sigsOf(a) : '', sig: CHANGES.has(name) ? fileSig(pathOf(a)) : '', before, seq });
  }

  function changed() {
    epoch += 1;
  }

  function reason() { // the agent was given a new reason from outside
    seq += 1;
    redSeq = seq;
  }

  return { check, record, changed, reason };
}

/**
 * the part of the guard that works for every run, whatever the setting. A read, search, find or run that gave the
 * same answer twice with no file changed between is not run a third time. A new answer (polling) is never limited.
 * check(name, args, messages) -> null (run it) or {ok, result} (do not run it).
 * record(name, args, step, r) after an executed call -> the mark for a same answer, or ''. changed() when files changed.
 */
function createRepeatLimit() {
  const seen = new Map(); // key -> {step, last, ok, answer, result, times, max}
  const skip = (name, args) => !VISIBLE.has(name) || (name === 'ws_run' && WAITS.test(String(args.command ?? '')));

  // the same call written differently: the order of the keys, max, spaces around and inside a command, a leading ./
  function normal(v, key) {
    if (Array.isArray(v)) return v.map((x) => normal(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k, x]) => k !== 'max' && x !== undefined && x !== null && x !== '').map(([k, x]) => [k, normal(x, k)]));
    const text = String(v).trim();
    if (key === 'command') return text.replace(/\s+/g, ' ');
    return key === 'path' || key === 'cwd' ? text.replace(/\\/g, '/').replace(/^(\.\/)+/, '') : text;
  }
  const keyOf = (name, args) => `${name} ${stable(normal(args))}`;

  function check(name, args = {}, messages = []) {
    if (skip(name, args)) return null;
    const e = seen.get(keyOf(name, args));
    if (!e || e.times < 2) return null;
    if ((Number(args.max) || 0) > e.max && e.result.split('\n').length >= e.max && e.max > 0) return null; // the earlier answer was cut by max
    // an answer that is not in the history any more has to be read again
    if (!messages.some((m) => m.role === 'tool' && String(m.content).includes(e.result))) return null;
    return { ok: e.ok, result: `Not run: this exact call gave the same answer at steps ${e.step} and ${e.last} and no file was changed since. That is all there is: if nothing was found, it is not there. Do not repeat it. Go to the next item of the plan, or check what you have and report.` };
  }

  function record(name, args = {}, step, r) {
    if (!r || r.denied) return '';
    if (r.edit) { seen.clear(); return ''; }
    if (r.timedOut || /^timed out/.test(String(r.result))) return ''; // a stop at the time limit is not an answer; the hub counts those itself
    if (skip(name, args)) return '';
    const key = keyOf(name, args);
    const result = String(r.result);
    const answer = quiet(result);
    const e = seen.get(key);
    const same = Boolean(e) && e.answer === answer;
    // a command that says something new may have changed files: what was read before is read again
    if ((name === 'ws_run' || name === 'ws_test') && !same) seen.clear();
    seen.set(key, { step: same ? e.step : step, last: step, ok: r.ok, answer, result, times: same ? e.times + 1 : 1, max: Number(args.max) || 0 });
    return same ? `(The same call gave this same answer at step ${e.step}: do not ask for it again.)` : '';
  }

  return { check, record, changed: () => seen.clear() };
}

module.exports = { createRepeatGuard, createRepeatLimit };
