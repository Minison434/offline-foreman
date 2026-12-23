'use strict';
// Real project files behind the swarm loop: a read-only snapshot of the project for one run (kept in memory, nothing
// is written into the project folder), file operations limited to the project folder, and the project map overview.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { SKIP_DIRS, SECRET_FILE } = require('./workspace');
const { buildMap, saveMap, loadMap, mapFile, overview } = require('./projectmap');

const SKIP_LOWER = new Set([...SKIP_DIRS].map((n) => n.toLowerCase()));
// hidden folders that a test run does not need: not counted as skipped
const PLAIN_HIDDEN = new Set(['.git', '.github', '.localhub', '.vscode', '.idea']);

// Keys for the names of the listed paths: case and Unicode composition do not matter.
const keyOf = (s) => String(s).normalize('NFC').toLowerCase();

// True when p is base itself or lies inside it (both absolute, no links resolved here).
function within(base, p) {
  const r = path.relative(base, p);
  return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
}

// The path as the snapshot knows it: '/' separators, no './' and no empty parts. null for anything it cannot name.
function normRel(rel) {
  if (typeof rel !== 'string') return null;
  const s = rel.replace(/\\/g, '/');
  if (s.startsWith('/') || path.isAbsolute(s) || /^[A-Za-z]:/.test(s)) return null;
  const segs = s.split('/').filter((x) => x !== '' && x !== '.');
  if (!segs.length || segs.includes('..')) return null;
  return segs.join('/');
}

// Walks the project folder in name order. Skipped folders are not entered; links and other non-files are listed, not followed.
function scan(root, o, withCopies) {
  const list = new Map(); // rel -> {kind, size, mtimeMs}
  const dirs = new Set();
  const unreadable = new Set();
  const copies = new Map(); // rel -> text, only the files that are copied
  const skipped = new Set(); // folders left out of the walk that a test run would need (SKIP_DIRS, vendor)
  const st = { truncated: false, stop: false, over: false, count: 0, bytes: 0 };

  const maybeCopy = (full, rel, size) => {
    if (st.over || size > o.maxFileBytes || SECRET_FILE.test(rel)) return;
    if (st.count + 1 > o.maxFiles || st.bytes + size > o.maxBytes) {
      st.over = true;
      return;
    }
    let buf;
    try {
      buf = fs.readFileSync(full);
    } catch {
      return;
    }
    if (buf.length > o.maxFileBytes || buf.includes(0)) return;
    const text = buf.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buf)) return;
    copies.set(rel, text);
    st.count += 1;
    st.bytes += buf.length;
  };

  const walk = (dirAbs, relDir) => {
    if (st.stop) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      unreadable.add(relDir);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (st.stop) return;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      const full = path.join(dirAbs, e.name);
      if (e.isDirectory()) {
        // hidden folders other than the usual tool ones are skipped too: a test run may need them
        if ((SKIP_DIRS.has(e.name) && e.name !== '.git') || e.name === 'vendor' || (e.name.startsWith('.') && !PLAIN_HIDDEN.has(e.name))) skipped.add(rel);
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        dirs.add(rel);
        walk(full, rel);
        continue;
      }
      // a link named like a skipped folder (a copy's linked node_modules) is a skipped folder, not a file
      if (e.isSymbolicLink() && (SKIP_DIRS.has(e.name) || e.name === 'vendor')) {
        skipped.add(rel);
        continue;
      }
      let kind = e.isSymbolicLink() ? 'link' : (e.isFile() ? 'file' : 'other');
      let size = -1;
      let mtimeMs = -1;
      try {
        const s = fs.lstatSync(full);
        size = s.size;
        mtimeMs = s.mtimeMs;
      } catch {
        kind = 'other';
      }
      if (list.size >= o.maxListed) {
        st.truncated = true;
        st.stop = true;
        return;
      }
      list.set(rel, { kind, size, mtimeMs });
      if (withCopies && kind === 'file') maybeCopy(full, rel, size);
    }
  };

  walk(path.resolve(String(root)), '');
  return { list, dirs, unreadable, copies, skipped, truncated: st.truncated };
}

