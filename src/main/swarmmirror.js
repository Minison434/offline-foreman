'use strict';
// A lasting mirror of the dependency folders of a project (node_modules, .venv, vendor) inside the hub data folder.
// The swarm copy links to the mirror, so scripts run in the copy can never write into the owner's folders.
//
//   <dataDir>/deps/<key>/t/<rel>        the mirror, repeats the paths of the project
//   <dataDir>/deps/<key>/meta.json      {root, notified, bytes}
//   <dataDir>/deps/<key>/manifest.json  fingerprints of source and mirror files
//   <dataDir>/deps/<key>/cur            link to the folder of the active copy
//
// Rules of this module: nothing is written or removed outside <dataDir>/deps, links are never followed
// (neither in the source nor in the mirror), files are real copies, never hardlinks.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { allowedOutside } = require('./swarmallow');

const fsp = fs.promises;
const VENV_NAMES = new Set(['.venv', 'venv']);
const ROBOCOPY_FLAGS = ['/E', '/XJ', '/COPY:DAT', '/DCOPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'];
const SCAN_CHUNK = 1 << 20;
const MAX_HOPS = 40;
// an antivirus may hold a fresh file for a moment (as in swarmcopy)
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_MS = [50, 100, 200, 400, 800, 1600];

const rootKey = (realRoot) => crypto.createHash('sha1').update(realRoot).digest('hex').slice(0, 16); // as in swarmcopy
const mirrorRoot = (dataDir, realRoot) => path.join(path.resolve(dataDir), 'deps', rootKey(realRoot));
const isEnoent = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

class Fail extends Error {
  constructor(reason, detail) {
    super(detail || reason);
    this.reason = reason;
  }
}

// ---- paths ----

const fold = (p, win) => (win ? p.toLowerCase() : p);
const hostWin = process.platform === 'win32';

function within(base, p, win = hostWin) {
  const r = path.relative(fold(base, win), fold(p, win));
  return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
}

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

const lstatOrNull = (p) => {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (isEnoent(e)) return null;
    throw e;
  }
};

function unlinkLink(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p); // junction on Windows
  }
}

// Data folder of one call: `data` is the real data folder, `deps` the only place we may change.
function place(dataDir, realRoot) {
  const data = realpathNearest(dataDir);
  const deps = path.join(data, 'deps');
  const dir = path.join(deps, rootKey(realRoot));
  return { data, deps, dir, t: path.join(dir, 't'), cur: path.join(dir, 'cur') };
}

// Throws unless p is strictly inside <data>/deps and no part of the way there is a link.
function guard(at, p, { leafLinkOk = false } = {}) {
  const rel = path.relative(at.deps, p);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Fail('failed', `path is outside the mirror folder: ${p}`);
  }
  const segs = ['deps', ...rel.split(path.sep)];
  let cur = at.data;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]);
    const st = lstatOrNull(cur);
    if (!st) break;
    if (st.isSymbolicLink() && !(leafLinkOk && i === segs.length - 1)) {
      throw new Fail('failed', `a link on the way: ${cur}`);
    }
  }
  const parent = path.dirname(p);
  if (fold(realpathNearest(parent), hostWin) !== fold(parent, hostWin)) {
    throw new Fail('failed', `path leads out of the mirror folder: ${p}`);
  }
}

// Makes p a real folder. A link or a file standing anywhere on the way is removed itself, never entered.
function ensureRealDir(at, p) {
  let cur = at.data;
  fs.mkdirSync(cur, { recursive: true });
  for (const seg of path.relative(at.data, p).split(path.sep)) {
    cur = path.join(cur, seg);
    const st = lstatOrNull(cur);
    if (st && st.isDirectory()) continue;
    if (cur !== at.deps) guard(at, cur, { leafLinkOk: true });
    if (st) {
      if (st.isSymbolicLink()) unlinkLink(cur);
      else fs.unlinkSync(cur);
    }
    try {
      fs.mkdirSync(cur);
    } catch (e) {
      // another hub made the same folder a moment before: fine when it is a real folder
      const now = lstatOrNull(cur);
      if (e.code !== 'EEXIST' || !now || !now.isDirectory()) throw e;
    }
  }
}

async function unlinkAny(p, st) {
  if (st.isSymbolicLink()) {
    unlinkLink(p);
    return;
  }
  try {
    await fsp.unlink(p);
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    await fsp.chmod(p, 0o600);
    await fsp.unlink(p);
  }
}

async function removeNode(p) {
  const st = lstatOrNull(p);
  if (!st) return;
  if (!st.isDirectory()) {
    await unlinkAny(p, st);
    return;
  }
  for (const name of await fsp.readdir(p)) await removeNode(path.join(p, name));
  await fsp.rmdir(p);
}

// Removes p inside deps. Links are unlinked, never entered.
async function removeTree(at, p) {
  guard(at, p, { leafLinkOk: true });
  await removeNode(p);
}

// ---- time ----

