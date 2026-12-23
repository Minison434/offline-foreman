// Size numbers of a file. countLoc is the bench's count: blank lines and comment-only lines do not count.
const countLoc = (text) => String(text).split('\n').filter((l) => {
  const t = l.trim();
  return t && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*');
}).length;

/** {lines, codeLines, bytes}: lines = count of split('\n'), codeLines = countLoc, bytes = UTF-8 size. */
function fileMetrics(text) {
  const s = String(text);
  return { lines: s.split('\n').length, codeLines: countLoc(s), bytes: Buffer.byteLength(s) };
}

module.exports = { countLoc, fileMetrics };
