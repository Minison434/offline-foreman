// Helpers for work that goes on for a long time: an agent that keeps calling tools for hundreds of steps must not run out of
// context, must notice when it is going in circles, and must not lose what it has learned. Pure functions, no model calls.
const { estimateTokens } = require('./context');

/**
 * Old tool results longer than [max] characters are cut to their head (~60%) and tail (~40%) with a mark in between;
 * the last [keepLast] messages stay whole. Cuts happen in batches of [batch] messages (edge rounded down to a multiple
 * of [batch]), so the shortened prefix stays the same for several steps; a result already shortened is never cut again.
 */
function shrinkOld(messages, keepLast = 8, max = 1500, batch = 6) {
  const edge = Math.max(2, Math.floor((messages.length - keepLast) / batch) * batch);
  return messages.map((m, i) => {
    if (!(i >= 2 && i < edge && m.role === 'tool')) return m;
    const text = String(m.content);
    if (text.length <= max || text.includes('…обрезано ')) return m;
    const head = Math.floor(max * 0.6);
    const tail = max - head;
    const cut = text.length - head - tail;
    return { ...m, content: `${text.slice(0, head)}\n…обрезано ${cut} симв.…\n${text.slice(text.length - tail)}` };
  });
}

// the mark that replaces the middle of a long old argument of a tool call
const SHORTENED_RE = /…\[hub shortened \d+ chars/;
const argMark = (cut) => `\n…[hub shortened ${cut} chars of this old argument; this is NOT the file content: read the file with ws_read before you rely on it]…\n`;

/** A string longer than [max] cut to its head and tail with the mark between; a string already cut is kept as it is. */
function shortenText(text, max) {
  if (text.length <= max || SHORTENED_RE.test(text)) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}${argMark(text.length - head - tail)}${text.slice(text.length - tail)}`;
}

/** The same value with its long strings cut (keys and short strings stay); the same object when nothing changed. */
function shortenValue(v, max) {
  if (typeof v === 'string') return shortenText(v, max);
  if (Array.isArray(v)) {
    const out = v.map((x) => shortenValue(x, max));
    return out.some((x, i) => x !== v[i]) ? out : v;
  }
  if (v && typeof v === 'object') {
    let changed = false;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = shortenValue(x, max);
      if (out[k] !== x) changed = true;
    }
    return changed ? out : v;
  }
  return v;
}

/** Arguments of a tool call (an object or a JSON string) with the long strings cut; the same value when nothing changed. */
function shortenArgs(args, max) {
  if (typeof args === 'string') {
    let parsed;
    try { parsed = JSON.parse(args); } catch { parsed = undefined; }
    if (parsed && typeof parsed === 'object') {
      const cut = shortenValue(parsed, max);
      return cut === parsed ? args : JSON.stringify(cut);
    }
    if (args.length <= max || SHORTENED_RE.test(args)) return args;
    return JSON.stringify({ _shortened: shortenText(args, max) });
  }
  return shortenValue(args, max);
}

/**
 * the arguments of the tool calls of old assistant messages cut to [max] characters per string. Same rule of
 * the edge as shrinkOld. Messages are not changed in place: the changed ones are new objects, the others are the same objects.
 */
function shrinkCallArgs(messages, keepLast = 8, max = 1500, batch = 6) {
  const edge = Math.max(2, Math.floor((messages.length - keepLast) / batch) * batch);
  return messages.map((m, i) => {
    if (!(i >= 2 && i < edge && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length)) return m;
    let changed = false;
    const calls = m.tool_calls.map((c) => {
      const f = c && c.function;
      if (!f || f.arguments === undefined || f.arguments === null) return c;
      const args = shortenArgs(f.arguments, max);
      if (args === f.arguments) return c;
      changed = true;
      return { ...c, function: { ...f, arguments: args } };
    });
    return changed ? { ...m, tool_calls: calls } : m;
  });
}

/** Index where the kept tail starts: at least [keepLast] messages, and never in the middle of a tool call and its results. */
function cutIndex(messages, keepLast = 6) {
  let i = Math.max(2, messages.length - keepLast);
  while (i < messages.length && messages[i].role === 'tool') i -= 1; // step back to the assistant message that made the call
  return Math.max(2, i);
}

/** Text of the messages that are about to be dropped, as input for the summary (tool results cut). */
function transcript(messages) {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const calls = (m.tool_calls || []).map((c) => `${c.function && c.function.name}(${JSON.stringify((c.function && c.function.arguments) || {}).slice(0, 160)})`).join('; ');
      return `ASSISTANT: ${String(m.content || '').slice(0, 300)}${calls ? ` [calls: ${calls}]` : ''}`;
    }
    if (m.role === 'tool') return `RESULT of ${m.tool_name || 'tool'}: ${String(m.content).slice(0, 300)}`;
    return `${String(m.role).toUpperCase()}: ${String(m.content).slice(0, 400)}`;
  }).join('\n');
}

const PROGRESS_PREFIX = '[Progress so far, summarised by you.';

/**
 * The messages with everything between the task and the last few steps replaced by [summary]. [pinned] messages of the
 * dropped part (the task statement, the owner's added lines) are kept before the summary.
 */
function compactWith(messages, summary, keepLast = 6, pinned = () => false) {
  const cut = cutIndex(messages, keepLast);
  return [messages[0], messages[1], ...messages.slice(2, cut).filter(pinned), { role: 'user', content: `${PROGRESS_PREFIX} Continue from here; do not redo what is done.]\n${summary}` }, ...messages.slice(cut)];
}

const isProgress = (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(PROGRESS_PREFIX);

/** the text of the last earlier summary among [messages] (without its prefix line), '' when there is none. */
function lastSummary(messages) {
  const last = [...messages].reverse().find(isProgress);
  return last ? last.content.slice(last.content.indexOf('\n') + 1) : '';
}

/**
 * the input of the summary call. An earlier summary is given in full (its facts must not be lost), then the
 * messages after it; without an earlier summary the transcript of the last [limit] characters.
 */
function summaryInput(dropped, limit = 14000) {
  const idx = dropped.map(isProgress).lastIndexOf(true);
  if (idx < 0) return transcript(dropped).slice(-limit);
  const body = dropped[idx].content;
  return `EARLIER SUMMARY (keep its facts):\n${body}\n\nAFTER IT:\n${transcript(dropped.slice(idx + 1)).slice(-Math.max(2000, limit - body.length))}`;
}

/** True when the conversation takes more than [share] of the context window. */
const tooLong = (messages, ctx, share = 0.6) => estimateTokens(messages) > ctx * share;

/** A stable text that changes whenever the agent makes real progress (a new file read, an edit, a new test result, a note, a new search or run). */
function progressMark({ edits = 0, read = 0, test = '', notes = 0, marks = 0, calls = 0 }) {
  return `${edits}|${read}|${test}|${notes}${marks > 0 ? `|${marks}` : ''}${calls > 0 ? `|c${calls}` : ''}`;
}

/**
 * The versions a file came to, for the circles of edits: note(path, text) after an edit gives true when
 * the file has now the same content for the third time or more. An empty or non-text content is not counted.
 */
function revisits() {
  const seen = new Map(); // path -> Map(sha1 of the content -> visits)
  return {
    note(p, text) {
      if (typeof text !== 'string' || text === '') return false;
      const hash = require('crypto').createHash('sha1').update(text).digest('hex');
      if (!seen.has(p)) seen.set(p, new Map());
      const m = seen.get(p);
      const n = (m.get(hash) || 0) + 1;
      m.set(hash, n);
      return n >= 3;
    },
  };
}

/**
 * Progress mark of the last test run: its result and the pass/fail counts from the output. Milliseconds and other numbers
 * in the output do not count, so a repeated run with the same result gives the same mark. '' before any run.
 */
function testMark(lastTest) {
  if (!lastTest) return '';
  // colour codes out first: a coloured spec line would otherwise hide the number from the patterns
  const text = String(lastTest.result ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const count = (res) => {
    for (const re of res) {
      const m = text.match(re);
      if (m) return m[1];
    }
    return '0';
  };
  // TAP (# pass N) and the node:test spec reporter (ℹ pass N)
  const pass = count([/[#ℹ]\s*pass\s+(\d+)/i, /(\d+)\s+pass(?:ed|ing)?/i]);
  const fail = count([/[#ℹ]\s*fail\s+(\d+)/i, /(\d+)\s+fail(?:ed|ing)?/i]);
  return `${lastTest.ok}:${pass}:${fail}`;
}

/**
 * The working notes as a block for the system prompt. When they all fit in [limit] characters the text is as it always was.
 * When they do not, only whole newest notes stay (with their numbers), and before them a line says how many older notes
 * are hidden. The block stays within [limit].
 */
function notesBlock(notes, limit = 3000, hiddenHint = '') {
  if (!notes.length) return '';
  const head = '\n\nYOUR WORKING NOTES (you wrote them with ws_note; they stay here however long the work goes):\n';
  const all = notes.map((n, i) => `${i + 1}. ${n}`);
  if (all.join('\n').length <= limit) return `${head}${all.join('\n')}`;
  const hidden = (k) => `(${k} older notes are hidden here${hiddenHint ? `; ${hiddenHint}` : ''})`;
  let start = all.length;
  let used = 0;
  while (start > 0) {
    const cost = all[start - 1].length + (start < all.length ? 1 : 0);
    const line = start - 1 > 0 ? hidden(start - 1).length + 1 : 0;
    if (used + cost + line > limit) break;
    used += cost;
    start -= 1;
  }
  const parts = [];
  if (start > 0) parts.push(hidden(start));
  if (start < all.length) parts.push(all.slice(start).join('\n'));
  return `${head}${parts.join('\n')}`;
}

module.exports = { shrinkOld, cutIndex, transcript, compactWith, tooLong, progressMark, notesBlock, testMark, revisits, shrinkCallArgs, summaryInput, lastSummary, SHORTENED_RE };
