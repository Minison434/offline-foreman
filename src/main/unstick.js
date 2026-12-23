// (unstick): a weak model sends the same tool call again and again and gets the same answer (or the "Not run:" refusal).
// The state here is pure: no model calls, no disk. The engine asks next() before a model call, and pruneRepeats() cuts the
// repeated pairs out of the history from the second stuck step on.
// createUnstick() -> { turn(calls, results), next(facts), reset() }
//   calls: [{name, args}] of one step; results: [{ok, result, edit}] of the same step, in the same order.
//   A step is stuck when its key is the key of the step before, and no call gave news: a "Not run:" refusal or the same answer
//   (durations are not news). An edit is never stuck. A step with a wait command (sleep, poll) is not counted, unless it was refused.
//   level = stuck steps in a row; another step gives 0.
//   next(facts) -> null (level 0-1) or {level, key, temperature, think, message}; facts = {openItem} (first open plan item, optional).

const UNSTICK_PREFIX = 'Unstick (hub):';
const REFUSAL = /^Not run:/;
const WAITS = /\b(sleep|wait|timeout|watch|status|poll|ps|tail|curl|health)\b/i; // such a command gives news without any change

// Durations differ between two runs of the same command: they are not news (copied from repeatguard.js, where it is not exported).
const quiet = (text) => String(text)
  .replace(/\b(duration(_ms)?|time)\b[ \t]*[:=]?[ \t]*\d+(\.\d+)?[ \t]*(ms|s)?\b/gi, '$1')
  .replace(/\b\d+(\.\d+)?[ \t]*(ms|µs|ns|s|sec|secs|seconds?|milliseconds)\b/g, 'N');

/** JSON with sorted keys and the command text with collapsed spaces: the same call written another way has the same key. */
function norm(v, key) {
  if (Array.isArray(v)) return v.map((x) => norm(x));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined && v[k] !== null).map((k) => [k, norm(v[k], k)]));
  }
  const text = String(v);
  return key === 'command' ? text.trim().replace(/\s+/g, ' ') : v;
}

const argsOf = (args) => {
  if (typeof args === 'string') {
    try { return JSON.parse(args); } catch { return { _raw: args }; }
  }
  return args && typeof args === 'object' ? args : {};
};

/** The key of one step: the names and the arguments of all its calls, in their order. */
function keyOf(calls) {
  return calls.map((c) => `${c.name} ${JSON.stringify(norm(argsOf(c.args)))}`).join('\n');
}

const isWait = (c) => typeof argsOf(c.args).command === 'string' && WAITS.test(argsOf(c.args).command);
const isRefusal = (text) => REFUSAL.test(String(text));
const isUnstick = (m) => Boolean(m) && m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(UNSTICK_PREFIX);

function createUnstick() {
  let prev = null; // {key, results} of the last counted step
  let level = 0;
  let lastReal = ''; // the text of the last answer that is not a refusal

  function turn(calls = [], results = []) {
    const rs = results.map((r) => ({ ok: Boolean(r && r.ok), text: String((r && r.result) ?? ''), edit: Boolean(r && r.edit) }));
    for (const x of rs) if (!isRefusal(x.text)) lastReal = x.text;
    if (!calls.length) return { stuck: false, level };
    if (calls.some(isWait) && !rs.some((x) => isRefusal(x.text))) return { stuck: false, level, ignored: true };
    const key = keyOf(calls);
    const stuck = Boolean(prev) && key === prev.key && !rs.some((x) => x.edit)
      && rs.every((x, i) => isRefusal(x.text) || quiet(x.text) === quiet(prev.results[i].text));
    level = stuck ? level + 1 : 0;
    prev = { key, results: rs };
    return { stuck, level };
  }

  function next(facts = {}) {
    if (level < 2) return null;
    const temperature = level === 2 ? 0.7 : 1.0;
    const think = level >= 3;
    const parts = [
      `${UNSTICK_PREFIX} This call already gave an answer. Here it is:`,
      lastReal ? lastReal.slice(0, 600) : '(no answer yet)',
      'The next call must be different.',
    ];
    if (facts && facts.openItem) parts.push(`The first open item of the plan: ${facts.openItem}.`);
    return { level, key: prev ? prev.key : '', temperature, think, message: parts.join('\n') };
  }

  function reset() {
    prev = null;
    level = 0;
    lastReal = '';
  }

  return { turn, next, reset };
}

/** The tool calls of one assistant message, as {name, args}. */
const callsOfMessage = (m) => (m.tool_calls || []).map((c) => ({ name: c.function && c.function.name, args: (c.function && c.function.arguments) || {} }));

/**
 * pruneRepeats(messages, key, text) -> new history. The trailing run of assistant+tool pairs with the given key is cut to its first
 * pair; the others are dropped, and one unstick message (text) stands right after the first pair. Old unstick messages are replaced.
 * Pairs are never split: each kept assistant call keeps its tool answers. Nothing before the run is touched.
 */
function pruneRepeats(messages, key, text) {
  const groups = []; // [{start, end}] index ranges of assistant + its tool messages, oldest first
  let i = messages.length - 1;
  while (i >= 0) {
    if (isUnstick(messages[i])) { i -= 1; continue; }
    if (messages[i].role !== 'tool') break;
    let j = i;
    while (j >= 0 && messages[j].role === 'tool') j -= 1;
    const a = messages[j];
    if (!a || a.role !== 'assistant' || !Array.isArray(a.tool_calls) || !a.tool_calls.length) break;
    if (keyOf(callsOfMessage(a)) !== key) break;
    groups.unshift({ start: j, end: i });
    i = j - 1;
  }
  // another message came after the run (a hub remark): nothing is cut, the message still goes in
  if (!groups.length) return [...messages.filter((m) => !isUnstick(m)), { role: 'user', content: text }];
  const drop = new Set();
  for (const g of groups.slice(1)) for (let x = g.start; x <= g.end; x += 1) drop.add(x);
  const keepEnd = groups[0].end;
  const out = [];
  messages.forEach((m, x) => {
    if (isUnstick(m) || drop.has(x)) return;
    out.push(m);
    if (x === keepEnd) out.push({ role: 'user', content: text });
  });
  return out;
}

module.exports = { createUnstick, pruneRepeats, quiet, keyOf, UNSTICK_PREFIX };