const checkStop = (signal) => {
  if (signal && signal.aborted) throw new Fail('time', 'stopped');
};

const checkTime = (S) => {
  checkStop(S.signal);
  if (Date.now() >= S.deadline) throw new Fail('time', 'the time limit is over');
};

// ---- walking ----

// Every node under base by 'a/b/c' path, parents before children. Links are listed, never followed.
// bad (source only): unreadable paths go there as {sub, msg}, a folder as 'a/b/'. Without it, errors throw.
async function walk(S, base, bad = null) {
  const out = new Map();
  const visit = async (dir, prefix) => {
    let names;
    if (bad && prefix) {
      try {
        names = (await fsp.readdir(dir)).sort();
      } catch (e) {
        bad.push({ sub: prefix, msg: e.message });
        return;
      }
    } else {
      names = (await fsp.readdir(dir)).sort();
    }
    for (const name of names) {
      checkTime(S);
      const abs = path.join(dir, name);
      const sub = prefix + name;
      let st;
      try {
        st = await fsp.lstat(abs);
      } catch (e) {
        if (isEnoent(e)) continue;
        if (!bad) throw e;
        bad.push({ sub, msg: e.message });
        continue;
      }
      const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
      if (kind === 'other') continue;
      out.set(sub, { abs, kind, st });
      if (kind === 'dir') await visit(abs, `${sub}/`);
    }
  };
  await visit(base, '');
  return out;
}

// ---- links of the source ----

// Full resolution of an absolute path, also for dangling ones. `seen` = every link met on the way.
function resolveAll(p) {
  const split = (abs) => {
    const { root } = path.parse(abs);
    return { root, segs: abs.slice(root.length).split(path.sep).filter(Boolean) };
  };
  let { root: cur, segs } = split(p);
  const seen = [];
  while (segs.length) {
    const next = path.join(cur, segs.shift());
    let target = null;
    try {
      if (fs.lstatSync(next).isSymbolicLink()) target = fs.readlinkSync(next);
    } catch {
      return { final: path.join(next, ...segs), seen };
    }
    if (target === null) {
      cur = next;
      continue;
    }
    seen.push(next);
    if (seen.length > MAX_HOPS) return null;
    const s = split(path.resolve(cur, target));
    cur = s.root;
    segs = s.segs.concat(segs);
  }
  return { final: cur, seen };
}

// Where the link of the mirror must point for the source link `src` (a link in the folder top, rel 'a/b'):
// {target, type}, {target, type, external: real} for a file outside the project that the white list allows,
// or {skip: reason}. The real target is taken by realpath: the lexical path lies on `dirlink/..`.
function mapLink(S, src, top) {
  const full = resolveAll(src);
  if (!full) return { skip: 'loop' };
  const hops = [];
  for (let cur = src; hops.length <= MAX_HOPS;) {
    let target;
    try {
      if (!fs.lstatSync(cur).isSymbolicLink()) break;
      target = fs.readlinkSync(cur);
    } catch {
      break;
    }
    cur = path.resolve(path.dirname(cur), target);
    hops.push(cur);
  }
  if (!hops.length) return { skip: 'unreadable' };

  const inProject = (p) => within(S.realRoot, p, S.win);
  // the place inside a mirrored folder that stands for p, or null
  const inMirror = (p) => {
    if (!inProject(p)) return null;
    const rel = p.slice(S.realRoot.length + 1).split(path.sep).join('/');
    for (const r of S.tops) {
      const head = rel.slice(0, r.length);
      if (fold(head, S.win) === fold(r, S.win) && (rel.length === r.length || rel[r.length] === '/')) {
        return path.join(S.at.t, r, rel.slice(r.length));
      }
    }
    return null;
  };

  let real;
  try {
    real = fs.realpathSync.native(src);
  } catch {
    real = full.final; // dangling: nothing to read behind it
  }
  let st = null;
  try {
    st = fs.statSync(real);
  } catch {
    st = null;
  }
  const type = st && !st.isDirectory() ? 'file' : 'dir';
  if (within(S.at.data, real, S.win) || within(S.at.data, full.final, S.win)) return { skip: 'hub_data' };
  if (inProject(full.final) || inProject(real)) {
    // inside the project (lexically or really): the link points into the mirror or cur, never outside
    const at = inProject(real) ? real : full.final;
    const mapped = inMirror(hops[0]) || inMirror(at);
    if (mapped) return { target: mapped, type };
    return { target: path.join(S.at.cur, at.slice(S.realRoot.length + 1)), type };
  }
  // outside the project: only a file that the white list allows is copied (the link stays only for a kept interpreter)
  if (!st || !st.isFile()) return { skip: 'outside_project' };
  if (!top || !allowedOutside({ realRoot: S.realRoot, top, real, platform: S.win ? 'win32' : 'linux' })) {
    return { skip: 'outside_project' };
  }
  return { target: real, type: 'file', external: real };
}

