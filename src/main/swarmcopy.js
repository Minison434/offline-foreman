'use strict';
// Swarm copy of the project: the swarm works in a copy made here, and only what is accepted is carried back to the real
// folder. Plain functions with explicit paths: no settings, no engine. Nothing here removes a folder with a recursive
// delete: removal is done by hand (removeTree), so links are unlinked and never followed.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { SKIP_DIRS, SECRET_FILE } = require('./workspace');
const { ensureMirror, pointAt } = require('./swarmmirror');

const LINK_DIRS = ['node_modules', '.venv', 'venv', 'vendor'];
const LINK_LOWER = new Set(LINK_DIRS.map((n) => n.toLowerCase()));
const SKIP_LOWER = new Set([...SKIP_DIRS].map((n) => n.toLowerCase()));
const MARK = '.hub-swarmcopy.json';
const NAME_RE = /^hsc-(\d+)-[0-9a-f]{8}$/;
const GIT = 'git';
const MAX_BUFFER = 256 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const live = new Set(); // ids of the copies opened by this process
let applySeq = 0;

class CopyError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const isEnoent = (e) => !!e && e.code === 'ENOENT';
const rootKey = (realRoot) => sha1(realRoot).slice(0, 16);

// True when p is base itself or lies inside it (both absolute, no links resolved here).
function within(base, p) {
  const r = path.relative(base, p);
  return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
}

// Real path of the nearest existing part of p, with the rest appended as is.
function realpathNearest(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function sameFile(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

function unlinkLink(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p); // junction on Windows
  }
}

// Removes one node without following links. expected = the real path this node must have.
function removeNode(target, expected) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (e) {
    if (isEnoent(e)) return;
    throw e;
  }
  if (st.isSymbolicLink()) {
    unlinkLink(target);
    return;
  }
  if (st.isDirectory()) {
    let real = null;
    try {
      real = fs.realpathSync(target);
    } catch {
      real = null;
    }
    if (real !== expected) {
      // not where it should be: only try to remove it when it is empty, never walk into it
      try {
        fs.rmdirSync(target);
      } catch {
        // left in place
      }
      return;
    }
    for (const name of fs.readdirSync(target)) removeNode(path.join(target, name), path.join(expected, name));
    fs.rmdirSync(target);
    return;
  }
  try {
    fs.unlinkSync(target);
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    fs.chmodSync(target, 0o600);
    fs.unlinkSync(target);
  }
}

// Removes target (strictly inside the folder inside) by hand. Links are unlinked, never entered.
function removeTree(target, inside) {
  const rel = path.relative(inside, target);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('removeTree: target is not inside the folder');
  }
  const realInside = fs.realpathSync(inside);
  removeNode(target, path.join(realInside, rel));
}

// Removes the links listed for a copy (by relative path inside dir).
function unlinkCopyLinks(dir, linked) {
  for (const rel of Array.isArray(linked) ? linked : []) {
    // a copy may have replaced a parent folder with a link outside: such a rel is skipped, never followed
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) continue;
    if (parentStateIn(dir, rel) !== 'ok') continue;
    const p = path.join(dir, rel);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (e) {
      if (isEnoent(e)) continue;
      throw e;
    }
    if (st.isSymbolicLink()) unlinkLink(p);
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function writeMark(slot, mark) {
  fs.writeFileSync(path.join(slot, MARK), JSON.stringify(mark));
}

function readMark(slot) {
  const p = path.join(slot, MARK);
  try {
    if (!fs.lstatSync(p).isFile()) return null;
    const m = JSON.parse(fs.readFileSync(p, 'utf8'));
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
}

// ---- git helpers: async execFile, never a shell, fixed environment ----

function gitEnv() {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  return env;
}

function gitPre(slot) {
  return [
    '-c', 'core.longpaths=true',
    '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${path.join(slot, 'no-hooks')}`,
    '-c', 'core.quotepath=false',
  ];
}

// Resolves with the exit code for normal exits; rejects when git could not run or was killed by the timeout.
function runGit(cwd, args, { slot, timeout, input }) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      GIT,
      [...gitPre(slot), ...args],
      { cwd, env: gitEnv(), timeout: Math.max(1, timeout), maxBuffer: MAX_BUFFER, encoding: 'buffer', windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, out: stdout, err: String(stderr || '') });
        if (typeof err.code === 'number' && !err.killed) {
          return resolve({ code: err.code, out: stdout || Buffer.alloc(0), err: String(stderr || '') });
        }
        reject(err);
      },
    );
    if (input !== undefined) child.stdin.end(input);
  });
}

const splitZ = (buf) => buf.toString('utf8').split('\0').filter((s) => s !== '');

// ---- copy clock and limits ----

function checkClock(clock) {
  if (Date.now() - clock.t0 >= clock.maxMs) {
    throw new CopyError('too_slow', `copy took longer than ${clock.maxMs} ms`);
  }
}

function leftMs(clock) {
  return clock.maxMs - (Date.now() - clock.t0);
}

// Runs a git command for a copy; any failure becomes git_failed.
async function gitStep(S, cwd, args) {
  checkClock(S.clock);
  let r;
  try {
    r = await runGit(cwd, args, { slot: S.slot, timeout: leftMs(S.clock) });
  } catch (e) {
    throw new CopyError('git_failed', `git ${args[0]} failed: ${e.message}`);
  }
  if (r.code !== 0) throw new CopyError('git_failed', `git ${args[0]} failed: ${r.err.trim().slice(0, 300)}`);
  return r.out;
}

// ---- dependency links ----

function linkDir(S, rel) {
  const src = path.join(S.realRoot, rel);
  let st;
  try {
    st = fs.lstatSync(src);
  } catch (e) {
    if (!isEnoent(e)) S.missing.push({ path: rel, reason: 'unreadable' });
    return;
  }
  if (st.isSymbolicLink()) {
    S.missing.push({ path: rel, reason: 'link' });
    return;
  }
  if (!st.isDirectory()) return;
  if (S.deps === 'none') {
    S.missing.push({ path: rel, reason: 'deps' });
    return;
  }
  S.linked.push(rel); // the link is made by syncDeps, to the mirror: never to the owner's folder
}

// ---- dependency mirror ----

const DEPS_REASON = /^deps_(space|time|failed)$/;

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (isEnoent(e) || (e && e.code === 'ENOTDIR')) return null;
    throw e;
  }
}

// Keeps the copy's git from seeing a link made after the snapshot.
function excludeInCopy(copy, rel) {
  if (!copy.git) return;
  const file = path.join(copy.dir, '.git', 'info', 'exclude');
  try {
    if (!fs.readFileSync(file, 'utf8').split('\n').includes(`/${rel}`)) fs.appendFileSync(file, `\n/${rel}\n`);
  } catch {
    // no snapshot yet: snapshotCommit writes the list
  }
}

/**
 * Brings the mirror of the copy's dependency folders up to date, points it at this copy and (re)makes the copy's links
 * to the mirror. copy: {root, dir, dataDir, linked, missing}; linked and missing are changed in place. A folder that
 * could not be mirrored has no link afterwards and is listed in missing as deps_space, deps_time or deps_failed; it is
 * tried again the next time. A folder the copy has made its own is left alone. opts: the settings of ensureMirror.
 * Throws when a link that must go cannot be removed or the mirror cannot be pointed at the copy: nothing may run then.
 */
async function syncDeps(copy, opts = {}) {
  const out = { announce: false, bytes: 0, failed: [], launchers: 0, skipped: [], unreadable: [] };
  const rels = [...new Set([...copy.linked, ...copy.missing.filter((m) => DEPS_REASON.test(m.reason)).map((m) => m.path)])]
    .filter((rel) => {
      if (parentStateIn(copy.dir, rel) === 'link') return false;
      const st = lstatOrNull(path.join(copy.dir, rel));
      return !st || st.isSymbolicLink();
    });
  if (!rels.length) return out;
  const res = await ensureMirror({ ...opts, dataDir: copy.dataDir, realRoot: copy.root, rels });
  const ok = new Map(res.ok.map((x) => [x.rel, x.dir]));
  const failed = new Map(res.failed.map((x) => [x.rel, x]));
  for (const rel of rels) {
    const p = path.join(copy.dir, rel);
    let fail = failed.get(rel) || (ok.has(rel) ? null : { reason: 'failed', detail: 'not mirrored' });
    const st = lstatOrNull(p);
    const want = fail ? null : ok.get(rel);
    const right = Boolean(st && want) && path.resolve(path.dirname(p), fs.readlinkSync(p)) === path.resolve(want);
    if (st && !right) unlinkLink(p);
    if (want && !right) {
      try {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.symlinkSync(want, p, process.platform === 'win32' ? 'junction' : 'dir');
        excludeInCopy(copy, rel);
      } catch (e) {
        fail = { reason: 'failed', detail: e.message };
      }
    }
    const at = copy.linked.indexOf(rel);
    const gone = copy.missing.findIndex((m) => m.path === rel && DEPS_REASON.test(m.reason));
    if (gone >= 0) copy.missing.splice(gone, 1);
    if (fail) {
      if (at >= 0) copy.linked.splice(at, 1);
      const reason = `deps_${fail.reason}`;
      copy.missing.push({ path: rel, reason });
      out.failed.push({ path: rel, reason, detail: String(fail.detail || '') });
    } else if (at < 0) {
      copy.linked.push(rel);
    }
  }
  if (copy.linked.length) pointAt({ dataDir: copy.dataDir, realRoot: copy.root, copyDir: copy.dir });
  out.announce = res.announce;
  out.bytes = res.bytes;
  out.launchers = res.removedLaunchers.length;
  // links that stay in the mirror (a kept interpreter) are named to the owner with the skipped ones
  out.skipped = res.skippedLinks.concat(res.keptLinks.map((p) => ({ path: p, reason: 'kept_link' })));
  // the files that cannot be read are named to the owner, the rest of the folder works
  out.unreadable = res.unreadable || [];
  for (const u of out.unreadable) out.failed.push({ path: u, reason: 'deps_failed', detail: 'the file cannot be read' });
  return out;
}

// Fingerprint of a linked folder: top level (and @scope children) by name, size and mtime.
function stampOf(dir) {
  const lines = [];
  const addDir = (abs, prefix, top) => {
    let names;
    try {
      names = fs.readdirSync(abs);
    } catch {
      return;
    }
    for (const n of names) {
      let st;
      try {
        st = fs.lstatSync(path.join(abs, n));
      } catch {
        continue;
      }
      lines.push(`${prefix}${n}:${st.size}:${st.mtimeMs}`);
      if (top && n.startsWith('@') && st.isDirectory()) addDir(path.join(abs, n), `${n}/`, false);
    }
  };
  addDir(dir, '', true);
  try {
    const lk = fs.lstatSync(path.join(dir, '.package-lock.json'));
    lines.push(`lock:${lk.size}:${lk.mtimeMs}`);
  } catch {
    // no lock file
  }
  return sha1(lines.sort().join('\n'));
}

