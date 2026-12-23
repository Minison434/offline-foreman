// The original files of the project, kept read-only for one run: a copy of the project folder as it was before the
// agent changed anything, in <root>/.hub-orig. The agent can read it, and a new version can be checked against it
// (require it from the sandbox). Nothing in the copy can be changed by the agent (workspace write refuses it).
// The copy is removed when the run ends, so the project folder is left with no traces of it.
const fs = require('fs');
const path = require('path');
const { SKIP_DIRS, SECRET_FILE } = require('./workspace');
const { isTestPath } = require('./agentboost');

const DIR = '.hub-orig';
const ACCEPT = '.hub-accept';
const TMP = '.hub-tmp';
const RUN_RE = /^\.hub-run-.*\.cjs$/i;
const LEFTOVER_NAMES = new Set([DIR, ACCEPT, TMP].map((n) => n.toLowerCase()));
const MAX_FILE_BYTES = 400 * 1024;
const EXTS = new Set(['js', 'cjs', 'mjs', 'ts', 'json', 'md', 'txt', 'yml', 'yaml', 'html', 'css']);

/**
 * Removes the leftovers of the run from the project folder: .hub-orig, .hub-accept, .hub-tmp and .hub-run-*.cjs in the root.
 * Names are compared without regard to case, as workspace.js does.
 */
function cleanLeftovers(base) {
  let names = [];
  try { names = fs.readdirSync(base); } catch { names = []; }
  for (const name of names) {
    if (LEFTOVER_NAMES.has(name.toLowerCase()) || RUN_RE.test(name)) {
      fs.rmSync(path.join(base, name), { recursive: true, force: true });
    }
  }
}

/**
 * createOrigStore({root, maxFiles = 3000, maxMB = 30}) -> {begin, has, read, restoreFile, end, dir}.
 * root: function returning the project folder. begin() copies the project files (see the rules below) and returns
 * {mode: 'full' | 'off', files, bytes, skipped}; off = the project was over the limits, nothing is left behind.
 */
function createOrigStore({ root, maxFiles = 3000, maxMB = 30 }) {
  const copied = new Set(); // project-relative paths ('/' separators) that have an original copy

  const baseOf = () => {
    const b = String(root() || '');
    return b ? path.resolve(b) : '';
  };
  const dirOf = (base) => path.join(base, DIR);
  const relOf = (rel) => String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');

  function dir() {
    return path.join(baseOf(), DIR);
  }

  function end() {
    copied.clear();
    const base = baseOf();
    if (base) cleanLeftovers(base);
  }

  function begin() {
    copied.clear();
    const base = baseOf();
    const off = { mode: 'off', files: 0, bytes: 0, skipped: 0 };
    if (!base) return off;
    try {
      cleanLeftovers(base);
      const target = dirOf(base);
      fs.mkdirSync(target, { recursive: true });
      const limitBytes = maxMB * 1024 * 1024;
      let files = 0;
      let bytes = 0;
      let skipped = 0;
      let over = false;

      const walk = (src, relDir) => {
        if (over) return;
        let entries = [];
        try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (over) return;
          const rel = relDir ? `${relDir}/${e.name}` : e.name;
          const from = path.join(src, e.name);
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) { skipped += 1; continue; }
            walk(from, rel);
            continue;
          }
          if (!e.isFile()) { skipped += 1; continue; } // links and other special entries are not copied
          const ext = path.extname(e.name).slice(1).toLowerCase();
          if (!EXTS.has(ext) || SECRET_FILE.test(rel) || isTestPath(rel)) { skipped += 1; continue; }
          let size = 0;
          try { size = fs.statSync(from).size; } catch { skipped += 1; continue; }
          if (size > MAX_FILE_BYTES) { skipped += 1; continue; }
          if (files + 1 > maxFiles || bytes + size > limitBytes) { over = true; return; }
          const to = path.join(target, rel);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.copyFileSync(from, to);
          fs.chmodSync(to, 0o444);
          copied.add(rel);
          files += 1;
          bytes += size;
        }
      };
      walk(base, '');

      if (over) {
        cleanLeftovers(base);
        copied.clear();
        return off;
      }
      return { mode: 'full', files, bytes, skipped };
    } catch {
      cleanLeftovers(base);
      copied.clear();
      return off;
    }
  }

  function has(rel) {
    return copied.has(relOf(rel));
  }

  function read(rel) {
    const key = relOf(rel);
    if (!copied.has(key)) return null;
    try {
      return fs.readFileSync(path.join(dirOf(baseOf()), key), 'utf8');
    } catch {
      return null;
    }
  }

  /** Puts the project file back to its original content. A file that has no original (made later) is not touched. */
  function restoreFile(rel) {
    const key = relOf(rel);
    if (!copied.has(key)) return false;
    const base = baseOf();
    try {
      const buf = fs.readFileSync(path.join(dirOf(base), key));
      const to = path.join(base, key);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, buf);
      return true;
    } catch {
      return false;
    }
  }

  return { begin, has, read, restoreFile, end, dir };
}

module.exports = { createOrigStore, cleanLeftovers };