// Still the same file, a real one, and still allowed: checked on the open fd and the path (no swap in between).
function externalStill(S, ext, top, fst) {
  try {
    if (fs.realpathSync.native(ext) !== ext) return false;
    const l = fs.lstatSync(ext, { bigint: true });
    if (!l.isFile() || l.dev !== fst.dev || l.ino !== fst.ino) return false;
    return allowedOutside({ realRoot: S.realRoot, top, real: ext, platform: S.win ? 'win32' : 'linux' });
  } catch {
    return false;
  }
}

// Copies the allowed external file ext into the new file dst: only from the fd that was checked. False (nothing written)
// when the file is no longer the allowed one.
async function copyExternal(S, ext, top, dst) {
  const src = await fsp.open(ext, 'r');
  try {
    const fst = await src.stat({ bigint: true });
    if (!externalStill(S, ext, top, fst)) return false;
    const w = await fsp.open(dst, 'wx');
    try {
      const buf = Buffer.alloc(SCAN_CHUNK);
      for (;;) {
        checkTime(S);
        const { bytesRead } = await src.read(buf, 0, buf.length, null);
        if (!bytesRead) break;
        for (let off = 0; off < bytesRead;) {
          const { bytesWritten } = await w.write(buf, off, bytesRead - off);
          off += bytesWritten;
        }
      }
    } finally {
      await w.close();
    }
    return true;
  } finally {
    await src.close();
  }
}

function sameTarget(S, a, b) {
  const norm = (p) => fold(path.resolve(p), S.win);
  return norm(a) === norm(b);
}

// ---- venv ----

// Paths of the owner that must not survive inside a venv, each with its replacement in the same spelling.
function venvRules(S) {
  const pairs = S.tops.map((r) => [path.join(S.realRoot, r), path.join(S.at.t, r)]);
  pairs.push([S.realRoot, S.at.cur]);
  const lat = (s, enc = 'utf8') => Buffer.from(s, enc).toString('latin1');
  const text = new Map();
  const bin = new Set();
  const forms = [
    (p) => p,
    (p) => p.replace(/\\/g, '/'),
    (p) => p.replace(/\\/g, '\\\\'),
    (p) => p.replace(/\//g, '\\'),
    (p) => encodeURI(p.replace(/\\/g, '/')),
  ];
  for (const [from, to] of pairs) {
    for (const form of forms) {
      const f = form(from);
      const key = fold(lat(f), S.win);
      if (!text.has(key)) text.set(key, lat(form(to)));
      for (const enc of ['utf8', 'utf16le']) bin.add(fold(lat(f, enc), S.win));
    }
  }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alts = [...text.keys()].sort((a, b) => b.length - a.length).map(esc).join('|');
  return {
    text,
    bin: [...bin],
    re: new RegExp(`(?<![A-Za-z0-9_-])(?:${alts})(?![A-Za-z0-9_.-])`, S.win ? 'gi' : 'g'),
    overlap: Math.max(...[...bin].map((n) => n.length)),
  };
}

async function scanFile(S, file) {
  const res = { nul: false, hit: false, head: '' };
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(SCAN_CHUNK);
    let tail = '';
    let first = true;
    for (;;) {
      checkTime(S);
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      const chunk = buf.toString('latin1', 0, bytesRead);
      if (first) res.head = chunk.slice(0, 2);
      first = false;
      if (chunk.includes('\0')) res.nul = true;
      if (!res.hit) {
        const hay = tail + fold(chunk, S.win);
        res.hit = S.rules.bin.some((n) => hay.includes(n));
        tail = hay.slice(-S.rules.overlap);
      }
    }
  } finally {
    await fh.close();
  }
  return res;
}

function isTextCandidate(name, head) {
  return head === '#!' || /^activate/i.test(name) || /\.(pth|egg-link)$/i.test(name)
    || name.startsWith('__editable__')
    || name === 'direct_url.json' || name === 'pyvenv.cfg';
}

// ---- manifest and meta ----

function readJson(file) {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

async function writeJson(at, file, value) {
  const tmp = `${file}.tmp`;
  await removeTree(at, tmp);
  await fsp.writeFile(tmp, JSON.stringify(value), { flag: 'wx' });
  const st = lstatOrNull(file);
  if (st && st.isDirectory()) await removeTree(at, file);
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (e) {
      if (!BUSY_CODES.has(e.code) || i >= RETRY_MS.length) throw e;
      await new Promise((r) => setTimeout(r, RETRY_MS[i]));
    }
  }
}

// ---- robocopy ----

function runRobocopy(args, { timeoutMs, signal }) {
  return new Promise((resolve) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Robocopy.exe');
    let timedOut = false;
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      resolve({ code: null, error });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, Math.min(timeoutMs, 2 ** 31 - 1));
    const stop = () => child.kill();
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    let error = null;
    child.on('error', (e) => {
      error = e;
    });
    // resolved only when the process is gone: nothing may write into the mirror after this
    child.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', stop);
      resolve({ code, timedOut, error });
    });
  });
}

