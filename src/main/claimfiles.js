// (setting agentClaimsCheck): the project folder as it was when the run began, to see what commands wrote
// (a script that writes a letter is not an edit of the agent) and which documents can be sources. Read only.
const fs = require('fs');
const path = require('path');

const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage', '__pycache__', '.venv', 'venv']);
const KEEP_EXT = new Set(['md', 'txt', 'rst', 'adoc', 'eml', 'html', 'htm', 'json', 'jsonl', 'csv', 'tsv', 'yml', 'yaml', 'toml', 'xml', 'vue', 'svelte', 'svg', 'ini', 'cfg', '']);

/** {rel: {size, mtime}} of the files under [root], at most maxFiles of them; cut = some were not looked at. */
function walk(root, maxFiles) {
  const files = new Map();
  let cut = false;
  const dirs = [''];
  while (dirs.length && !cut) {
    const rel = dirs.shift();
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !e.name.startsWith('.hub-')) dirs.push(p);
      } else if (e.isFile() && !e.name.startsWith('.hub-')) { // links are not followed
        if (files.size >= maxFiles) { cut = true; break; }
        try {
          const st = fs.statSync(path.join(root, p));
          files.set(p, { size: st.size, mtime: st.mtimeMs });
        } catch { /* gone meanwhile */ }
      }
    }
  }
  return { files, cut };
}

/**
 * The snapshot of one run. changed(): [{path, before}] of the text files that are new or different now
 * ('' = there was no file, null = its old text was not kept). documents(): the paths that existed at the start.
 */
function createFolderMark(root, { maxFiles = 2000, maxFileBytes = 200 * 1024, maxBytes = 8 * 1024 * 1024, maxChanged = 20 } = {}) {
  const extOf = (p) => path.extname(p).slice(1).toLowerCase();
  const readOf = (p) => {
    try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return null; }
  };
  const start = walk(root, maxFiles);
  const texts = new Map();
  let kept = 0;
  for (const [p, st] of start.files) {
    if (!KEEP_EXT.has(extOf(p)) || st.size > maxFileBytes || kept + st.size > maxBytes) continue;
    const t = readOf(p);
    if (t !== null) { texts.set(p, t); kept += st.size; }
  }

  function changed() {
    const out = [];
    for (const [p, st] of walk(root, maxFiles).files) {
      if (out.length >= maxChanged) break;
      if (!KEEP_EXT.has(extOf(p)) || st.size > maxFileBytes) continue;
      const old = start.files.get(p);
      if (!old) {
        if (!start.cut) out.push({ path: p, before: '' }); // with a cut walk an unseen file is not known to be new
        continue;
      }
      const before = texts.has(p) ? texts.get(p) : null;
      if (before === null) {
        if (old.size !== st.size || old.mtime !== st.mtime) out.push({ path: p, before });
      } else if (readOf(p) !== before) out.push({ path: p, before });
    }
    return out;
  }

  const documents = () => [...start.files.entries()].sort((a, b) => a[1].size - b[1].size).map(([p]) => p);
  return { changed, documents };
}

module.exports = { createFolderMark };