// Text of a file as a hash (sha1 of the utf8 text): the writes of a run are compared by hash. null for no file.
function textHash(text) {
  return typeof text === 'string' ? crypto.createHash('sha1').update(text, 'utf8').digest('hex') : null;
}

function fingerprint(full, e, o) {
  if (e.size <= o.maxFileBytes) {
    try {
      return crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex');
    } catch {
      // fall through to size and mtime
    }
  }
  return `${e.size}:${e.mtimeMs}`;
}

/**
 * createSnapshot(root, opts) -> {read(rel), listChanged(), manifest(), tokens(), release()}
 * read(rel): the copy taken at the start; null only when the file surely did not exist at the start; undefined when unknown.
 */
function createSnapshot(root, {
  maxFiles = 3000, maxBytes = 30 * 1024 * 1024, maxFileBytes = 400 * 1024, maxListed = 20000,
} = {}) {
  const o = { maxFiles, maxBytes, maxFileBytes, maxListed };
  const base = path.resolve(String(root));
  const start = scan(base, o, true);
  const blind = start.unreadable.has('');
  let released = false;

  // Keys of everything the walk knows: files and links, folders (walked, unreadable, or ancestors of listed paths).
  const listKeys = new Set([...start.list.keys()].map(keyOf));
  const unreadableKeys = new Set([...start.unreadable].map(keyOf));
  const folderKeys = new Set([...start.dirs, ...start.unreadable].map(keyOf));
  for (const rel of start.list.keys()) {
    const segs = rel.split('/');
    for (let i = 1; i < segs.length; i += 1) folderKeys.add(keyOf(segs.slice(0, i).join('/')));
  }

  function read(rel) {
    if (released || blind) return undefined;
    const p = normRel(rel);
    if (p === null) return undefined;
    const segs = p.split('/');
    if (segs.some((s) => s.endsWith('.') || s.endsWith(' ') || s.includes(':'))) return undefined;
    // Folders on the way: not read by the snapshot (skipped, hidden, or unknown).
    for (let i = 0; i < segs.length - 1; i += 1) {
      if (SKIP_LOWER.has(segs[i].toLowerCase()) || segs[i].startsWith('.')) return undefined;
    }
    for (let i = 1; i < segs.length; i += 1) {
      const pre = keyOf(segs.slice(0, i).join('/'));
      if (listKeys.has(pre) || unreadableKeys.has(pre)) return undefined;
    }
    if (start.list.has(p)) return start.copies.has(p) ? start.copies.get(p) : undefined;
    const key = keyOf(p);
    if (folderKeys.has(key) || listKeys.has(key)) return undefined;
    if (start.truncated) return undefined;
    return null;
  }

  function listChanged() {
    const now = scan(base, o, false);
    const out = [];
    for (const [rel, e] of start.list) {
      const n = now.list.get(rel);
      if (!n) {
        // a truncated walk does not show every file: a missing file is then not known to be deleted
        if (!now.truncated) out.push({ path: rel, status: 'deleted' });
        continue;
      }
      if (n.kind !== e.kind) {
        out.push({ path: rel, status: 'modified' });
        continue;
      }
      if (start.copies.has(rel)) {
        let same = false;
        try {
          same = fs.readFileSync(path.join(base, rel)).equals(Buffer.from(start.copies.get(rel), 'utf8'));
        } catch {
          same = false;
        }
        if (!same) out.push({ path: rel, status: 'modified' });
        continue;
      }
      if (n.size !== e.size || n.mtimeMs !== e.mtimeMs) out.push({ path: rel, status: 'modified' });
    }
    if (!start.truncated && !now.truncated) {
      for (const rel of now.list.keys()) {
        if (!start.list.has(rel)) out.push({ path: rel, status: 'added' });
      }
    }
    return out;
  }

  function manifest() {
    const now = scan(base, o, false);
    const out = {};
    for (const [rel, e] of now.list) {
      if (e.kind !== 'file') continue;
      out[rel] = fingerprint(path.join(base, rel), e, o);
    }
    return out;
  }

  function tokens() {
    let sum = 0;
    for (const e of start.list.values()) {
      if (e.kind === 'file' && e.size > 0) sum += e.size;
    }
    return Math.floor(sum / 4);
  }

  function release() {
    released = true;
    start.copies.clear();
  }

  /**
   * Writes the state the card started from into [dir] (a new folder): copied files from the copy, the others from the project
   * when their size and mtime did not change since the start; then originals on top (string: write, null: no file).
   * Returns {ok, reason, secret}: ok false when the state cannot be made exactly (reason 'deps' for skipped folders such as
   * node_modules, vendor, .venv; 'other' for truncated, unreadable, links or other non-files, or a limit hit). Files that look
   * like secrets (SECRET_FILE) are neither copied nor written from originals; secret is how many were left out.
   * Nothing is linked, so a test cannot change the project.
   */
  function materialize(dir, originals, { maxBytes = 30 * 1024 * 1024, maxFiles = 3000, maxMs = 20000 } = {}) {
    const fail = (reason) => ({ ok: false, reason, secret: 0 });
    if (released) return fail('other');
    if (start.skipped.size > 0) return fail('deps');
    if (start.truncated || start.unreadable.size > 0) return fail('other');
    const t0 = Date.now();
    const out = path.resolve(String(dir));
    let count = 0;
    let bytes = 0;
    let secret = 0;
    try {
      for (const [rel, e] of start.list) {
        if (SECRET_FILE.test(rel)) {
          secret += 1;
          continue;
        }
        if (e.kind !== 'file') return fail('other');
        count += 1;
        bytes += Math.max(0, e.size);
        if (count > maxFiles || bytes > maxBytes || Date.now() - t0 > maxMs) return fail('other');
        const p = normRel(rel);
        if (p === null) return fail('other');
        const dest = path.join(out, p);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (start.copies.has(rel)) {
          fs.writeFileSync(dest, start.copies.get(rel), 'utf8');
          continue;
        }
        const src = path.join(base, rel);
        const now = fs.lstatSync(src);
        if (!now.isFile() || now.size !== e.size || now.mtimeMs !== e.mtimeMs) return fail('other');
        fs.copyFileSync(src, dest);
      }
      for (const [rel, text] of Object.entries(originals || {})) {
        const p = normRel(rel);
        if (p === null) return fail('other');
        if (SECRET_FILE.test(p)) continue;
        const dest = path.join(out, p);
        if (text === null) {
          fs.rmSync(dest, { force: true });
        } else if (typeof text === 'string') {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, text, 'utf8');
        } else {
          return fail('other');
        }
      }
    } catch {
      return fail('other');
    }
    if (Date.now() - t0 > maxMs) return fail('other');
    return { ok: true, reason: null, secret };
  }

  return { read, listChanged, manifest, tokens, release, materialize };
}