// ---- one folder ----

// rec.x: not put into the mirror. LAUNCHER is named to the caller, CACHE (.pyc) is not.
const LAUNCHER = 1;
const CACHE = 2;

const isFresh = (S, rec, src, dst) => !!rec && !!rec.s && rec.s[0] === src.st.size && rec.s[1] === src.st.mtimeMs
  && (rec.x
    ? !dst
    : !!dst && dst.kind === 'file' && dst.st.nlink === 1 && !!rec.d && rec.d[0] === dst.st.size
      && rec.d[1] === dst.st.mtimeMs && rec.d[2] === dst.st.ctimeMs);

const fingerprint = (src, d) => ({ s: [src.st.size, src.st.mtimeMs], d: [d.size, d.mtimeMs, d.ctimeMs] });

// Reads the source file whole, in chunks. Throws when it cannot be read (time included).
async function probeSource(S, abs) {
  const fh = await fsp.open(abs, 'r');
  try {
    const buf = Buffer.alloc(SCAN_CHUNK);
    for (;;) {
      checkTime(S);
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
    }
  } finally {
    await fh.close();
  }
}

// The error of the probe when the source is unreadable, null when it can be read. Time is thrown.
async function unreadableWhy(S, abs) {
  try {
    await probeSource(S, abs);
    return null;
  } catch (e) {
    if (e instanceof Fail && e.reason === 'time') throw e;
    return e;
  }
}

// More than maxUnreadable files of one folder cannot be read: the folder fails.
function checkUnreadable(S, rel, bad) {
  if (bad.length > S.maxUnreadable) {
    throw new Fail('failed', `${bad.length} files cannot be read, first: ${rel}/${bad[0].sub}: ${bad[0].msg}`);
  }
}

// null: an external file is no longer the allowed one, nothing is written (the caller skips it)
async function copyOne(S, venv, sub, src, dstPath) {
  guard(S.at, dstPath);
  if (src.external) {
    if (!(await copyExternal(S, src.abs, src.top, dstPath))) return null;
  } else if (venv) {
    const info = await scanFile(S, src.abs);
    if (info.hit && info.nul) {
      // sub is relative to the venv: only files standing right in Scripts/ or bin/ are launchers
      const x = /\.pyc$/i.test(sub) ? CACHE : /^(scripts|bin)\/[^/]+$/i.test(sub) ? LAUNCHER : 0;
      if (x) return { s: [src.st.size, src.st.mtimeMs], x };
    }
    if (info.hit && !info.nul && isTextCandidate(path.basename(sub), info.head)) {
      const text = (await fsp.readFile(src.abs)).toString('latin1');
      const out = text.replace(S.rules.re, (m) => S.rules.text.get(fold(m, S.win)) || m);
      await fsp.writeFile(dstPath, Buffer.from(out, 'latin1'), { flag: 'wx' });
    } else {
      await fsp.copyFile(src.abs, dstPath, fs.constants.COPYFILE_EXCL);
    }
  } else {
    await fsp.copyFile(src.abs, dstPath, fs.constants.COPYFILE_EXCL);
  }
  await fsp.chmod(dstPath, (src.st.mode & 0o777) | 0o200);
  await fsp.utimes(dstPath, src.st.atimeMs / 1000, src.st.mtimeMs / 1000);
  return fingerprint(src, await fsp.lstat(dstPath));
}

// ---- interpreters from outside the project ----

const INTERPRETER = /^(python|pypy)(\d+(\.\d+)*)?t?(\.exe)?$/i;
const PROBE_MS = 20000;

// An interpreter that comes from outside a venv (bin/ or Scripts/) is copied only when the copy starts.
const isInterpreter = (venv, sub, abs) => venv && /^(bin|scripts)\//i.test(sub) && INTERPRETER.test(path.basename(abs));

// Runs exe with a trivial script: {code, timedOut}. Resolved only when the process is gone.
function probeRun(exe, { timeoutMs, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, ['-I', '-S', '-c', 'import encodings, sys'], { stdio: 'ignore', windowsHide: true });
    } catch {
      resolve({ code: null, timedOut: false });
      return;
    }
    let timedOut = false;
    let done = false;
    const stop = () => child.kill();
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, Math.min(timeoutMs, 2 ** 31 - 1));
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', stop);
      resolve({ code, timedOut });
    };
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

