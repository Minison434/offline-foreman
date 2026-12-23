// Adaptive context size: each request gets the smallest context window that holds the prompt, the room for the answer
// and a margin. A window that is too small does not fail loudly: Ollama silently drops the start of the prompt (the task,
// the skill, the specification), so the model answers an incomplete task. These helpers estimate first and detect afterwards.

const BUCKETS = [2048, 4096, 8192, 16384, 32768, 65536, 131072];
const MARGIN = 256;

/** Over-estimate of the tokens in chat messages: Cyrillic costs about twice as much as Latin text and code. */
function estimateTokens(messages, tools) {
  let cyr = 0;
  let other = 0;
  let images = 0;
  const count = (text) => {
    const c = (text.match(/[А-Яа-яЁёІіЇїЄєҐґ]/g) || []).length;
    cyr += c;
    other += text.length - c;
  };
  for (const m of messages) {
    if (Array.isArray(m.images)) images += m.images.length;
    count(String(m.content || ''));
    // the thinking, the tool calls (their arguments are sent back with every request) and the tool name count too
    if (m.thinking) count(String(m.thinking));
    if (m.tool_name) count(String(m.tool_name));
    for (const c of m.tool_calls || []) {
      const fn = (c && c.function) || {};
      count(String(fn.name || ''));
      count(typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}));
    }
    other += 8; // role markers and separators
  }
  // the tool definitions go with every request
  if (Array.isArray(tools) && tools.length) count(JSON.stringify(tools));
  return Math.ceil(cyr / 2 + other / 3.2) + images * 1100; // a picture costs about 1100 tokens
}

/** the server said the request does not fit its context window (HTTP 400 "exceeds the available context size"). */
function isContextOverflow(err) {
  if (err && err.code === 'CONTEXT_TOO_LARGE') return true;
  const msg = String((err && err.message) || err || '');
  return /exceed\w*[^\n]{0,80}context[ _](size|window|length|limit)|context[ _](size|window|length|limit)[^\n]{0,80}exceed|exceed_context_size|context_length_exceeded|maximum context length|prompt is too long/i.test(msg);
}

/** the tokens of the request and the server's window, read from the error text; null where the text does not say. */
function overflowNumbers(err) {
  const msg = String((err && err.message) || err || '');
  const num = (re) => {
    const m = msg.match(re);
    return m ? Number(m[1]) : null;
  };
  return {
    used: num(/(?:request|prompt) \((\d+) tokens\)/) ?? num(/"n_prompt_tokens":\s*(\d+)/),
    limit: num(/context size \((\d+) tokens\)/) ?? num(/"n_ctx":\s*(\d+)/) ?? num(/context window of (\d+)/) ?? num(/leaves -?\d+ of the (\d+)-/),
  };
}

/** The window sizes allowed between [floor] and [max]; [max] itself is always allowed. */
function sizes(max, floor) {
  const list = BUCKETS.filter((b) => b >= floor && b < max);
  list.push(max);
  return list;
}

/** Smallest allowed size that fits [need] tokens; {ok:false} when even [max] is too small. */
function pickContext(need, max, floor = 8192) {
  const fit = sizes(max, Math.min(floor, max)).find((b) => b >= need);
  return fit ? { ok: true, ctx: fit } : { ok: false, need, max };
}

/** The next larger allowed size after [ctx], or null at the top. */
function nextContext(ctx, max, floor = 8192) {
  return sizes(max, Math.min(floor, max)).find((b) => b > ctx) || null;
}

/**
 * True when the run showed that the window was too small: the prompt filled it (so the start was cut off),
 * or generation stopped for length before the answer budget was used up.
 */
function wasTruncated(stats, ctx, answerBudget) {
  if (!stats) return false;
  if (typeof stats.promptTokens === 'number' && stats.promptTokens >= ctx - 64) return true;
  return stats.doneReason === 'length' && typeof stats.evalTokens === 'number' && stats.evalTokens < answerBudget - 16;
}

/**
 * Splits [text] into parts of at most [tokenBudget] estimated tokens, on paragraph, then line, then word boundaries,
 * so no part starts or ends in the middle of a sentence unless a single line is longer than a part.
 */
function splitText(text, tokenBudget) {
  const cost = (s) => estimateTokens([{ content: s }]);
  const units = [];
  const push = (piece, joiner) => {
    if (cost(piece) <= tokenBudget) return units.push({ text: piece, joiner });
    const lines = piece.split('\n');
    if (lines.length > 1) return lines.forEach((l, i) => push(l, i ? '\n' : joiner));
    const words = piece.split(/(?<=\s)/);
    if (words.length > 1) return words.forEach((w, i) => push(w, i ? '' : joiner));
    const size = Math.max(1, Math.floor(piece.length * (tokenBudget / cost(piece)) * 0.9));
    for (let i = 0; i < piece.length; i += size) units.push({ text: piece.slice(i, i + size), joiner: i ? '' : joiner });
  };
  String(text).split(/\n{2,}/).forEach((p, i) => push(p, i ? '\n\n' : ''));
  const parts = [];
  let cur = '';
  for (const u of units) {
    const next = cur ? cur + u.joiner + u.text : u.text;
    if (cur && cost(next) > tokenBudget) {
      parts.push(cur);
      cur = u.text;
    } else cur = next;
  }
  if (cur) parts.push(cur);
  return parts;
}

module.exports = { splitText, BUCKETS, MARGIN, estimateTokens, pickContext, nextContext, wasTruncated, isContextOverflow, overflowNumbers };