// Full path of rel inside base. Throws when the path or its nearest existing part resolves outside base.
function resolveIn(base, rel) {
  const full = path.resolve(base, String(rel));
  if (!within(base, full)) throw new Error('path is outside the project folder');
  let a = full;
  for (;;) {
    try {
      fs.lstatSync(a);
      break;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
    const up = path.dirname(a);
    if (up === a) break;
    a = up;
  }
  const real = fs.realpathSync(a);
  if (!within(base, real)) throw new Error('path is outside the project folder');
  return full;
}

function isLink(full) {
  try {
    return fs.lstatSync(full).isSymbolicLink();
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw e;
  }
}

/**
 * createFileOps(root) -> {read(rel), write(rel, text), remove(rel)}. Every path must be inside the project folder.
 */
function createFileOps(root) {
  const base = fs.realpathSync(path.resolve(String(root)));
  return {
    read(rel) {
      const full = resolveIn(base, rel);
      try {
        return fs.readFileSync(full, 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
        throw e;
      }
    },
    write(rel, text) {
      const full = resolveIn(base, rel);
      if (isLink(full)) throw new Error('refusing to write through a link');
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(text), 'utf8');
    },
    remove(rel) {
      const full = resolveIn(base, rel);
      if (isLink(full)) throw new Error('refusing to remove a link');
      try {
        fs.unlinkSync(full);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    },
  };
}

// Folder name of a project: 'p' + 16 hex of the sha1 of its real path; 'chat' without a folder.
function projectName(root) {
  const r = String(root || '');
  if (!r) return 'chat';
  let real;
  try {
    real = fs.realpathSync(r);
  } catch {
    real = path.resolve(r);
  }
  return `p${crypto.createHash('sha1').update(real).digest('hex').slice(0, 16)}`;
}

function realOr(p) {
  try {
    return fs.realpathSync(String(p));
  } catch {
    return path.resolve(String(p));
  }
}

/**
 * mapBlock(dataDir, root, budget) -> overview text of the project map ('' on an empty root or any error).
 * The map is saved into dataDir, unless dataDir is inside the project folder.
 */
async function mapBlock(dataDir, root, budget = 2000) {
  try {
    if (!root) return '';
    const file = mapFile(dataDir, projectName(root));
    const prev = loadMap(file);
    const map = await buildMap(root, { prev });
    if (!within(realOr(root), realOr(dataDir))) saveMap(map, file);
    return overview(map, { budget });
  } catch {
    return '';
  }
}

// Self-running test files: a node test file or a python unittest file runs as a plain script, in the project or in a copy.
const NODE_TEST_RE = /(?:require\s*\(\s*|from\s+|import\s+)['"](node:test|node:assert(?:\/strict)?|assert(?:\/strict)?)['"]/;
const PY_MAIN_RE = /unittest\.main\(|__name__\s*==\s*['"]__main__['"]/;

// The command that runs the test file rel with text, or null: jest/pytest-style files would fail or pass for the wrong reason.
function selfRunCommand(rel, text) {
  if (/["\\\r\n]/.test(rel)) return null;
  const ext = path.extname(rel).toLowerCase();
  if (['.js', '.cjs', '.mjs'].includes(ext)) return NODE_TEST_RE.test(text) ? `node "${rel}"` : null;
  if (ext === '.py') return PY_MAIN_RE.test(text) ? `python "${rel}"` : null;
  return null;
}

// Copies made by runTestOnOrig: a folder hub-orig-test-<pid>-<random> in the temp folder with the marker file inside.
const COPY_DIR_RE = /^hub-orig-test-(\d+)-[A-Za-z0-9]{6}$/;
const COPY_MARK = '.hub-orig-test';
const liveCopies = new Set(); // copies of this process that are not removed yet
let exitHooked = false;
let swept = false;

// Removes the copies of this process that are still there (on exit).
function removeLiveCopies() {
  for (const d of liveCopies) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }
  liveCopies.clear();
}

function trackCopy(dir) {
  liveCopies.add(dir);
  if (!exitHooked) {
    exitHooked = true;
    process.on('exit', removeLiveCopies);
  }
}

// True when a process with this pid exists (EPERM counts as existing; an unknown error keeps the copy).
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !e || e.code !== 'ESRCH';
  }
}

/**
 * Removes the copies left by earlier runs of this program in tmpRoot: the name fits hub-orig-test-<pid>-<random>, the folder
 * (not a link) holds the marker file, and the process <pid> is gone. Anything else is left alone. Returns the count removed.
 */
function cleanupStaleCopies(tmpRoot = os.tmpdir()) {
  let names;
  try {
    names = fs.readdirSync(tmpRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const m = COPY_DIR_RE.exec(name);
    if (!m) continue;
    const full = path.join(tmpRoot, name);
    try {
      if (!fs.lstatSync(full).isDirectory()) continue;
      if (!fs.lstatSync(path.join(full, COPY_MARK)).isFile()) continue;
    } catch {
      continue;
    }
    if (pidAlive(Number(m[1]))) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* could not be removed: left as it is */
    }
  }
  return removed;
}

// Text of a project file, or null when it is outside the folder or cannot be read.
function readInside(root, rel) {
  try {
    return fs.readFileSync(resolveIn(root, rel), 'utf8');
  } catch {
    return null;
  }
}

// True when the output says a module is missing by name (not a relative file of the project).
function missingModule(out) {
  if (/ModuleNotFoundError/.test(out)) return true;
  for (const m of out.matchAll(/Cannot find (?:module|package) ['"]([^'"]+)['"]/g)) {
    if (!m[1].startsWith('.') && !m[1].startsWith('/')) return true;
  }
  return false;
}

/** Runs the test file rel in the project, as a plain script. {ran:false} for files that cannot run that way. */
async function runTestFile(workspace, rel) {
  const root = workspace.root();
  const text = root ? readInside(root, rel) : null;
  if (text === null) return { ran: false, output: '' };
  const cmd = selfRunCommand(rel, text);
  if (!cmd) return { ran: false, output: '' };
  return workspace.runUnasked(cmd);
}

/**
 * Runs the test file rel on the state the card started from: a copy of the project (snap.materialize), the current text of
 * the test file on top. {ran:false} when that copy cannot be exact or a dependency is missing. The copy is removed after.
 */
async function runTestOnOrig(workspace, rel, { originals = {}, snap } = {}) {
  if (!swept) {
    swept = true;
    cleanupStaleCopies();
  }
  // reason: 'deps' (a skipped folder such as node_modules), 'secret' (a secret file was left out of the copy), 'other'
  const none = { ran: false, output: '', reason: 'other' };
  if (!workspace.canRun() || !snap || typeof snap.materialize !== 'function') return none;
  const root = workspace.root();
  const text = root ? readInside(root, rel) : null;
  if (text === null) return none;
  const cmd = selfRunCommand(rel, text);
  if (!cmd) return none;
  const p = normRel(rel);
  if (p === null) return none;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `hub-orig-test-${process.pid}-`));
  trackCopy(tmp);
  try {
    fs.writeFileSync(path.join(tmp, COPY_MARK), String(process.pid), 'utf8');
    if (within(realOr(root), realOr(tmp))) return none;
    const mat = snap.materialize(tmp, originals);
    if (!mat || mat.ok !== true) return { ...none, reason: mat && mat.reason === 'deps' ? 'deps' : 'other' };
    const dest = path.join(tmp, p);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text, 'utf8');
    const r = await workspace.runUnasked(cmd, { dir: tmp });
    if (r.ran === false) return { ...r, reason: 'other' };
    if (missingModule(String(r.output || ''))) return none;
    // the copy lacks the secret files: a pass still counts (it ran and was green); a fail on it is not a check of the project
    if (mat.secret > 0) return r.ok === true ? r : { ran: false, output: '', reason: 'secret' };
    return r;
  } finally {
    liveCopies.delete(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The commit HEAD of the git repository at root, read from the files (no command runs). null: no git, or unknown.
// Covers .git/HEAD, the ref file, packed-refs, a .git file (worktree: gitdir:) and its commondir.
function gitHead(root) {
  try {
    const HASH = /^[0-9a-f]{40,64}$/;
    let dir = path.join(String(root), '.git');
    if (!fs.statSync(dir).isDirectory()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dir, 'utf8'));
      if (!m) return null;
      dir = path.resolve(String(root), m[1].trim());
    }
    let refs = dir;
    try {
      refs = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim());
    } catch {
      refs = dir;
    }
    const head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
    if (HASH.test(head)) return head;
    if (!head.startsWith('ref: ')) return null;
    const ref = head.slice(5).trim();
    if (!ref.startsWith('refs/')) return null;
    let text = null;
    try {
      text = fs.readFileSync(path.join(refs, ref), 'utf8').trim();
    } catch {
      text = null;
    }
    if (text === null) {
      const packed = fs.readFileSync(path.join(refs, 'packed-refs'), 'utf8');
      for (const line of packed.split('\n')) {
        const m = /^([0-9a-f]{40,64}) (.+)$/.exec(line.trim());
        if (m && m[2] === ref) text = m[1];
      }
    }
    return text && HASH.test(text) ? text : null;
  } catch {
    return null;
  }
}

module.exports = { createSnapshot, createFileOps, projectName, mapBlock, textHash, runTestFile, runTestOnOrig, selfRunCommand, missingModule, cleanupStaleCopies, gitHead };