// True when a copy of exe starts. The copy lives in <deps>/<key>/probe with its own pyvenv.cfg (home = its folder),
// so nothing of the project takes part. null: exe is no longer the allowed file (nothing written).
// Stopped by the signal or by the time limit: Fail('time').
async function probeInterpreter(S, exe, top) {
  const dir = path.join(S.at.dir, 'probe');
  const bin = path.join(dir, 'bin');
  const copy = path.join(bin, path.basename(exe));
  await removeTree(S.at, dir);
  try {
    ensureRealDir(S.at, bin);
    await fsp.writeFile(path.join(dir, 'pyvenv.cfg'), `home = ${path.dirname(exe)}\n`, { flag: 'wx' });
    if (!(await copyExternal(S, exe, top, copy))) return null;
    await fsp.chmod(copy, 0o755);
    guard(S.at, copy);
    const byDeadline = S.deadline - Date.now() <= PROBE_MS;
    const r = await probeRun(copy, { timeoutMs: Math.min(PROBE_MS, Math.max(0, S.deadline - Date.now())), signal: S.signal });
    checkTime(S);
    if (r.timedOut && byDeadline) throw new Fail('time', 'the time limit is over');
    return r.code === 0;
  } finally {
    await removeTree(S.at, dir);
  }
}

// The source folder of rel: every part of the way must be a real folder of the project.
function sourceDir(S, rel) {
  let cur = S.realRoot;
  for (const seg of rel.split('/')) {
    cur = path.join(cur, seg);
    const st = lstatOrNull(cur);
    if (!st) return null;
    if (st.isSymbolicLink()) throw new Fail('failed', `the source is a link: ${cur}`);
    if (!st.isDirectory()) throw new Fail('failed', `the source is not a folder: ${cur}`);
  }
  return cur;
}