// ---- copying ----

// State of a parent folder of rel inside the project: 'ok' | 'skip' (missing) | 'link' | 'unreadable'.
function parentCheck(S, rel) {
  const segs = rel.split('/');
  let cur = S.realRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let res = S.parents.get(cur);
    if (res === undefined) {
      try {
        const st = fs.lstatSync(cur);
        res = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'ok' : 'unreadable';
      } catch (e) {
        res = isEnoent(e) ? 'skip' : 'unreadable';
      }
      S.parents.set(cur, res);
    }
    if (res !== 'ok') return res;
  }
  return 'ok';
}

async function copyOne(S, rel) {
  if (rel.includes('\uFFFD')) {
    S.missing.push({ path: rel, reason: 'bad_name' });
    return;
  }
  const pc = parentCheck(S, rel);
  if (pc === 'skip') return;
  if (pc !== 'ok') {
    S.missing.push({ path: rel, reason: pc });
    return;
  }
  if (SECRET_FILE.test(rel)) {
    S.missing.push({ path: rel, reason: 'secret' });
    return;
  }
  const full = path.join(S.realRoot, rel);
  let st;
  try {
    st = fs.lstatSync(full);
  } catch (e) {
    if (isEnoent(e)) return; // tracked by git but gone from disk
    S.missing.push({ path: rel, reason: 'unreadable' });
    return;
  }
  if (st.isSymbolicLink()) {
    S.missing.push({ path: rel, reason: 'link' });
    return;
  }
  if (!st.isFile()) {
    S.missing.push({ path: rel, reason: 'special' });
    return;
  }
  if (S.count + 1 > S.maxFiles) throw new CopyError('too_many_files', `more than ${S.maxFiles} files in the project`);
  if (S.bytes + st.size > S.maxBytes) throw new CopyError('too_big', `the project is bigger than ${S.maxBytes} bytes`);
  checkClock(S.clock);
  let buf;
  try {
    buf = fs.readFileSync(full);
  } catch {
    S.missing.push({ path: rel, reason: 'unreadable' });
    return;
  }
  const dest = path.join(S.dir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  fs.chmodSync(dest, (st.mode & 0o777) | 0o200);
  S.files[rel] = sha256(buf);
  S.count += 1;
  S.bytes += buf.length;
  // Sync file ops (async per file was 40x slower); yield now and then so the event loop keeps running.
  if (S.count % 100 === 0) await new Promise((r) => setImmediate(r));
}

// A venv folder: it holds a pyvenv.cfg file (a real file, not a link).
function isVenvFolder(dir) {
  try {
    return fs.lstatSync(path.join(dir, 'pyvenv.cfg')).isFile();
  } catch {
    return false;
  }
}

// Walks a folder of the project without git rules: links are listed, SKIP_DIRS skipped, LINK_DIRS linked.
async function walkDir(S, relDir) {
  const full = relDir ? path.join(S.realRoot, relDir) : S.realRoot;
  const dest = relDir ? path.join(S.dir, relDir) : S.dir;
  let ents;
  try {
    ents = fs.readdirSync(full, { withFileTypes: true });
  } catch {
    if (!relDir) throw new CopyError('io', 'project folder cannot be read');
    S.missing.push({ path: relDir, reason: 'unreadable' });
    return;
  }
  fs.mkdirSync(dest, { recursive: true });
  ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of ents) {
    const name = e.name;
    const rel = relDir ? `${relDir}/${name}` : name;
    if (name.toLowerCase() === '.git') continue;
    if (e.isSymbolicLink()) {
      S.missing.push({ path: rel, reason: 'link' });
      continue;
    }
    if (e.isDirectory()) {
      const low = name.toLowerCase();
      if (LINK_LOWER.has(low)) {
        linkDir(S, rel);
        continue;
      }
      if (SKIP_LOWER.has(low)) continue;
      if (rel.includes('\uFFFD')) {
        S.missing.push({ path: rel, reason: 'bad_name' });
        continue;
      }
      await walkDir(S, rel);
      continue;
    }
    await copyOne(S, rel);
  }
}

// One entry from the git lists: a folder (submodule, nested repository) is walked, a file is copied.
async function entryProcess(S, p) {
  if (p.includes('\uFFFD')) {
    S.missing.push({ path: p, reason: 'bad_name' });
    return;
  }
  const pc = parentCheck(S, p);
  if (pc === 'skip') return;
  if (pc !== 'ok') {
    S.missing.push({ path: p, reason: pc });
    return;
  }
  let st;
  try {
    st = fs.lstatSync(path.join(S.realRoot, p));
  } catch (e) {
    if (isEnoent(e)) return;
    S.missing.push({ path: p, reason: 'unreadable' });
    return;
  }
  if (st.isDirectory()) {
    await walkDir(S, p);
    return;
  }
  await copyOne(S, p);
}

// Git-mode lists: links the dependency folders, copies tracked and untracked, puts ignored ones in missing.
async function processGit(S, L) {
  const trackedDirs = new Set();
  for (const p of L.tracked) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) trackedDirs.add(segs.slice(0, i).join('/'));
  }
  const cand = new Set();
  for (const e of [...L.untracked, ...L.ignored]) {
    const isDir = e.endsWith('/');
    const segs = (isDir ? e.slice(0, -1) : e).split('/');
    for (let i = 1; i <= segs.length; i++) {
      if (i === segs.length && !isDir) break;
      const d = segs.slice(0, i).join('/');
      if (LINK_LOWER.has(segs[i - 1].toLowerCase()) && !trackedDirs.has(d)) cand.add(d);
    }
  }
  // only the topmost dependency folders count
  const sorted = [...cand].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
  const tops = [];
  for (const d of sorted) {
    if (!tops.some((t) => d.startsWith(`${t}/`))) tops.push(d);
  }
  const isUnder = (p) => tops.some((d) => p === d || p.startsWith(`${d}/`));
  for (const d of tops) linkDir(S, d);
  for (const e of L.ignored) {
    const p = e.endsWith('/') ? e.slice(0, -1) : e;
    if (isUnder(p)) continue;
    S.missing.push({ path: p, reason: SECRET_FILE.test(p) ? 'secret' : 'ignored' });
  }
  const seen = new Set();
  for (const e of [...L.tracked, ...L.untracked]) {
    const p = e.endsWith('/') ? e.slice(0, -1) : e;
    if (!p || seen.has(p) || isUnder(p)) continue;
    seen.add(p);
    await entryProcess(S, p);
  }
}

// An extra file from opts.include: copied even when git ignores it (never a secret by name). Only a plain file inside
// the project: no dependency folder, no .git, no link among its parents. A missing file is skipped.
async function includeOne(S, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return;
  const segs = rel.split('/');
  if (segs.some((g) => g === '' || g === '.' || g === '..' || g.toLowerCase() === '.git' || LINK_LOWER.has(g.toLowerCase()))) return;
  if (S.linked.some((l) => rel === l || rel.startsWith(`${l}/`))) return;
  if (Object.prototype.hasOwnProperty.call(S.files, rel)) return;
  S.missing = S.missing.filter((m) => m.path !== rel);
  await copyOne(S, rel);
}

function createMarkFor(slot, realRoot, id, git) {
  return { id, pid: process.pid, root: realRoot, createdAt: Date.now(), linked: [], git };
}

// Undoes a half-made copy: links, folder.
function cleanupFailed(st) {
  if (!st.slot) return;
  try {
    if (st.S) unlinkCopyLinks(st.S.dir, st.S.linked);
  } catch {
    // keep going
  }
  try {
    removeTree(st.slot, path.dirname(st.slot));
  } catch {
    // left for cleanupCopies
  }
  live.delete(st.id);
}

// Text of a file in the owner's git folder (the common one for a linked worktree), '' when there is none.
function ownerGitText(gitCommon, rel) {
  try {
    return fs.readFileSync(path.join(gitCommon, rel), 'utf8');
  } catch {
    return '';
  }
}

// The copy's index and HEAD hold the owner's working state (bytes as they are, no filters), not the owner's HEAD.
// So checkout, reset and stash inside the copy cannot lose the owner's uncommitted work. Only the copy's own .git is written.
async function snapshotCommit(S, dir, realRoot, headSha) {
  const gitDir = path.join(dir, '.git');
  const common = (await gitStep(S, realRoot, ['rev-parse', '--git-common-dir'])).toString('utf8').replace(/\r?\n$/, '');
  const gitCommon = path.resolve(realRoot, common);
  const attrs = ownerGitText(gitCommon, 'info/attributes');
  const attrText = (attrs && !attrs.endsWith('\n') ? `${attrs}\n` : attrs) + '* -text -eol -filter -ident -working-tree-encoding\n';
  fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), attrText);
  for (const key of ['core.autocrlf', 'core.eol']) {
    const r = await runGit(realRoot, ['config', '--local', '--get', key], { slot: S.slot, timeout: leftMs(S.clock) });
    if (r.code === 0) {
      await gitStep(S, dir, ['config', '--local', key, r.out.toString('utf8').trim()]);
    }
  }
  const excl = ownerGitText(gitCommon, 'info/exclude');
  const linkLines = S.linked.map((l) => `/${l}`).join('\n');
  const exclText = `\n${[excl, linkLines].filter((s) => s !== '').join('\n')}\n`;
  fs.appendFileSync(path.join(gitDir, 'info', 'exclude'), exclText);
  await gitStep(S, dir, ['read-tree', '--empty']);
  const names = Object.keys(S.files);
  if (names.length > 0) {
    checkClock(S.clock);
    let r;
    try {
      r = await runGit(dir, ['update-index', '--add', '-z', '--stdin'], {
        slot: S.slot,
        timeout: leftMs(S.clock),
        input: Buffer.from(`${names.join('\0')}\0`, 'utf8'),
      });
    } catch (e) {
      throw new CopyError('git_failed', `git update-index failed: ${e.message}`);
    }
    if (r.code !== 0) throw new CopyError('git_failed', `git update-index failed: ${r.err.trim().slice(0, 300)}`);
  }
  await gitStep(S, dir, [
    '-c', 'user.name=hub', '-c', 'user.email=hub@localhost', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0',
    'commit', '-q', '--no-verify', '--allow-empty', '-m', "hub: owner's working state",
  ]);
  const snap = (await gitStep(S, dir, ['rev-parse', 'HEAD'])).toString('utf8').trim();
  if (!/^[0-9a-f]{40,64}$/.test(snap)) throw new CopyError('git_failed', 'git returned no snapshot id');
  // the clone has a local branch at the owner's HEAD: a checkout of it must give the working state too
  const branches = (await gitStep(S, dir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).toString('utf8');
  for (const ref of branches.split('\n').filter(Boolean)) await gitStep(S, dir, ['update-ref', ref, snap]);
  return snap;
}

