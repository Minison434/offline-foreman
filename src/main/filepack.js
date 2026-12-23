// after the history of the agent is condensed, the files it works on stay in front of it. Without this the model
// read the same file again after every summary and went in circles. The hub remembers which files were read or changed; after
// a summary a FILES block with their current text (read from disk at every step, so never stale) goes into the request.
// A file that does not fit the budget is listed instead: the lines read, what is defined where, whether it was changed.
const { estimateTokens } = require('./context');

const HEAD = '[FILES YOU ARE WORKING ON, added by the hub. The older history was condensed; this text is read from disk now. A file shown whole here does not need to be read again.]';
const IN_BLOCK = '(not repeated here: the whole current file is in the FILES block above)';
const OUTDATED = '(outdated: this file was changed after this read; the current text is on disk)';
const WRITERS = new Set(['ws_edit', 'ws_write', 'ws_delete']);
const DEF_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function\s*\*?\s*[\w$]+|class\s+[\w$]+|(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)|(?:async\s+)?def\s+\w+|(?:pub\s+)?(?:async\s+)?fn\s+\w+|func\s+(?:\([^)]*\)\s*)?\w+|module\.exports\b)/;
const OUTLINE_MAX = 80; // definitions listed for one file

const norm = (p) => String(p ?? '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
const cost = (text) => estimateTokens([{ content: text }]);

/** The paths a ws_read call asked for. */
function readPaths(args) {
  const a = args || {};
  if (Array.isArray(a.reads)) return a.reads.map((x) => norm(x && x.path)).filter(Boolean);
  return norm(a.path) ? [norm(a.path)] : [];
}

/** Sorted, joined ranges of lines. */
function joinRanges(ranges) {
  const out = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The files of one run of the agent. read(rel) gives the text of a project file ('' or a throw when there is none). */
function createFilePack(read) {
  const files = new Map(); // path -> {seq, ranges, changed}; the order of the map is the order of first use
  const editResults = new Set(); // result texts of the calls that changed a file
  let seq = 0;

  const touch = (p) => {
    if (!files.has(p)) files.set(p, { seq: 0, ranges: [], changed: false });
    const f = files.get(p);
    f.seq = (seq += 1);
    return f;
  };

  function noteRead(args, ok, result) {
    if (!ok) return;
    const paths = readPaths(args);
    const many = Array.isArray(args && args.reads);
    const parts = many ? String(result).split(/^=== /m).slice(1) : [String(result)];
    for (const part of parts) {
      const p = many ? norm(part.slice(0, part.indexOf(' ==='))) : paths[0];
      const m = /\(lines (\d+)-(\d+) of \d+;[^\n]*\)\s*$/.exec(part);
      if (!p || !m) continue; // a folder, an error section: nothing of a file was read
      touch(p).ranges.push([Number(m[1]), Number(m[2])]);
    }
  }

  function noteEdit(rel, result) {
    touch(norm(rel)).changed = true;
    editResults.add(String(result));
  }

  function textOf(p) {
    try { return String(read(p) || ''); } catch { return ''; }
  }

  function outline(p, f, lines) {
    const read_ = joinRanges(f.ranges).map(([a, b]) => `${a}-${b}`).join(', ') || 'none';
    const defs = [];
    for (let i = 0; i < lines.length && defs.length < OUTLINE_MAX; i += 1) if (DEF_RE.test(lines[i])) defs.push(`${i + 1}: ${lines[i].trim().slice(0, 80)}`);
    return `=== ${p} (${lines.length} lines, too big to show here${f.changed ? '; changed by you' : ''}) ===\nYou have read lines: ${read_}. Read only the part you need, with ws_read start and end.${defs.length ? `\nDefined at:\n${defs.join('\n')}` : ''}`;
  }

  /**
   * The block of the files within [budget] tokens: {text, whole}; text '' when there is nothing to show, whole = the paths
   * shown in full. The files used last get the room first; the text keeps the order of first use.
   */
  function block(budget) {
    const shown = new Map(); // path -> section
    const whole = new Set();
    let room = budget - cost(HEAD);
    for (const [p, f] of [...files].sort((a, b) => b[1].seq - a[1].seq)) {
      const text = textOf(p);
      if (!text) continue; // deleted, or not readable now
      const lines = text.split('\n');
      const full = `=== ${p} (${lines.length} lines, the whole file${f.changed ? '; changed by you' : ''}) ===\n${lines.map((l, i) => `${String(i + 1).padStart(5)}  ${l}`).join('\n')}`;
      let section = full;
      if (cost(full) > room) section = outline(p, f, lines);
      if (cost(section) > room) section = `=== ${p} (${lines.length} lines${f.changed ? '; changed by you' : ''}; read before) ===`;
      if (cost(section) > room) continue;
      if (section === full) whole.add(p);
      shown.set(p, section);
      room -= cost(section);
    }
    const sections = [...files.keys()].filter((p) => shown.has(p)).map((p) => shown.get(p));
    return { text: sections.length ? `${HEAD}\n${sections.join('\n')}` : '', whole };
  }

  /**
   * [messages] without what the block makes needless or wrong: a ws_read result of a file changed after it, and (except for
   * the latest calls) a ws_read result of files that are whole in the block. The messages are not changed in place.
   */
  function trim(messages, whole) {
    let last = -1;
    for (let i = 0; i < messages.length; i += 1) if (messages[i].role === 'assistant' && messages[i].tool_calls) last = i;
    const out = messages.slice();
    const changedLater = new Set();
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
      for (let j = m.tool_calls.length - 1; j >= 0; j -= 1) {
        const fn = (m.tool_calls[j] && m.tool_calls[j].function) || {};
        const res = messages[i + 1 + j];
        if (!res || res.role !== 'tool') continue;
        let args = fn.arguments;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        if (WRITERS.has(fn.name) && editResults.has(String(res.content))) changedLater.add(norm(args && args.path));
        if (fn.name !== 'ws_read') continue;
        const paths = readPaths(args);
        if (!paths.length) continue;
        if (paths.some((p) => changedLater.has(p))) out[i + 1 + j] = { ...res, content: OUTDATED };
        else if (i !== last && paths.every((p) => whole.has(p))) out[i + 1 + j] = { ...res, content: IN_BLOCK };
      }
    }
    return out;
  }

  return { noteRead, noteEdit, block, trim };
}

module.exports = { createFilePack, FILES_HEAD: HEAD, IN_BLOCK, OUTDATED };