// true when the link ends in a folder (a dangling or unreadable link does not)
function isDirTarget(abs) {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

// Puts the link of the mirror for the source link abs (in the folder top) at dstPath; d is what stands there now.
async function linkEntry(S, top, shown, abs, d, dstPath) {
  const want = mapLink(S, abs, top);
  if (want.skip) {
    S.skipped.push({ path: shown, reason: want.skip });
    if (d) await removeTree(S.at, dstPath);
    return;
  }
  if (d && d.kind === 'link' && sameTarget(S, path.resolve(path.dirname(dstPath), fs.readlinkSync(dstPath)), want.target)) return;
  if (d) await removeTree(S.at, dstPath);
  guard(S.at, dstPath, { leafLinkOk: true });
  try {
    fs.symlinkSync(want.target, dstPath, want.type === 'file' ? 'file' : S.win ? 'junction' : 'dir');
  } catch (e) {
    // Windows without the right to make file links
    if (!(S.win && want.type === 'file' && e.code === 'EPERM')) throw e;
    S.skipped.push({ path: shown, reason: 'no_symlink_right' });
  }
}

async function syncRel(S, rel) {
  checkTime(S);
  const src = sourceDir(S, rel);
  const dst = path.join(S.at.t, rel);
  if (!src) {
    ensureRealDir(S.at, path.dirname(dst));
    await removeTree(S.at, dst);
    delete S.manifest.rels[rel];
    throw new Fail('failed', 'the source folder is missing');
  }
  ensureRealDir(S.at, dst);
  const venv = VENV_NAMES.has(path.basename(rel).toLowerCase());
  const entry = S.manifest.rels[rel] || { complete: false, pending: false, files: {} };
  S.manifest.rels[rel] = entry;
  const old = new Map(Object.entries(entry.files || {}));
  const files = new Map(old);

  const bad = [];
  const from = await walk(S, src, bad);
  checkUnreadable(S, rel, bad);
  // robocopy follows a link to a file and copies its content: with such a link in the folder the bulk goes by the pass below
  const fileLink = [...from.values()].some((n) => n.kind === 'link' && !isDirTarget(n.abs));
  // a link to a file outside the project: the file itself is copied (a stale link stays a link if it is gone)
  for (const [sub, n] of from) {
    if (n.kind !== 'link') continue;
    const want = mapLink(S, n.abs, rel);
    if (!want.external) continue;
    try {
      const st = fs.statSync(want.external);
      if (st.isFile()) from.set(sub, { abs: want.external, kind: 'file', st, external: true, link: n.abs, top: rel });
    } catch {
      // stays a link
    }
  }
  let have = await walk(S, dst);
  let need = 0;
  for (const [sub, n] of from) {
    if (n.kind === 'file' && !isFresh(S, old.get(sub), n, have.get(sub))) need += n.st.size;
  }
  if (need > 0) {
    const fsInfo = await S.statfs(dst);
    if (fsInfo.bavail * fsInfo.bsize < need + S.reserveBytes) {
      throw new Fail('space', `not enough free space: ${need} bytes needed plus ${S.reserveBytes} in reserve`);
    }
  }

  // first copy on Windows: robocopy brings the bulk, the pass below checks everything
  let rcCode = 0;
  if (S.win && !venv && !entry.complete && !fileLink) {
    // robocopy follows links standing in the destination and writes over hardlinks: clear both first
    for (const [sub, n] of have) {
      if (n.kind !== 'link' && !(n.kind === 'file' && n.st.nlink > 1)) continue;
      await removeTree(S.at, path.join(dst, sub));
      have.delete(sub);
    }
    entry.pending = true;
    await writeJson(S.at, S.manifestFile, S.manifest);
    checkTime(S);
    guard(S.at, dst);
    const r = await S.robocopy([src, dst, ...ROBOCOPY_FLAGS], { timeoutMs: Math.max(1, S.deadline - Date.now()), signal: S.signal });
    checkTime(S);
    if (r && r.timedOut) throw new Fail('time', 'robocopy did not finish in time');
    // 8..15: a file was busy; the pass below decides (no unreadable file found there = failure)
    if (!r || r.error || typeof r.code !== 'number' || r.code < 0 || r.code >= 16) {
      throw new Fail('failed', `robocopy failed: ${(r && r.error && r.error.message) || `exit code ${r && r.code}`}`);
    }
    if (r.code >= 8) rcCode = r.code;
    ensureRealDir(S.at, dst);
    have = await walk(S, dst);
  }

  // what must not be there goes first, so that nothing is created through it
  const removed = [];
  for (const [sub, n] of have) {
    checkTime(S);
    if (removed.some((d) => sub.startsWith(d))) {
      have.delete(sub);
      continue;
    }
    const s = from.get(sub);
    if (s && s.kind === n.kind) continue;
    await removeTree(S.at, path.join(dst, sub));
    have.delete(sub);
    if (n.kind === 'dir') removed.push(`${sub}/`);
  }
  for (const sub of [...files.keys()]) {
    const s = from.get(sub);
    if (!s || s.kind !== 'file') files.delete(sub);
  }

  let error = null;
  try {
    for (const [sub, n] of from) {
      checkTime(S);
      const dstPath = path.join(dst, sub);
      const shown = `${rel}/${sub}`;
      let d = have.get(sub);
      try {
        if (n.kind === 'dir') {
          if (!d) {
            guard(S.at, dstPath);
            await fsp.mkdir(dstPath);
          }
        } else if (n.kind === 'link') {
          await linkEntry(S, rel, shown, n.abs, d, dstPath);
        } else {
          let rec = files.get(sub);
          // left by robocopy (same size and time as the source): taken as is; never for a file from outside
          if (!rec && !n.external && entry.pending && d && d.st.nlink === 1 && d.st.size === n.st.size
            && Math.abs(d.st.mtimeMs - n.st.mtimeMs) < 2) {
            rec = fingerprint(n, d.st);
            files.set(sub, rec);
          }
          if (!isFresh(S, rec, n, d)) {
            files.delete(sub);
            if (n.external && isInterpreter(venv, sub, n.abs)) {
              const ok = await probeInterpreter(S, n.abs, rel);
              if (ok === null) {
                S.skipped.push({ path: shown, reason: 'outside_project' });
                continue;
              }
              if (!ok) {
                // the copy would not start (it finds its libraries by the old place): the link stays, as before
                S.keptLinks.push(shown);
                await linkEntry(S, rel, shown, n.link, d, dstPath);
                continue;
              }
            }
            if (d) await removeTree(S.at, dstPath);
            rec = await copyOne(S, venv && !n.external, sub, n, dstPath);
            if (!rec) {
              S.skipped.push({ path: shown, reason: 'outside_project' });
              continue;
            }
            files.set(sub, rec);
          }
          if (rec.x === LAUNCHER) S.launchers.push(shown);
        }
      } catch (e) {
        if (e instanceof Fail && e.reason === 'time') throw e;
        // the probe cannot read the source file: the source is at fault, the folder goes on
        const why = n.kind === 'file' && !(e instanceof Fail) && e.code !== 'ENOSPC' ? await unreadableWhy(S, n.abs) : null;
        if (why) {
          files.delete(sub);
          await removeTree(S.at, dstPath);
          bad.push({ sub, msg: why.message });
          checkUnreadable(S, rel, bad);
          continue;
        }
        const fail = e instanceof Fail ? e : new Fail(e.code === 'ENOSPC' ? 'space' : 'failed', `${shown}: ${e.message}`);
        if (fail.reason === 'space') throw fail;
        error = error || fail;
      }
    }
    if (error) throw error;
    if (rcCode && !bad.length) throw new Fail('failed', `robocopy failed: exit code ${rcCode}`);
    entry.complete = true;
    entry.pending = false;
  } finally {
    entry.files = Object.fromEntries(files);
  }
  return bad.map((x) => `${rel}/${x.sub}`);
}

// Removes from t everything that does not lead to a mirrored folder.
async function prune(S, dir, prefix) {
  for (const name of await fsp.readdir(dir)) {
    const rel = prefix + name;
    const abs = path.join(dir, name);
    const f = fold(rel, S.win);
    if (S.tops.some((r) => fold(r, S.win) === f)) continue;
    const st = lstatOrNull(abs);
    if (st && st.isDirectory() && S.tops.some((r) => fold(r, S.win).startsWith(`${f}/`))) await prune(S, abs, `${rel}/`);
    else await removeTree(S.at, abs);
  }
}

// ---- API ----

// 'a/b' form of a rel, or null when it is not a plain relative path.
function cleanRel(rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return null;
  const segs = rel.split(/[\\/]/).filter(Boolean);
  if (!segs.length || segs.some((s) => s === '.' || s === '..' || s.includes(':') || s.includes('\0'))) return null;
  return segs.join('/');
}

const busy = new Map(); // one run at a time per mirror

async function ensureMirror(opts) {
  const started = Date.now();
  const res = { ok: [], failed: [], skippedLinks: [], removedLaunchers: [], keptLinks: [], unreadable: [], bytes: 0, announce: false, ms: 0 };
  const rels = opts && Array.isArray(opts.rels) ? opts.rels : [];
  try {
    const key = mirrorRoot(opts.dataDir, opts.realRoot);
    const run = (busy.get(key) || Promise.resolve()).then(() => mirror(opts, rels, started, res));
    const tail = run.catch(() => {});
    busy.set(key, tail);
    try {
      await run;
    } finally {
      if (busy.get(key) === tail) busy.delete(key);
    }
  } catch (e) {
    const done = new Set([...res.ok, ...res.failed].map((x) => x.rel));
    for (const rel of rels) {
      if (!done.has(rel)) res.failed.push({ rel, reason: (e && e.reason) || 'failed', detail: String(e && e.message) });
    }
  }
  res.ms = Date.now() - started;
  return res;
}

async function mirror({
  dataDir, realRoot, maxMs = 600000, reserveBytes = 500 * 1024 * 1024, platform = process.platform,
  spawnRobocopy = runRobocopy, statfs = (p) => fsp.statfs(p), signal, lockWaitMs, maxUnreadable = 20,
}, rels, started, res) {
  if (typeof dataDir !== 'string' || !dataDir || typeof realRoot !== 'string' || !path.isAbsolute(realRoot)) {
    throw new Fail('failed', 'dataDir and realRoot are required');
  }
  const win = platform === 'win32';
  const at = place(dataDir, realRoot);
  if (within(realRoot, at.data, win) || within(at.data, realRoot, win)) {
    throw new Fail('failed', 'the data folder and the project must be outside each other');
  }
  if (!fs.statSync(realRoot).isDirectory()) throw new Fail('failed', 'the project is not a folder');

  const wanted = [];
  for (const rel of rels) {
    const clean = cleanRel(rel);
    if (clean) wanted.push({ rel, clean });
    else res.failed.push({ rel, reason: 'failed', detail: 'bad relative path' });
  }
  // a folder inside another mirrored folder is covered by the outer one
  const tops = [];
  const coverOf = (c) => tops.find((t) => fold(c, win) === fold(t, win) || fold(c, win).startsWith(`${fold(t, win)}/`));
  for (const c of wanted.map((w) => w.clean).sort((a, b) => a.length - b.length)) {
    if (coverOf(c) === undefined) tops.push(c);
  }

  checkStop(signal);
  ensureRealDir(at, at.dir);
  const sc = lockOf();
  const lock = await takeMirrorLock(at, lockWaitMs === undefined ? started + maxMs - Date.now() : lockWaitMs, signal);
  try {
    ensureRealDir(at, at.t);
    const metaFile = path.join(at.dir, 'meta.json');
    const manifestFile = path.join(at.dir, 'manifest.json');
    const meta = readJson(metaFile) || {};
    const manifest = readJson(manifestFile) || {};
    if (!manifest.rels || typeof manifest.rels !== 'object') manifest.rels = {};
    const S = {
      at, realRoot, win, tops, signal, manifest, manifestFile, reserveBytes, statfs, robocopy: spawnRobocopy, maxUnreadable,
      deadline: started + maxMs, skipped: res.skippedLinks, launchers: res.removedLaunchers, keptLinks: res.keptLinks,
    };
    S.rules = venvRules(S);
    const notified = meta.notified === true;
    // meta goes first: cleanupMirrors can then remove even a half made mirror
    await writeJson(at, metaFile, { root: realRoot, notified, bytes: meta.bytes || 0 });

    await prune(S, at.t, '');
    for (const rel of Object.keys(manifest.rels)) if (!tops.includes(rel)) delete manifest.rels[rel];

    const failed = new Map();
    for (const rel of tops) {
      try {
        res.unreadable.push(...await syncRel(S, rel));
      } catch (e) {
        const reason = e instanceof Fail ? e.reason : e.code === 'ENOSPC' ? 'space' : 'failed';
        failed.set(rel, { reason, detail: e.message });
      }
      await writeJson(at, manifestFile, manifest);
    }
    for (const { rel, clean } of wanted) {
      const f = failed.get(coverOf(clean));
      const dir = path.join(at.t, clean);
      if (f) res.failed.push({ rel, ...f });
      else if (lstatOrNull(dir)) res.ok.push({ rel, dir });
      else res.failed.push({ rel, reason: 'failed', detail: 'the source folder is missing' });
    }

    for (const entry of Object.values(manifest.rels)) {
      for (const rec of Object.values(entry.files || {})) if (rec.d) res.bytes += rec.d[0];
    }
    res.announce = !notified && res.ok.length > 0 && !res.failed.some((f) => f.reason === 'time');
    await writeJson(at, metaFile, { root: realRoot, notified: notified || res.announce, bytes: res.bytes });
  } finally {
    sc.releaseLock(lock);
  }
}

// swarmcopy requires this module at load time, so it is required on call.
const lockOf = () => require('./swarmcopy');

// The lock of the mirror: <mirror>/lock. A link or a folder standing there is removed first, never entered as a lock.
async function takeMirrorLock(at, waitMs, signal) {
  const file = path.join(at.dir, 'lock');
  const st = lstatOrNull(file);
  if (st && (st.isSymbolicLink() || st.isDirectory())) await removeTree(at, file);
  const lock = await lockOf().acquireLockFile(file, Math.max(0, waitMs), signal);
  if (!lock) throw new Fail('time', 'another hub is preparing the dependencies');
  return lock;
}

// Points <mirror>/cur at the folder of the active copy.
function pointAt({ dataDir, realRoot, copyDir, platform = process.platform }) {
  const win = platform === 'win32';
  const at = place(dataDir, realRoot);
  const target = path.resolve(copyDir);
  const real = realpathNearest(target);
  if (within(realRoot, real, win) || within(real, realRoot, win)) {
    throw new Error('pointAt: the copy folder must be outside the project');
  }
  ensureRealDir(at, at.dir);
  guard(at, at.cur, { leafLinkOk: true });
  const st = lstatOrNull(at.cur);
  if (st) {
    if (st.isSymbolicLink()) unlinkLink(at.cur);
    else removeSync(at.cur);
  }
  fs.symlinkSync(target, at.cur, win ? 'junction' : 'dir');
  return at.cur;
}

// Removes one node without following links.
function removeSync(p) {
  const st = lstatOrNull(p);
  if (!st) return;
  if (st.isSymbolicLink()) unlinkLink(p);
  else if (st.isDirectory()) {
    for (const name of fs.readdirSync(p)) removeSync(path.join(p, name));
    fs.rmdirSync(p);
  } else {
    try {
      fs.unlinkSync(p);
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      fs.chmodSync(p, 0o600);
      fs.unlinkSync(p);
    }
  }
}

function unlinkAllLinks(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const st = lstatOrNull(p);
    if (!st) continue;
    if (st.isSymbolicLink()) unlinkLink(p);
    else if (st.isDirectory()) unlinkAllLinks(p);
  }
}

