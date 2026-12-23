// Long tool results: a result longer than the limit is kept in full in a file, and the model gets its head, its tail and
// the path of the file, so it can read the middle later with ws_read_result.
const fs = require('fs');
const path = require('path');

/** Only letters, digits, "_", "." and "-" stay in a file name; everything else becomes "_". */
const safe = (s) => String(s).replace(/[^\w.-]/g, '_');

/**
 * Returns {text, file}. A short text comes back as it is with file null. A long one is written in full to
 * dir/<run>/<step>-<tool>.txt (file is that path) and text is its head + a note + its tail. A failed write gives the
 * shortened text with file null.
 */
function spill({ dir, run, step, tool, text, limit = 6000, head = 2500, tail = 2000 }) {
  const s = String(text ?? '');
  if (s.length <= limit) return { text: s, file: null };
  const omitted = Math.max(0, s.length - head - tail);
  const cut = `${s.slice(0, head)}\n...[${omitted} characters omitted]...\n${s.slice(s.length - tail)}`;
  try {
    const folder = path.join(dir, safe(run));
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `${safe(step)}-${safe(tool)}.txt`);
    fs.writeFileSync(file, s, 'utf8');
    return { text: `${cut}\n(full result saved: ${file}. Read more with ws_read_result(path="${file}", start=<number>).)`, file };
  } catch {
    return { text: cut, file: null };
  }
}

module.exports = { spill, safe };