async function openCopyInner(opts, st) {
  const { root, dataDir, deps = 'link' } = opts;
  const include = Array.isArray(opts.include) ? opts.include : [];
  const maxFiles = opts.maxFiles === undefined ? 20000 : opts.maxFiles;
  const maxBytes = opts.maxBytes === undefined ? 300 * 1024 * 1024 : opts.maxBytes;
  const maxMs = opts.maxMs === undefined ? 60000 : opts.maxMs;
  const clock = { t0: Date.now(), maxMs };

  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
    if (!fs.statSync(realRoot).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new CopyError('no_root', `project folder not found: ${root}`);
  }
  if (typeof dataDir !== 'string' || !dataDir) throw new CopyError('io', 'data folder is not set');
  if (deps !== 'link' && deps !== 'none') throw new CopyError('io', `unknown deps mode: ${deps}`);
  const dataAbs = path.resolve(dataDir);
  const rd = realpathNearest(dataAbs);
  if (within(realRoot, rd) || within(rd, realRoot)) {
    throw new CopyError('data_inside_project', 'the data folder must be outside the project folder');
  }
  checkClock(clock);

  // git mode only when the project has .git and at least one commit
  let sha = null;
  if (fs.existsSync(path.join(realRoot, '.git'))) {
    checkClock(clock);
    let r;
    try {
      r = await runGit(realRoot, ['rev-parse', '-q', '--verify', 'HEAD'], { slot: dataAbs, timeout: leftMs(clock) });
    } catch (e) {
      throw new CopyError('git_failed', `git rev-parse failed: ${e.message}`);
    }
    if (r.code === 0) {
      const v = r.out.toString('utf8').trim();
      if (!/^[0-9a-f]{40,64}$/.test(v)) throw new CopyError('git_failed', 'git returned no commit id');
      sha = v;
    } else if (r.code !== 1) {
      throw new CopyError('git_failed', `git rev-parse failed: ${r.err.trim().slice(0, 300)}`);
    }
  }
  const gitOn = sha !== null;
  const gitResult = gitOn ? 'clone' : null;
  let snapshot = null;

  const id = `hsc-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const wdir = path.join(dataAbs, 'w');
  fs.mkdirSync(wdir, { recursive: true });
  const slot = path.join(wdir, id);
  fs.mkdirSync(slot);
  st.slot = slot;
  st.id = id;
  live.add(id);
  const dir = path.join(slot, 't');
  const mark = createMarkFor(slot, realRoot, id, gitResult);
  writeMark(slot, mark);

  const S = {
    realRoot, dir, slot, deps, maxFiles, maxBytes, clock,
    files: {}, missing: [], linked: [], bytes: 0, count: 0, parents: new Map(),
  };
  st.S = S;

  if (gitOn) {
    await gitStep(S, slot, ['clone', '--shared', '--no-checkout', realRoot, dir]);
    await gitStep(S, dir, ['remote', 'remove', 'origin']);
    await gitStep(S, dir, ['update-ref', '--no-deref', 'HEAD', sha]);
    const tracked = splitZ(await gitStep(S, realRoot, ['ls-files', '-z', '-c']));
    const untracked = splitZ(await gitStep(S, realRoot, ['ls-files', '-z', '-o', '--exclude-standard']));
    const ignored = splitZ(await gitStep(S, realRoot, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory']));
    await processGit(S, { tracked, untracked, ignored });
  } else {
    fs.mkdirSync(dir, { recursive: true });
    await walkDir(S, '');
  }
  for (const rel of include) await includeOne(S, rel);
  // the mirror has its own time limit: it does not count in the limit of the copy
  const t1 = Date.now();
  const depsSync = await syncDeps(
    { root: realRoot, dir, dataDir: dataAbs, linked: S.linked, missing: S.missing },
    { signal: opts.signal, ...opts.mirror },
  );
  clock.t0 += Date.now() - t1;
  if (gitOn) snapshot = await snapshotCommit(S, dir, realRoot, sha);

  mark.linked = S.linked.slice();
  mark.git = gitResult;
  writeMark(slot, mark);

  const depsStamp = {};
  for (const rel of S.linked) depsStamp[rel] = stampOf(path.join(realRoot, rel));
  // links of the dependency folders that the mirror did not make again
  const warnings = depsSync.skipped.map((x) => ({ path: x.path, reason: x.reason }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    ok: true,
    copy: {
      id,
      slot,
      dir,
      root: realRoot,
      dataDir: dataAbs,
      git: gitResult,
      head: sha,
      snapshot,
      files: S.files,
      linked: S.linked,
      missing: S.missing,
      warnings,
      depsStamp,
      depsSync,
      bytes: S.bytes,
      ms: Date.now() - clock.t0,
    },
  };
}

// Makes a copy of the project in <dataDir>/w/<id>/t. Never throws: a refusal comes back as {ok:false, reason, message}.
async function openCopy(opts = {}) {
  const st = { slot: null, id: null, S: null };
  try {
    return await openCopyInner(opts || {}, st);
  } catch (e) {
    try {
      cleanupFailed(st);
    } catch {
      // nothing more to do here
    }
    if (e instanceof CopyError) return { ok: false, reason: e.reason, message: e.message };
    return { ok: false, reason: 'io', message: `copy failed: ${e && e.message ? e.message : e}` };
  }
}

// Removes the copy: links first, then the folder. Never follows a link.
function closeCopy(copy) {
  try {
    unlinkCopyLinks(copy.dir, copy.linked);
    removeTree(copy.slot, path.join(copy.dataDir, 'w'));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    live.delete(copy.id);
  }
}

// ---- changes ----

// Relative path inside base, parent folders only: 'ok' | 'missing' | 'link'.
function parentStateIn(base, rel) {
  const segs = rel.split('/');
  let cur = base;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      return isEnoent(e) ? 'missing' : 'link';
    }
    if (!st.isDirectory()) return 'link';
  }
  return 'ok';
}

// How rel is named under base: 'exact', 'case' (only a name that differs in case is there) or 'none'.
// cache (Map folder -> names) is for a caller that asks about many files while nothing changes.
function nameState(base, rel, cache) {
  let dir = base;
  for (const seg of rel.split('/')) {
    let names = cache && cache.get(dir);
    if (!names) {
      try {
        const list = fs.readdirSync(dir);
        names = { exact: new Set(list), lower: new Set(list.map((n) => n.toLowerCase())) };
      } catch {
        return 'none';
      }
      if (cache) cache.set(dir, names);
    }
    if (!names.exact.has(seg)) return names.lower.has(seg.toLowerCase()) ? 'case' : 'none';
    dir = path.join(dir, seg);
  }
  return 'exact';
}

// Removes the folders above rel (inside root) that are empty, deepest first; keep(folder) stops the climb.
function pruneEmptyParents(root, rel, keep = () => false) {
  for (let d = path.posix.dirname(rel); d !== '.' && !keep(d); d = path.posix.dirname(d)) {
    try {
      fs.rmdirSync(path.join(root, d));
    } catch {
      return; // not empty or gone
    }
  }
}

function readCopyBuf(dir, rel) {
  const full = path.join(dir, rel);
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile()) return null;
    return fs.readFileSync(full);
  } catch {
    return null;
  }
}

// What the project has at rel: exists, and the bytes when it is a regular file.
// Only ENOENT/ENOTDIR mean "no file". Any other error (busy, denied) means the file exists but cannot be read: buf null.
function ownerBuf(root, rel) {
  const full = path.join(root, rel);
  let st;
  try {
    st = fs.lstatSync(full);
  } catch (e) {
    if (isEnoent(e) || (e && e.code === 'ENOTDIR')) return { exists: false, buf: null, code: null };
    return { exists: true, buf: null, code: e && e.code };
  }
  if (!st.isFile()) return { exists: true, buf: null, code: null };
  try {
    return { exists: true, buf: fs.readFileSync(full), code: null };
  } catch (e) {
    return { exists: true, buf: null, code: e && e.code };
  }
}

// ownerBuf, but a file that is busy or denied is read again after the RETRY_MS pauses.
async function ownerBufWait(root, rel) {
  let r = ownerBuf(root, rel);
  for (let i = 0; r.exists && !r.buf && isBusy({ code: r.code }) && i < RETRY_MS.length; i++) {
    await sleep(RETRY_MS[i]);
    r = ownerBuf(root, rel);
  }
  return r;
}

// Refusal reason for writing to rel in the project, or null when it may be touched.
function checkOwner(root, rel, skipCase) {
  const segs = rel.split('/');
  if (!rel || segs.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')) return 'unsafe';
  if (SECRET_FILE.test(rel)) return 'secret';
  const ps = parentStateIn(root, rel);
  if (ps === 'link') return 'link';
  let st = null;
  try {
    st = fs.lstatSync(path.join(root, rel));
  } catch (e) {
    if (!isEnoent(e)) return 'link';
  }
  if (st && (st.isSymbolicLink() || !st.isFile())) return 'link';
  if (!skipCase) {
    let dir = root;
    for (const seg of segs) {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        break;
      }
      if (!names.includes(seg)) {
        if (names.some((n) => n.toLowerCase() === seg.toLowerCase())) return 'case';
        break;
      }
      dir = path.join(dir, seg);
    }
  }
  return null;
}

function conflict(reason, owner, swarm) {
  return { action: 'conflict', reason, owner: owner || null, swarm: swarm || null };
}

// Decision for one operation against the project as it is now.
function decide(copy, op, { skipCase = false, allowDeletes = false, cur: preCur = null } = {}) {
  const swarmBuf = op.kind === 'deleted' ? null : readCopyBuf(copy.dir, op.rel);
  const nw = swarmBuf ? sha256(swarmBuf) : null;
  const bad = checkOwner(copy.root, op.rel, skipCase);
  if (bad) return conflict(bad, null, swarmBuf);
  if (op.kind !== 'deleted' && !swarmBuf) return conflict('unreadable', null, null);
  const cur = preCur || ownerBuf(copy.root, op.rel);
  if (cur.exists && !cur.buf) return conflict('unreadable', null, swarmBuf);
  const curSha = cur.buf ? sha256(cur.buf) : null;
  if (op.kind === 'modified') {
    if (curSha !== null && curSha === nw) return { action: 'same', nw };
    if (curSha !== null && curSha === op.base) return { action: 'write', nw };
    if (!cur.exists) return conflict('deleted_by_owner', null, swarmBuf);
    return conflict('changed', cur.buf, swarmBuf);
  }
  if (op.kind === 'added') {
    if (!cur.exists) return { action: 'write', nw };
    if (curSha !== null && curSha === nw) return { action: 'same', nw };
    return conflict('exists', cur.buf, swarmBuf);
  }
  // deleted
  if (!cur.exists) return { action: 'same', nw: null };
  if (curSha !== null && curSha === op.base) return { action: allowDeletes ? 'delete' : 'pending', nw: null };
  return conflict('changed', cur.buf, null);
}

// A file of the copy that another program holds: retried, then an error that names it (nothing is written by then).
async function readHeld(rel, fn) {
  try {
    return await withRetry(fn);
  } catch (e) {
    if (!isBusy(e)) throw e;
    const msg = `cannot read ${rel} of the swarm copy (${e.code}): another program holds it; close it and try again`;
    throw Object.assign(new Error(msg), { code: e.code, rel });
  }
}

async function listChanges(copy) {
  const res = { added: [], modified: [], deleted: [], skipped: [] };
  const missingPaths = new Set(copy.missing.map((m) => m.path));
  const linkedSet = new Set(copy.linked);

  const names = new Map();
  for (const rel of Object.keys(copy.files).sort()) {
    const full = path.join(copy.dir, rel);
    const ps = parentStateIn(copy.dir, rel);
    if (ps === 'link') {
      res.skipped.push({ path: rel, reason: 'link' });
      continue;
    }
    if (ps === 'missing') {
      res.deleted.push(rel);
      continue;
    }
    let st;
    try {
      st = await readHeld(rel, () => fs.lstatSync(full));
    } catch (e) {
      if (isEnoent(e)) {
        res.deleted.push(rel);
        continue;
      }
      throw e;
    }
    // a file system that ignores case finds the new name under the old one
    if (nameState(copy.dir, rel, names) === 'case') {
      res.deleted.push(rel);
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      res.skipped.push({ path: rel, reason: 'link' });
      continue;
    }
    if (sha256(await readHeld(rel, () => fs.readFileSync(full))) !== copy.files[rel]) res.modified.push(rel);
  }

  // every folder that has a copied file under it
  const fileDirs = new Set();
  for (const p of Object.keys(copy.files)) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) fileDirs.add(segs.slice(0, i).join('/'));
  }
  const found = [];
  const walk = (abs, relDir) => {
    let ents;
    try {
      ents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const name = e.name;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (name.toLowerCase() === '.git') continue;
      // engine service files at the copy root are not the swarm's work
      if (!relDir && name.startsWith('.hub-') && !fileDirs.has(rel) && !Object.prototype.hasOwnProperty.call(copy.files, rel)) continue;
      if (e.isSymbolicLink()) {
        if (!linkedSet.has(rel)) res.skipped.push({ path: rel, reason: 'link' });
        continue;
      }
      if (e.isDirectory()) {
        const low = name.toLowerCase();
        if (linkedSet.has(rel)) continue;
        // a venv made by the swarm (pyvenv.cfg, any name) with no copied file under it: one record, not walked
        if (!fileDirs.has(rel) && isVenvFolder(path.join(abs, name))) {
          res.skipped.push({ path: `${rel}/`, reason: 'venv' });
          continue;
        }
        if (SKIP_LOWER.has(low) || LINK_LOWER.has(low)) {
          if (!fileDirs.has(rel)) {
            // __pycache__ is skipped without a record, other skipped folders are listed
            if (low !== '__pycache__') res.skipped.push({ path: `${rel}/`, reason: 'skip_dir' });
            continue;
          }
        }
        walk(path.join(abs, name), rel);
        continue;
      }
      if (!e.isFile()) {
        res.skipped.push({ path: rel, reason: 'special' });
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(copy.files, rel)) continue;
      if (SECRET_FILE.test(rel)) {
        res.skipped.push({ path: rel, reason: 'secret' });
        continue;
      }
      if (missingPaths.has(rel)) {
        res.skipped.push({ path: rel, reason: 'was_missing' });
        continue;
      }
      found.push(rel);
    }
  };
  walk(copy.dir, '');

  let ignored = new Set();
  if (copy.git && found.length) {
    const r = await runGit(copy.dir, ['check-ignore', '-z', '--stdin'], {
      slot: copy.slot,
      timeout: 60000,
      input: `${found.join('\0')}\0`,
    });
    if (r.code === 0) {
      for (const p of splitZ(r.out)) ignored.add(p);
    } else if (r.code !== 1) {
      throw new Error(`git check-ignore failed: ${r.err.trim().slice(0, 300)}`);
    }
  }
  for (const rel of found) {
    if (ignored.has(rel)) res.skipped.push({ path: rel, reason: 'ignored' });
    else res.added.push(rel);
  }
  res.added.sort();
  res.modified.sort();
  res.deleted.sort();
  res.skipped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return res;
}

// ---- apply ----

function makeApplyId() {
  applySeq = (applySeq + 1) % 10000;
  return `${String(Date.now()).padStart(15, '0')}-${String(applySeq).padStart(4, '0')}-${crypto.randomBytes(2).toString('hex')}`;
}

// Writes and syncs a file to disk before returning (the journal and its backups must survive a crash).
function writeSynced(file, data, flag = 'w') {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const fd = fs.openSync(file, flag);
  try {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Folder entry sync; not possible on Windows, so a failure here is ignored.
function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // not supported here
  }
}

// Temp file next to the target, synced, renamed over the target, folder synced. Used for every journal record.
async function writeFileDurable(file, data) {
  const tmp = path.join(path.dirname(file), `.jtmp-${crypto.randomBytes(4).toString('hex')}`);
  try {
    writeSynced(tmp, data, 'wx');
    await withRetry(() => fs.renameSync(tmp, file));
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp file already gone
    }
    throw e;
  }
  fsyncDir(path.dirname(file));
}

// The marks of the journals that may be unfinished: <dataDir>/backup/pending/<project key>.<apply id>. A mark is on disk
// before its journal says 'applying' or 'undoing' and goes only after the journal says something else, so a recovery
// that reads the marked journals alone misses nothing. pending/.complete: the one full walk of an older install is done.
const PENDING = 'pending';
const WALKED = '.complete';
const UNFINISHED_STATES = new Set(['applying', 'undoing']);

function markPending(bBase, key, name) {
  const dir = path.join(bBase, PENDING);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    fsyncDir(bBase);
  }
  writeSynced(path.join(dir, `${key}.${name}`), '', 'a');
  fsyncDir(dir);
}

function unmarkPending(bBase, key, name) {
  try {
    fs.unlinkSync(path.join(bBase, PENDING, `${key}.${name}`));
  } catch {
    // no mark, or it stays: the next recovery looks at the journal and takes it away
  }
}

// The only way a journal is written (the caller holds the project lock). jfile = <backup>/<key>/<apply id>/journal.json
async function writeJournal(jfile, journal) {
  const folder = path.dirname(jfile);
  const name = path.basename(folder);
  const key = path.basename(path.dirname(folder));
  const bBase = path.dirname(path.dirname(folder));
  const open = UNFINISHED_STATES.has(journal.state);
  if (open) markPending(bBase, key, name);
  await writeFileDurable(jfile, JSON.stringify(journal, null, 1));
  if (!open) unmarkPending(bBase, key, name);
}

// A file that another program holds (Windows) or that is denied for a moment: these codes are retried.
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_MS = [50, 100, 200, 400, 800, 1600];
const isBusy = (e) => !!e && BUSY_CODES.has(e.code);

// Runs fn; on a busy code waits RETRY_MS[i] and tries again. Throws the last error when the pauses are used up.
async function withRetry(fn) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (!isBusy(e) || i >= RETRY_MS.length) throw e;
      await sleep(RETRY_MS[i]);
    }
  }
}

// Writes through a temp file in the same folder, keeps the mode of an existing file.
// newMode is used when there is no file yet (a removed or renamed one gets its old mode back).
async function writeAtomic(full, buf, newMode = null) {
  let mode = newMode;
  try {
    const st = fs.lstatSync(full);
    if (st.isFile()) mode = st.mode & 0o7777;
  } catch {
    // new file
  }
  const tmp = path.join(path.dirname(full), `.hsc-tmp-${crypto.randomBytes(4).toString('hex')}`);
  try {
    writeSynced(tmp, buf, 'wx');
    if (mode !== null) fs.chmodSync(tmp, mode);
    await withRetry(() => fs.renameSync(tmp, full));
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp file already gone
    }
    throw e;
  }
  fsyncDir(path.dirname(full));
}

// Makes `full` without ever replacing what is there: a synced temp file, then a hard link (EEXIST: the name is taken).
// A file system without hard links (FAT, exFAT) gets an exclusive copy. False: the name is taken, nothing was written.
async function createNew(full, buf, mode = null) {
  const tmp = path.join(path.dirname(full), `.hsc-tmp-${crypto.randomBytes(4).toString('hex')}`);
  try {
    writeSynced(tmp, buf, 'wx');
    if (mode !== null) fs.chmodSync(tmp, mode);
    await withRetry(() => {
      try {
        fs.linkSync(tmp, full);
      } catch (e) {
        if (e.code === 'EEXIST') throw e;
        fs.copyFileSync(tmp, full, fs.constants.COPYFILE_EXCL);
      }
    });
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // never made
    }
  }
  // Windows: removing a read-only temp name may clear the flag of the file it shares with `full`
  if (mode !== null && !(mode & 0o200)) {
    try {
      fs.chmodSync(full, mode);
    } catch {
      // the bytes are in place
    }
  }
  fsyncDir(path.dirname(full));
  return true;
}

const ASIDE_NAME = 'прежняя версия';

// Puts an earlier version back at rel and never writes over a file that is there.
// Name free, or taken by these very bytes: null. Taken by anything else: that file is left alone, the earlier version
// goes next to it (an equal one already there is reused) and {path: rel, as} is returned.
async function putNoClobber(root, rel, buf, mode) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const holds = async (r) => {
    const c = await ownerBufWait(root, r);
    return !!c.buf && c.buf.equals(buf);
  };
  if ((await createNew(full, buf, mode)) || (await holds(rel))) return null;
  const ext = path.posix.extname(rel);
  const stem = rel.slice(0, rel.length - ext.length);
  for (let n = 1; n <= 100; n++) {
    const as = `${stem} (${ASIDE_NAME})${n > 1 ? ` (${n})` : ''}${ext}`;
    if ((await createNew(path.join(root, as), buf, mode)) || (await holds(as))) return { path: rel, as };
  }
  throw new Error(`no free name to keep the earlier version of ${rel}`);
}

async function removeFile(full) {
  await withRetry(() => fs.unlinkSync(full));
  fsyncDir(path.dirname(full));
}

// Decision for a planned item; a new name of a case-only rename waits for the old name to be gone.
function decideItem(copy, it, allowDeletes, skipCase, cur) {
  if (it.kind === 'pairNew' && !it.partner.oldOk) {
    return conflict('case', ownerBuf(copy.root, it.op.rel).buf, readCopyBuf(copy.dir, it.op.rel));
  }
  return decide(copy, it.op, { skipCase, allowDeletes, cur });
}

// The owner's file for a write path: a file that stays busy stops the whole apply.
async function ownerBufSure(root, rel) {
  const r = await ownerBufWait(root, rel);
  if (r.exists && !r.buf && isBusy({ code: r.code })) {
    throw Object.assign(new Error(`${r.code}: ${rel} is busy`), { code: r.code });
  }
  return r;
}

function sortDeepFirst(list) {
  return list.slice().sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
}

// Applies the swarm's changes under the project lock. A busy project is refused with error 'busy' and nothing is written.
async function applyChanges(copy, opts = {}) {
  const waitMs = opts.lockWaitMs === undefined ? 10000 : opts.lockWaitMs;
  const lock = await acquireLock(copy.dataDir, copy.root, waitMs);
  if (!lock) {
    return {
      ok: false, applyId: null, written: [], deleted: [], same: [], pendingDeletes: [],
      conflicts: [], skipped: [], error: 'busy', restored: [], stuck: [], saved: [], locked: null, recovered: [],
    };
  }
  try {
    // what a dead process left unfinished goes back before this carry plans anything
    const recovered = await recoverProjectLocked(copy.dataDir, copy.root);
    try {
      return { ...(await applyChangesLocked(copy, opts)), recovered };
    } catch (e) {
      e.recovered = recovered; // the owner is told what went back even when the carry throws
      throw e;
    }
  } finally {
    releaseLock(lock);
  }
}

async function applyChangesLocked(copy, opts = {}) {
  const allowDeletes = !!opts.allowDeletes;
  const onBeforeWrite = opts.onBeforeWrite;
  const only = Array.isArray(opts.only) ? new Set(opts.only) : null;
  const res = {
    ok: true, applyId: null, written: [], deleted: [], same: [], pendingDeletes: [],
    conflicts: [], skipped: [], error: null, restored: [], stuck: [], saved: [], locked: null,
  };
  let ch;
  try {
    ch = await listChanges(copy);
  } catch (e) {
    if (!isBusy(e) || !e.rel) throw e;
    // nothing is planned or written yet: the owner gets the name of the held file as a conflict
    res.ok = false;
    res.error = e.message;
    res.conflicts.push({ path: e.rel, reason: 'unreadable', owner: ownerBuf(copy.root, e.rel).buf, swarm: null });
    return res;
  }
  res.skipped = ch.skipped;
  const keep = (rel) => !only || only.has(rel);
  const ops = [
    ...ch.added.map((rel) => ({ kind: 'added', rel, base: null })),
    ...ch.modified.map((rel) => ({ kind: 'modified', rel, base: copy.files[rel] })),
    ...ch.deleted.map((rel) => ({ kind: 'deleted', rel, base: copy.files[rel] })),
  ].filter((o) => keep(o.rel));

  // case-only renames: a deleted name and an added name that differ only in case
  const delByLower = new Map();
  for (const o of ops) if (o.kind === 'deleted') delByLower.set(o.rel.toLowerCase(), o);
  const pairs = [];
  const paired = new Set();
  for (const a of ops) {
    if (a.kind !== 'added') continue;
    const d = delByLower.get(a.rel.toLowerCase());
    if (d && d.rel !== a.rel) {
      pairs.push({ a, d });
      paired.add(a.rel);
      paired.add(d.rel);
    }
  }
  const touch = [];
  const items = [];
  const newItems = [];
  for (const { a, d } of pairs) {
    if (!allowDeletes) {
      res.conflicts.push({ path: a.rel, reason: 'case', owner: ownerBuf(copy.root, a.rel).buf, swarm: readCopyBuf(copy.dir, a.rel) });
      res.conflicts.push({ path: d.rel, reason: 'case', owner: ownerBuf(copy.root, d.rel).buf, swarm: null });
      continue;
    }
    const oldIt = { kind: 'pairOld', op: d, partner: null, oldOk: false, action: null, nw: null };
    const newIt = { kind: 'pairNew', op: a, partner: oldIt, oldOk: false, action: null, nw: null };
    oldIt.partner = newIt;
    items.push(oldIt);
    newItems.push(newIt);
  }
  items.push(...newItems);
  for (const o of ops) {
    if (paired.has(o.rel)) continue;
    if (o.kind !== 'deleted') items.push({ kind: 'single', op: o, action: null, nw: null });
  }
  for (const o of ops) {
    if (paired.has(o.rel)) continue;
    if (o.kind === 'deleted') items.push({ kind: 'single', op: o, action: null, nw: null });
  }

  // owner state read once up front; a busy file is read again after the pauses
  const curs = new Map();
  const busyRels = new Set();
  for (const o of ops) {
    const cur = await ownerBufWait(copy.root, o.rel);
    curs.set(o.rel, cur);
    if (cur.exists && !cur.buf && isBusy({ code: cur.code })) busyRels.add(o.rel);
  }

  // plan: decide without writing; the planned ones get a backup first
  const planned = [];
  const finalize = (it, dec) => {
    const rel = it.op.rel;
    if (dec.action === 'same') {
      res.same.push(rel);
      touch.push({ rel, after: it.op.kind === 'deleted' ? null : dec.nw });
    } else if (dec.action === 'conflict') {
      res.conflicts.push({ path: rel, reason: dec.reason, owner: dec.owner, swarm: dec.swarm });
    } else if (dec.action === 'pending') {
      res.pendingDeletes.push(rel);
    }
  };
  for (const it of items) {
    let dec;
    if (it.kind === 'pairOld') {
      dec = decide(copy, it.op, { allowDeletes, cur: curs.get(it.op.rel) });
      it.oldOk = dec.action === 'delete' || dec.action === 'same';
    } else if (it.kind === 'pairNew') {
      if (!it.partner.oldOk) {
        dec = conflict('case', ownerBuf(copy.root, it.op.rel).buf, readCopyBuf(copy.dir, it.op.rel));
      } else {
        // without the exact name, what answers to it is the old file, and that one goes first
        const own = nameState(copy.root, it.op.rel) === 'exact';
        dec = decide(copy, it.op, {
          skipCase: true, allowDeletes, cur: own ? curs.get(it.op.rel) : { exists: false, buf: null, code: null },
        });
        if (dec.action === 'conflict') {
          // the new name cannot be written: the old one stays
          const at = planned.indexOf(it.partner);
          if (at >= 0) {
            planned.splice(at, 1);
            it.partner.oldOk = false;
            res.conflicts.push({ path: it.partner.op.rel, reason: 'case', owner: ownerBuf(copy.root, it.partner.op.rel).buf, swarm: null });
          }
        }
      }
    } else {
      dec = decide(copy, it.op, { allowDeletes, cur: curs.get(it.op.rel) });
    }
    if (dec.action === 'write' || dec.action === 'delete') {
      it.action = dec.action;
      it.nw = dec.nw;
      planned.push(it);
    } else {
      finalize(it, dec);
    }
  }
  // a file that stays busy: nothing is written, the conflicts stay as they are
  const lockedConf = res.conflicts.find((c) => c.reason === 'unreadable' && busyRels.has(c.path));
  if (lockedConf) {
    res.locked = lockedConf.path;
    return res;
  }
  if (planned.length === 0) {
    for (const t of touch) {
      if (t.after === null) delete copy.files[t.rel];
      else copy.files[t.rel] = t.after;
    }
    return res;
  }

  // backup of every planned operation before the first write
  const hash = rootKey(copy.root);
  const applyId = makeApplyId();
  const bRoot = path.join(copy.dataDir, 'backup', hash);
  const bdir = path.join(bRoot, applyId);
  const journal = {
    root: copy.root, applyId, pid: process.pid, stamp: selfStamp(), createdAt: Date.now(), state: 'applying', ops: [], dirs: [],
  };
  const jfile = path.join(bdir, 'journal.json');
  try {
    fs.mkdirSync(path.join(bdir, 'f'), { recursive: true });
    // the new folders themselves must survive a crash
    for (const d of [bRoot, path.dirname(bRoot), copy.dataDir]) fsyncDir(d);
    const dirSet = new Set();
    for (let n = 0; n < planned.length; n++) {
      const it = planned[n];
      const rel = it.op.rel;
      const caseNew = it.kind === 'pairNew';
      res.locked = rel;
      // the new name of a case rename has no file of its own yet
      const cur = caseNew ? { exists: false, buf: null } : await ownerBufSure(copy.root, rel);
      res.locked = null;
      if (cur.exists && !cur.buf) throw new Error(`cannot back up ${rel}`);
      let before = null;
      let file = null;
      let mode = null;
      if (cur.buf) {
        mode = fs.statSync(path.join(copy.root, rel)).mode & 0o777;
        before = sha256(cur.buf);
        file = n;
        await writeFileDurable(path.join(bdir, 'f', String(n)), cur.buf);
      }
      journal.ops.push({ rel, before, after: it.action === 'write' ? it.nw : null, file, mode, ...(caseNew ? { caseNew } : {}) });
      let parent = path.posix.dirname(rel);
      while (parent !== '.' && parent !== '') {
        if (fs.existsSync(path.join(copy.root, parent))) break;
        dirSet.add(parent);
        parent = path.posix.dirname(parent);
      }
    }
    journal.dirs = sortDeepFirst([...dirSet]);
    await writeJournal(jfile, journal);
  } catch (e) {
    if (!isBusy(e)) res.locked = null;
    try {
      removeTree(bdir, bRoot);
      unmarkPending(path.dirname(bRoot), hash, applyId);
    } catch {
      // left in the backup folder
    }
    res.ok = false;
    res.error = `backup failed: ${e.message}`;
    return res;
  }
  res.applyId = applyId;
  if (typeof opts.onApplyStart === 'function') {
    try {
      await opts.onApplyStart(applyId);
    } catch {
      // a hook that fails must not break the apply
    }
  }

  const done = [];
  let failure = null;
  let curRel = null;
  let pruned = false;
  const bak = (file) => fs.readFileSync(path.join(bdir, 'f', String(file)));
  // The new name of a case rename was refused after the old one was removed: the old file comes back.
  const putBack = async (it) => {
    if (it.kind !== 'pairNew') return;
    const rel = it.partner.op.rel;
    const k = done.findIndex((d) => d.rel === rel);
    if (k < 0) return;
    curRel = rel;
    // the name was removed by us: a file that is there now is not ours
    const aside = await putNoClobber(copy.root, rel, bak(done[k].file), done[k].mode);
    if (aside) res.saved.push(aside);
    done.splice(k, 1);
    journal.ops.find((o) => o.rel === rel).skip = true; // put back (or kept under another name): not carried
    res.deleted.splice(res.deleted.indexOf(rel), 1);
    touch.splice(touch.findIndex((t) => t.rel === rel), 1);
    res.conflicts.push({ path: rel, reason: 'case', owner: ownerBuf(copy.root, rel).buf, swarm: null });
  };
  try {
    for (let n = 0; n < planned.length; n++) {
      const it = planned[n];
      const rel = it.op.rel;
      curRel = rel;
      if (it.kind === 'pairNew' && !pruned) {
        // old folders left empty go away, so that the new names are made with their own case
        pruned = true;
        for (const dn of done) {
          const pair = planned.find((x) => x.kind === 'pairOld' && x.op.rel === dn.rel);
          if (!pair) continue;
          const to = pair.partner.op.rel;
          pruneEmptyParents(copy.root, dn.rel, (d) => to.startsWith(`${d}/`));
        }
      }
      if (onBeforeWrite) await onBeforeWrite(rel, n);
      const dec = decideItem(copy, it, allowDeletes, false, await ownerBufSure(copy.root, rel));
      if (dec.action !== it.action) {
        if (it.kind === 'pairOld') it.oldOk = dec.action === 'same';
        if (dec.action === 'same') {
          finalize(it, dec);
        } else if (dec.action === 'conflict') {
          finalize(it, dec);
        } else {
          res.conflicts.push({ path: rel, reason: 'changed', owner: ownerBuf(copy.root, rel).buf, swarm: null });
        }
        journal.ops[n].skip = true;
        if (dec.action !== 'same') await putBack(it);
        continue;
      }
      let buf = null;
      if (it.action === 'write') {
        buf = readCopyBuf(copy.dir, rel);
        if (!buf || sha256(buf) !== it.nw) {
          res.conflicts.push({ path: rel, reason: 'changed', owner: ownerBuf(copy.root, rel).buf, swarm: buf });
          if (it.kind === 'pairOld') it.oldOk = false;
          journal.ops[n].skip = true;
          await putBack(it);
          continue;
        }
      }
      const full = path.join(copy.root, rel);
      if (it.action === 'write') {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const old = it.kind === 'pairNew' ? journal.ops.find((o) => o.rel === it.partner.op.rel) : null;
        const mode = old ? old.mode : null;
        if (it.op.kind !== 'added') {
          await writeAtomic(full, buf, mode); // checked above: it still holds what the copy was made from
        } else if (!(await createNew(full, buf, mode))) {
          // a new file: the name was taken between the check and the write
          res.conflicts.push({ path: rel, reason: 'exists', owner: ownerBuf(copy.root, rel).buf, swarm: buf });
          journal.ops[n].skip = true;
          await putBack(it);
          continue;
        }
      } else {
        await removeFile(full);
      }
      const jop = journal.ops[n];
      done.push({ rel, before: jop.before, after: jop.after, file: jop.file, mode: jop.mode, caseNew: jop.caseNew, action: it.action });
      if (it.action === 'write') res.written.push(rel);
      else res.deleted.push(rel);
      touch.push({ rel, after: it.action === 'write' ? it.nw : null });
      if (it.kind === 'pairOld') it.oldOk = true;
    }
    // inside the try: when the journal cannot say 'done', recovery would undo the apply later, so it is undone now
    curRel = null;
    journal.state = 'done';
    await writeJournal(jfile, journal);
  } catch (e) {
    failure = e;
    journal.state = 'applying';
    if (isBusy(e)) res.locked = curRel;
  }

  if (failure) {
    res.ok = false;
    res.error = failure.message || String(failure);
    for (const dn of done.slice().reverse()) {
      const full = path.join(copy.root, dn.rel);
      let cur;
      try {
        cur = await ownerBufWait(copy.root, dn.rel);
        const curSha = cur.buf ? sha256(cur.buf) : null;
        if ((cur.exists && !cur.buf) || curSha !== dn.after) {
          res.stuck.push(dn.rel);
          continue;
        }
        if (dn.before === null) {
          if (cur.exists) await removeFile(full);
          if (dn.caseNew) pruneEmptyParents(copy.root, dn.rel);
        } else if (dn.after === null) {
          // we removed it: whatever has the name now is not ours
          const aside = await putNoClobber(copy.root, dn.rel, bak(dn.file), dn.mode);
          if (aside) {
            res.saved.push(aside);
            journal.ops.find((o) => o.rel === dn.rel).skip = true;
            continue;
          }
        } else {
          fs.mkdirSync(path.dirname(full), { recursive: true });
          await writeAtomic(full, bak(dn.file), dn.mode);
        }
        res.restored.push(dn.rel);
      } catch {
        res.stuck.push(dn.rel);
      }
    }
    for (const d of journal.dirs) {
      try {
        fs.rmdirSync(path.join(copy.root, d));
      } catch {
        // not empty or gone
      }
    }
    res.written = res.written.filter((r) => res.stuck.includes(r));
    res.deleted = res.deleted.filter((r) => res.stuck.includes(r));
    journal.state = res.stuck.length ? 'applying' : 'undone';
    try {
      await writeJournal(jfile, journal);
    } catch {
      // journal kept as it is
    }
    return res;
  }

  for (const t of touch) {
    if (t.after === null) delete copy.files[t.rel];
    else copy.files[t.rel] = t.after;
  }
  return res;
}

// Puts back the newest applied change of this project, if the project still has what the change left.
// Puts back one applied change of this project: applyId when given, else the newest one not undone yet.
async function undoLastApply({ root, dataDir, applyId, onBeforeWrite, lockWaitMs } = {}) {
  const out = { ok: false, applyId: null, restored: [], conflicts: [], saved: [], reason: 'nothing' };
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return { ...out, reason: 'no_root' };
  }
  const lock = await acquireLock(dataDir, realRoot, lockWaitMs === undefined ? 10000 : lockWaitMs);
  if (!lock) return { ...out, reason: 'busy', recovered: [] };
  try {
    const recovered = await recoverProjectLocked(dataDir, realRoot);
    return { ...(await undoLocked({ realRoot, dataDir, applyId, onBeforeWrite })), recovered };
  } finally {
    releaseLock(lock);
  }
}

// Lower-cased files that a finished carry newer than the folder `name` wrote: a recovery leaves them alone.
function newerFiles(bRoot, names, name) {
  const out = new Set();
  for (const n of names) {
    if (!(n > name)) continue;
    const j = readJournal(path.join(bRoot, n, 'journal.json'));
    if (!j || j.state !== 'done') continue;
    for (const op of j.ops) if (!op.skip) out.add(String(op.rel).toLowerCase());
  }
  return out;
}

// The undo itself; the caller holds the project lock. recovery: finishing what a dead process left.
async function undoLocked({ realRoot, dataDir, applyId, onBeforeWrite, recovery = false }) {
  const out = { ok: false, applyId: null, restored: [], conflicts: [], newer: [], saved: [], reason: 'nothing' };
  const bRoot = path.join(path.resolve(dataDir), 'backup', rootKey(realRoot));
  let names;
  try {
    names = fs.readdirSync(bRoot);
  } catch {
    return out;
  }
  let bdir = null;
  let j = null;
  const pick = applyId === undefined || applyId === null ? names.sort().reverse() : names.filter((x) => x === String(applyId));
  for (const n of pick) {
    const jfile = path.join(bRoot, n, 'journal.json');
    let jj;
    try {
      jj = JSON.parse(fs.readFileSync(jfile, 'utf8'));
      if (!jj || typeof jj !== 'object') throw new Error('not an object');
    } catch {
      // journal.broken: recoverApplies renamed the damaged journal away
      if (applyId !== undefined && applyId !== null && (fs.existsSync(jfile) || fs.existsSync(path.join(bRoot, n, 'journal.broken')))) {
        return { ...out, reason: 'broken' };
      }
      continue; // no journal in this folder
    }
    if (jj.state !== 'undone') {
      bdir = path.join(bRoot, n);
      j = jj;
      break;
    }
  }
  if (!j) return out;

  const restored = [];
  const conflicts = [];
  const newer = [];
  const saved = [];
  const jfile = path.join(bdir, 'journal.json');
  const newerSet = recovery ? newerFiles(bRoot, names, path.basename(bdir)) : new Set();
  // the journal says 'undoing' and who does it before the first write: a kill in the middle is finished later
  const prev = { state: j.state, undo: j.undo };
  const from = prev.state === 'undoing' ? (prev.undo && prev.undo.from) : prev.state;
  // not finished (io, a file that cannot be read): the journal goes back as it was, to be tried again
  const asBefore = () => {
    j.state = prev.state;
    if (prev.undo) j.undo = prev.undo;
    else delete j.undo;
  };
  const write = () => writeJournal(jfile, j);
  j.state = 'undoing';
  j.undo = { pid: process.pid, stamp: selfStamp(), at: Date.now(), from };
  try {
    await write();
  } catch (e) {
    return { ...out, reason: 'io', error: e.message };
  }
  const curShaOf = async (rel) => {
    const c = await ownerBufWait(realRoot, rel);
    return { cur: c, sha: c.buf ? sha256(c.buf) : null };
  };
  try {
    // before the made folders are removed: a temp file left in one would keep it
    removeTmpLeftovers(realRoot, j.ops);
    for (let k = j.ops.length - 1; k >= 0; k--) {
      const op = j.ops[k];
      if (op.skip) continue;
      if (newerSet.has(String(op.rel).toLowerCase())) {
        newer.push(op.rel);
        continue;
      }
      const isNew = !!op.caseNew;
      let backupBuf = null;
      if (op.file !== null && op.file !== undefined) backupBuf = fs.readFileSync(path.join(bdir, 'f', String(op.file)));
      const before = await curShaOf(op.rel);
      // no exact name and not what was written: the new name of a case rename was never made
      if (isNew && before.sha !== op.after && nameState(realRoot, op.rel) !== 'exact') continue;
      if (before.cur.exists && !before.cur.buf) {
        conflicts.push({ path: op.rel, reason: 'unreadable', owner: null, backup: backupBuf });
        continue;
      }
      if (!checkOwner(realRoot, op.rel, isNew) && before.sha === op.after && onBeforeWrite) {
        await onBeforeWrite(op.rel, k);
      }
      const bad = checkOwner(realRoot, op.rel, isNew);
      const { cur, sha: curSha } = await curShaOf(op.rel);
      if (bad) {
        conflicts.push({ path: op.rel, reason: 'changed', owner: cur.buf, backup: backupBuf });
        continue;
      }
      const full = path.join(realRoot, op.rel);
      if (curSha === op.after) {
        if (op.before === null) {
          if (cur.exists) await removeFile(full);
          if (isNew) pruneEmptyParents(realRoot, op.rel);
        } else if (op.after === null) {
          // there must be no file here: one made since the check is not ours
          const aside = await putNoClobber(realRoot, op.rel, backupBuf, op.mode);
          if (aside) {
            saved.push(aside);
            op.skip = true; // done with: a later run makes no second copy
            await write();
            continue;
          }
        } else {
          fs.mkdirSync(path.dirname(full), { recursive: true });
          await writeAtomic(full, backupBuf, op.mode); // checked above: it holds what the carry wrote
        }
        restored.push(op.rel);
      } else if (curSha === op.before) {
        // already as before
      } else {
        conflicts.push({ path: op.rel, reason: 'changed', owner: cur.buf, backup: backupBuf });
      }
    }
    for (const d of j.dirs || []) {
      try {
        fs.rmdirSync(path.join(realRoot, d));
      } catch {
        // not empty or gone
      }
    }
  } catch (e) {
    asBefore();
    try {
      await write();
    } catch {
      // stays 'undoing': finished after this process ends
    }
    return { ...out, restored, conflicts, newer, saved, reason: 'io', error: e.message };
  }
  // a file that could not be read is not an owner change
  if (conflicts.some((c) => c.reason === 'unreadable')) {
    asBefore();
  } else {
    j.state = conflicts.length ? 'partial' : 'undone';
    delete j.undo;
  }
  try {
    await write();
  } catch (e) {
    return { ...out, restored, conflicts, newer, saved, reason: 'io', error: e.message };
  }
  return { ok: conflicts.length === 0, applyId: j.applyId, restored, conflicts, newer, saved, reason: null };
}

const LOCK_STALE_MS = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Like sleep, but ends at once when the signal is aborted.
function sleepUnlessAborted(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

// Start mark of a process: Linux boot id + starttime, macOS lstart, Windows start time. null when it cannot be read.
// Equal marks mean the same process, also across reboots and whatever the wall clock says.
const stampCache = new Map();
function readStamp(pid) {
  if (process.platform === 'linux') {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // fields after the ')' that closes the name: field 3 is the first one, so starttime (22) is index 19
    const rest = s.slice(s.lastIndexOf(')') + 2).split(' ');
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return rest[19] ? `${boot}:${rest[19]}` : null;
  }
  const opts = { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  if (process.platform === 'darwin') {
    // lstart is printed by the locale and time zone of ps: both are fixed, or two hubs would disagree
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { ...opts, env }).trim() || null;
  }
  if (process.platform === 'win32') {
    const cmd = `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`;
    return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], opts).trim() || null;
  }
  return null;
}

function procStamp(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid && stampCache.has(pid)) return stampCache.get(pid);
  let v = null;
  try {
    v = readStamp(pid);
  } catch {
    v = null;
  }
  if (pid === process.pid) stampCache.set(pid, v);
  return v;
}

const selfStamp = () => procStamp(process.pid);

// Is the process that wrote a lock or a journal still the same one? {pid, stamp, at}: at = when it was written (ms).
function holderAlive(h) {
  if (!h || !pidAlive(h.pid)) return false;
  if (h.stamp) {
    const now = procStamp(h.pid);
    if (now !== null) return now === h.stamp; // false: the pid is reused by another process
  }
  // no mark to compare: a record written before the last boot is dead
  return !(typeof h.at === 'number' && h.at < Date.now() - os.uptime() * 1000 - 5000);
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

// A lock file whose process is dead; an unreadable one counts as stale only after LOCK_STALE_MS.
// seen keeps the lock text already judged alive, so that the start mark (a process launch on Windows) is read once.
function lockStale(file, raw, seen) {
  let holder = null;
  try {
    holder = JSON.parse(raw);
  } catch {
    holder = null;
  }
  if (holder && typeof holder === 'object') {
    if (seen.raw === raw && pidAlive(holder.pid)) return false;
    // a lock of the old format {pid, token} has no "at": the file time stands for it, or it outlives every reboot
    let h = holder;
    if (typeof holder.at !== 'number') {
      try {
        h = { ...holder, at: fs.statSync(file).mtimeMs };
      } catch {
        // gone meanwhile: judged without it
      }
    }
    if (holderAlive(h)) {
      seen.raw = raw;
      return false;
    }
    return true;
  }
  try {
    return Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

// The lock file itself: taken with an exclusive create. Polls until waitMs or until signal is aborted; {file, token}, or null when still busy.
async function acquireLockFile(file, waitMs, signal) {
  const token = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + Math.max(0, waitMs);
  const seen = { raw: null };
  for (;;) {
    if (signal && signal.aborted) return null;
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, stamp: selfStamp(), at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return { file, token };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const raw = readText(file);
    // a lock that cannot be read at all (held, denied) is left alone
    if (raw !== null && lockStale(file, raw, seen) && readText(file) === raw) {
      // read again: another hub may have taken the lock while this one was judging it
      try {
        fs.unlinkSync(file);
        continue;
      } catch {
        // gone or kept: fall through to the wait
      }
    }
    if (Date.now() >= deadline) return null;
    await sleepUnlessAborted(100, signal);
  }
}

// The project lock: <dataDir>/backup/<key>/lock.
function acquireLock(dataDir, realRoot, waitMs) {
  return lockFolder(path.join(path.resolve(String(dataDir)), 'backup', rootKey(realRoot)), waitMs);
}

// The same lock by the folder of the project's journals.
async function lockFolder(dir, waitMs) {
  fs.mkdirSync(dir, { recursive: true });
  return acquireLockFile(path.join(dir, 'lock'), waitMs);
}

// Removes the lock only when it still carries our token.
function releaseLock(lock) {
  try {
    const h = JSON.parse(fs.readFileSync(lock.file, 'utf8'));
    if (h && h.token === lock.token) fs.unlinkSync(lock.file);
  } catch {
    // not ours any more
  }
}

// Temp files of a write that a dead process left in the folders of the restored files.
function removeTmpLeftovers(root, ops) {
  const dirs = new Set();
  for (const o of ops) {
    const rel = String(o.rel);
    const full = path.join(root, rel);
    // never through a link: a folder of the project may have been replaced by one
    if (within(root, full) && parentStateIn(root, rel) === 'ok') dirs.add(path.dirname(full));
  }
  for (const d of dirs) {
    let list;
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of list) {
      if (e.isFile() && /^\.hsc-tmp-[0-9a-f]{8}$/.test(e.name)) {
        try {
          fs.unlinkSync(path.join(d, e.name));
        } catch {
          // gone
        }
      }
    }
  }
}

// A journal that can be read and looks like one; else null.
function readJournal(jfile) {
  try {
    const j = JSON.parse(fs.readFileSync(jfile, 'utf8'));
    return j && Array.isArray(j.ops) && typeof j.state === 'string' ? j : null;
  } catch {
    return null;
  }
}

// An apply or an undo that its process left in the middle. A live one (also our own) is not touched.
function unfinished(j) {
  if (j.state === 'applying') return !holderAlive({ pid: j.pid, stamp: j.stamp, at: j.createdAt });
  if (j.state === 'undoing') return !holderAlive(j.undo);
  return false;
}

// Finishes one journal (folder `name`) when it is still unfinished; the caller holds the project lock. null: nothing to do.
async function recoverOneLocked({ realRoot, dataDir, name }) {
  const j = readJournal(path.join(path.resolve(String(dataDir)), 'backup', rootKey(realRoot), name, 'journal.json'));
  if (!j || !unfinished(j)) return null;
  // an undo of the owner that was cut off; a cut recovery of a carry is still a recovery
  const finishedUndo = j.state === 'undoing' && !(j.undo && j.undo.from === 'applying');
  let r = { ok: false, restored: [], conflicts: [], newer: [], saved: [] };
  try {
    r = await undoLocked({ realRoot, dataDir, applyId: name, recovery: true });
  } catch {
    // reported as not restored
  }
  return { applyId: name, ok: r.ok, restored: r.restored, conflicts: r.conflicts, newer: r.newer, saved: r.saved, finishedUndo };
}

// All unfinished journals of one project, the newest first; the caller holds the project lock.
async function recoverProjectLocked(dataDir, realRoot) {
  const bRoot = path.join(path.resolve(String(dataDir)), 'backup', rootKey(realRoot));
  const out = [];
  let names;
  try {
    names = fs.readdirSync(bRoot);
  } catch {
    return out;
  }
  for (const name of names.sort().reverse()) {
    const r = await recoverOneLocked({ realRoot, dataDir, name });
    if (r) out.push(r);
  }
  return out;
}

// What the finished journals of these applies wrote: [{applyId, root, state, files: written or deleted, all: every file named}].
function readApplies({ dataDir, root, applyIds }) {
  const bRoot = path.join(path.resolve(String(dataDir)), 'backup', rootKey(root));
  const out = [];
  for (const id of Array.isArray(applyIds) ? applyIds : []) {
    const j = readJournal(path.join(bRoot, String(id), 'journal.json'));
    if (!j) continue;
    out.push({
      applyId: String(id), state: j.state,
      files: j.ops.filter((o) => !o.skip).map((o) => o.rel),
      all: j.ops.map((o) => o.rel),
    });
  }
  return out;
}

// {raw, j}: j is null when the text is not a journal; raw is null when the file cannot be read; null: no journal here.
async function loadJournal(jfile) {
  let raw = null;
  try {
    raw = await withRetry(() => fs.readFileSync(jfile, 'utf8'));
  } catch (e) {
    if (isEnoent(e) || e.code === 'ENOTDIR') return null;
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    j = null;
  }
  return { raw, j: j && Array.isArray(j.ops) && typeof j.state === 'string' ? j : null };
}

// Takes away the mark of a journal that needs nothing. Under the project lock, and read again there: an undo in another
// process may be turning a finished journal into an unfinished one right now. A busy lock: the mark stays for later.
async function dropStaleMark(bBase, key, name) {
  if (!fs.existsSync(path.join(bBase, PENDING, `${key}.${name}`))) return;
  const dir = path.join(bBase, key);
  if (!fs.existsSync(dir)) {
    unmarkPending(bBase, key, name);
    return;
  }
  let lock = null;
  try {
    lock = await lockFolder(dir, 0);
    if (!lock) return;
    const r = await loadJournal(path.join(dir, name, 'journal.json'));
    if (!r || (r.j && !UNFINISHED_STATES.has(r.j.state))) unmarkPending(bBase, key, name);
  } catch {
    // the mark stays
  } finally {
    if (lock) releaseLock(lock);
  }
}

// The journals recovery has to read: the marked ones; every one of them while the full walk has not been done.
function recoveryCandidates(bBase) {
  const pdir = path.join(bBase, PENDING);
  if (fs.existsSync(path.join(pdir, WALKED))) {
    try {
      const list = fs.readdirSync(pdir).filter((f) => f !== WALKED && f.includes('.'))
        .map((f) => ({ key: f.slice(0, f.indexOf('.')), name: f.slice(f.indexOf('.') + 1) }));
      list.sort((a, b) => (a.key === b.key ? (a.name < b.name ? 1 : -1) : (a.key < b.key ? -1 : 1)));
      return { list, walk: false, whole: true };
    } catch {
      // the marks cannot be listed: the full walk
    }
  }
  const list = [];
  let whole = true;
  let keys;
  try {
    keys = fs.readdirSync(bBase);
  } catch {
    return { list, walk: false, whole: false };
  }
  for (const key of keys.sort()) {
    if (key === PENDING) continue;
    let names;
    try {
      names = fs.readdirSync(path.join(bBase, key));
    } catch (e) {
      if (!isEnoent(e) && e.code !== 'ENOTDIR') whole = false;
      continue;
    }
    for (const name of names.sort().reverse()) list.push({ key, name });
  }
  return { list, walk: true, whole };
}

// Finishes the applies and undos that a dead process left unfinished. The current process is never touched.
async function recoverApplies({ dataDir, lockWaitMs = 10000 } = {}) {
  const bBase = path.join(path.resolve(String(dataDir)), 'backup');
  const out = [];
  if (!fs.existsSync(bBase)) return out;
  const found = recoveryCandidates(bBase);
  let whole = found.whole;
  // in the full walk: what may be unfinished gets its mark
  const remember = (key, name) => {
    if (!found.walk) return;
    try {
      markPending(bBase, key, name);
    } catch {
      whole = false; // the walk is repeated next time
    }
  };
  for (const { key, name: n } of found.list) {
    const folder = path.join(bBase, key, n);
    const jfile = path.join(folder, 'journal.json');
    const r0 = await loadJournal(jfile);
    if (!r0) {
      await dropStaleMark(bBase, key, n);
      continue;
    }
    const { raw, j } = r0;
    if (!j) {
      // an empty or broken journal: said once, then renamed away (an unreadable one is kept and said again)
      let renamed = false;
      try {
        if (raw !== null) {
          await withRetry(() => fs.renameSync(jfile, path.join(folder, 'journal.broken')));
          renamed = true;
        }
      } catch {
        // kept as it is
      }
      if (renamed) unmarkPending(bBase, key, n);
      else remember(key, n);
      out.push({ broken: true, journal: folder, root: null, applyId: n, ok: false, restored: [], conflicts: [] });
      continue;
    }
    if (!UNFINISHED_STATES.has(j.state)) {
      await dropStaleMark(bBase, key, n);
      continue;
    }
    remember(key, n);
    if (typeof j.root !== 'string' || typeof j.applyId !== 'string' || !unfinished(j)) continue;
    if (!fs.existsSync(j.root)) continue;
    const realRoot = fs.realpathSync(j.root);
    const lock = await acquireLock(dataDir, realRoot, lockWaitMs);
    if (!lock) {
      out.push({ root: j.root, applyId: j.applyId, ok: false, restored: [], conflicts: [], newer: [], finishedUndo: false });
      continue;
    }
    // temp files are removed under the lock: without it they may belong to a live write
    try {
      const r = await recoverOneLocked({ realRoot, dataDir, name: n });
      if (r) out.push({ root: j.root, ...r });
    } finally {
      releaseLock(lock);
    }
  }
  if (found.walk && whole) {
    try {
      const pdir = path.join(bBase, PENDING);
      fs.mkdirSync(pdir, { recursive: true });
      writeSynced(path.join(pdir, WALKED), '');
      fsyncDir(pdir);
      fsyncDir(bBase);
    } catch {
      // the walk is repeated next time
    }
  }
  return out;
}

// ---- cleanup of the kept versions and of the journals ----

const BACKUP_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const BACKUP_MAX_BYTES = 500 * 1024 * 1024;
const CLEANUP_EVERY_MS = 24 * 3600 * 1000;
const CLEANUP_STAMP = 'cleanup.stamp';
const TRASH = 'cleanup-trash';
const KEY_RE = /^[0-9a-f]{16}$/;
const KEPT_RE = /^([0-9a-z]+)-[0-9a-f]{6}$/; // a folder of secondtry in second-try/

function listNames(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// A real folder, not a link to one.
function isFolder(p) {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Bytes of the files under p; links are not followed.
function treeBytes(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  return listNames(p).reduce((sum, n) => sum + treeBytes(path.join(p, n)), 0);
}

// The apply ids of one «undo» stack file (swarmwork writes it: {groups: [[id,...],...]}, the old one {applyIds}).
// Throws when the file cannot be read or has another shape; a file that is gone names nothing.
function stackIds(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (isEnoent(e)) return [];
    throw e;
  }
  const j = JSON.parse(text);
  const groups = j && Array.isArray(j.groups) ? j.groups : [j && j.applyIds];
  if (!groups.every((g) => Array.isArray(g) && g.every((id) => typeof id === 'string'))) throw new Error('unknown undo stack');
  return groups.flat();
}

// What the «undo» stacks in <dataDir>/swarm-last name. -> {all, keys, ids}: all = nothing in backup/ may go (a broken
// stack of an unknown project, or the folder cannot be listed); keys = projects with a broken stack; ids = key/apply id.
function undoHolds(base) {
  const holds = { all: false, keys: new Set(), ids: new Set() };
  const dir = path.join(base, 'swarm-last');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    holds.all = !isEnoent(e);
    return holds;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const m = /^p([0-9a-f]{16})\.json$/.exec(name); // projectName(root) = 'p' + rootKey(root)
    try {
      const ids = stackIds(path.join(dir, name));
      if (m) for (const id of ids) holds.ids.add(`${m[1]}/${id}`);
    } catch {
      if (m) holds.keys.add(m[1]);
      else holds.all = true;
    }
  }
  return holds;
}

// The journal folders of one project: which may go. Never an unfinished, broken or unreadable one, never the newest
// finished one («undo» takes it), never one newer than an unfinished one (its recovery looks at them).
function journalItems(dir) {
  const all = listNames(dir).sort()
    .filter((n) => n !== 'lock' && isFolder(path.join(dir, n)))
    .map((n) => ({ name: n, full: path.join(dir, n), j: readJournal(path.join(dir, n, 'journal.json')) }));
  const firstOpen = all.find((x) => x.j && UNFINISHED_STATES.has(x.j.state));
  const newest = all.filter((x) => x.j && (x.j.state === 'done' || x.j.state === 'partial')).pop();
  return all.map((x) => {
    const removable = !!x.j && !UNFINISHED_STATES.has(x.j.state) && x !== newest && !(firstOpen && x.name > firstOpen.name);
    let time = x.j && typeof x.j.createdAt === 'number' ? x.j.createdAt : parseInt(x.name, 10);
    if (!Number.isFinite(time)) time = Date.now();
    return { full: x.full, key: path.basename(dir), name: x.name, removable, time, bytes: treeBytes(x.full) };
  });
}

function keptItems(dir) {
  if (!isFolder(dir)) return [];
  const out = [];
  for (const name of listNames(dir)) {
    const m = KEPT_RE.exec(name);
    const full = path.join(dir, name);
    if (!m || !isFolder(full)) continue;
    out.push({ full, removable: true, time: parseInt(m[1], 36), bytes: treeBytes(full) });
  }
  return out;
}

// Moved aside in one step first: a removal cut in the middle leaves no half of a journal folder behind.
function discard(base, full) {
  const trash = path.join(base, TRASH);
  fs.mkdirSync(trash, { recursive: true });
  const to = path.join(trash, crypto.randomBytes(8).toString('hex'));
  fs.renameSync(full, to);
  removeTree(to, trash);
}

/**
 * Removes from <dataDir>/second-try and <dataDir>/backup what is older than maxAgeMs, then the oldest until both together
 * fit maxBytes. A project whose lock is held is left alone, and so is every journal the «undo» stack names. -> {removed}
 */
async function cleanupBackups({ dataDir, maxAgeMs = BACKUP_MAX_AGE_MS, maxBytes = BACKUP_MAX_BYTES, now = Date.now() } = {}) {
  const base = path.resolve(String(dataDir));
  const bBase = path.join(base, 'backup');
  const trash = path.join(base, TRASH);
  for (const n of isFolder(trash) ? listNames(trash) : []) {
    try {
      removeTree(path.join(trash, n), trash);
    } catch {
      // next time
    }
  }
  const locks = [];
  let removed = 0;
  try {
    const items = keptItems(path.join(base, 'second-try'));
    for (const key of isFolder(bBase) ? listNames(bBase) : []) {
      const dir = path.join(bBase, key);
      if (!KEY_RE.test(key) || !isFolder(dir)) continue;
      try {
        const lock = await lockFolder(dir, 0);
        if (!lock) continue;
        locks.push(lock);
        items.push(...journalItems(dir));
      } catch {
        // this project is left alone
      }
    }
    let total = items.reduce((sum, x) => sum + x.bytes, 0);
    const holds = undoHolds(base); // read under the locks, right before the removals
    const held = (x) => !!x.key && (holds.all || holds.keys.has(x.key) || holds.ids.has(`${x.key}/${x.name}`));
    for (const x of items.filter((i) => i.removable && !held(i)).sort((a, b) => a.time - b.time)) {
      if (now - x.time <= maxAgeMs && total <= maxBytes) continue;
      try {
        discard(base, x.full);
        total -= x.bytes;
        removed += 1;
      } catch {
        // held by another program: next time
      }
    }
  } finally {
    locks.forEach(releaseLock);
  }
  return { removed };
}

/** cleanupBackups at most once a day (the stamp file keeps the time). Never throws. */
async function cleanupBackupsDaily({ dataDir, now = Date.now(), ...limits } = {}) {
  try {
    const stamp = path.join(path.resolve(String(dataDir)), CLEANUP_STAMP);
    const last = Number(readText(stamp));
    if (last > 0 && now >= last && now - last < CLEANUP_EVERY_MS) return;
    fs.writeFileSync(stamp, String(now)); // before the work: a cleanup that fails is not repeated before every task
    await cleanupBackups({ ...limits, dataDir, now });
  } catch {
    // the cleanup is never a reason for a task to fail
  }
}

// Linked folders whose top level changed since the copy was made.
// Walks depsStamp keys, not copy.linked: swarmwork splices linked on privatize/unlink, and the real folder must stay checked.
function depsChanged(copy) {
  const changed = [];
  const stamps = copy.depsStamp || {};
  for (const rel of Object.keys(stamps)) {
    if (stampOf(path.join(copy.root, rel)) !== stamps[rel]) changed.push(rel);
  }
  return changed.sort();
}

// Removes old copies of dead processes (and of this process, when closed). Only folders with a valid mark are touched.
function cleanupCopies({ dataDir, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const wdir = path.join(path.resolve(dataDir), 'w');
  let names;
  try {
    names = fs.readdirSync(wdir);
  } catch {
    return { removed: 0 };
  }
  let removed = 0;
  for (const name of names) {
    if (!NAME_RE.test(name) || live.has(name)) continue;
    const slot = path.join(wdir, name);
    let st;
    try {
      st = fs.lstatSync(slot);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const mark = readMark(slot);
    if (!mark || mark.id !== name) continue;
    if (mark.pid !== process.pid && pidAlive(mark.pid)) continue;
    const created = typeof mark.createdAt === 'number' ? mark.createdAt : NaN;
    if (!Number.isFinite(created) || Date.now() - created < maxAgeMs) continue;
    try {
      const t = path.join(slot, 't');
      unlinkCopyLinks(t, mark.linked);
      removeTree(slot, wdir);
      removed += 1;
    } catch {
      // not removed: keep going with the next copy
    }
  }
  return { removed };
}

module.exports = {
  openCopy, listChanges, applyChanges, undoLastApply, recoverApplies, depsChanged, closeCopy, cleanupCopies, removeTree,
  holderAlive, selfStamp, readApplies, syncDeps, stampOf, cleanupBackups, cleanupBackupsDaily, acquireLockFile, releaseLock, lockStale,
};