// A lock of a live process: the mirror is in use.
function heldLive(dir) {
  const h = readJson(path.join(dir, 'lock'));
  return !!h && lockOf().holderAlive(h);
}

// meta.json rewritten through a tmp file and rename; the other fields stay.
function writeMetaSync(data, deps, dir, meta, missingSince) {
  guard({ data, deps }, dir);
  const next = { ...meta };
  if (missingSince === undefined) delete next.missingSince;
  else next.missingSince = missingSince;
  const file = path.join(dir, 'meta.json');
  const tmp = `${file}.tmp`;
  removeSync(tmp);
  fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx' });
  fs.renameSync(tmp, file);
}

// Removes the mirrors of projects whose folder has been gone for graceMs (a disk pulled out is not a removal at once).
function cleanupMirrors({ dataDir, graceMs = 14 * 24 * 3600 * 1000, now = Date.now() }) {
  let removed = 0;
  let deps;
  let names;
  const data = realpathNearest(dataDir);
  try {
    deps = path.join(data, 'deps');
    if (!fs.lstatSync(deps).isDirectory()) return { removed };
    names = fs.readdirSync(deps);
  } catch {
    return { removed };
  }
  for (const name of names) {
    try {
      const dir = path.join(deps, name);
      if (!fs.lstatSync(dir).isDirectory()) continue;
      const meta = readJson(path.join(dir, 'meta.json'));
      if (!meta || typeof meta.root !== 'string' || !path.isAbsolute(meta.root) || rootKey(meta.root) !== name) continue;
      if (busy.has(path.join(path.resolve(dataDir), 'deps', name)) || heldLive(dir)) continue;
      if (lstatOrNull(meta.root)) {
        // the project is back: the count of missing days starts again
        if (meta.missingSince !== undefined) writeMetaSync(data, deps, dir, meta, undefined);
        continue;
      }
      const since = typeof meta.missingSince === 'number' && meta.missingSince <= now ? meta.missingSince : null;
      if (since === null && graceMs > 0) {
        writeMetaSync(data, deps, dir, meta, now);
        continue;
      }
      if (since !== null && now - since < graceMs) continue;
      guard({ data, deps }, dir);
      unlinkAllLinks(dir);
      removeSync(dir);
      removed += 1;
    } catch {
      // not removed: keep going with the next mirror
    }
  }
  return { removed };
}

module.exports = { ensureMirror, pointAt, cleanupMirrors, mirrorRoot };
