'use strict';
// the white list of files outside the project that the swarm mirror may copy (see mapLink in swarmmirror.js).
// Anything that is not matched here is refused. pyvenv.cfg and .modules.yaml are written by the project, so they are
// not trusted: the structure of the install and of the store is checked on disk. Any error means refused.
const fs = require('fs');
const path = require('path');

const PY_EXE = /^(python|pypy)(\d+(\.\d+)*)?t?(\.exe)?$/i;
const PY_LIB = /\.(py|pyi|pyc|so|pyd|dll|dylib|zip)$/i;
const PY_VER_DIR = /^python\d+\.\d+$/;
const HEX2 = /^[0-9a-f]{2}$/i;
const HEX_NAME = /^[0-9a-f]{30,}(-exec)?$/i;
const STORE_VER = /^v\d+$/;
const VENV_NAMES = new Set(['.venv', 'venv']);

// True when the file real may be copied into the mirror for the folder top (rel 'a/b'). Errors and doubts are false.
// real must be the real path of the target; realRoot is the project folder; platform 'win32' or anything else.
function allowedOutside({ realRoot, top, real, platform = process.platform } = {}) {
  try {
    return check({ realRoot, top, real, platform }) === true;
  } catch {
    return false;
  }
}

function check({ realRoot, top, real, platform }) {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  if (typeof realRoot !== 'string' || typeof top !== 'string' || typeof real !== 'string') return false;
  if (!P.isAbsolute(realRoot) || !P.isAbsolute(real)) return false;
  const rootReal = fs.realpathSync.native(realRoot);
  if (within(P, realRoot, real) || within(P, rootReal, real)) return false; // inside the project: never outside
  if (!isFile(real)) return false;
  const segs = top.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return false;
  const topAbs = P.join(realRoot, ...segs);
  const base = segs[segs.length - 1];
  if (VENV_NAMES.has(base.toLowerCase())) return venvRule(P, realRoot, topAbs, real, win);
  if (base === 'node_modules') return nodeModulesRule(P, realRoot, topAbs, real);
  return false;
}

// ---- helpers ----

function within(P, base, p) {
  const r = P.relative(base, p);
  return r === '' || (r.split(P.sep)[0] !== '..' && !P.isAbsolute(r));
}

function isFile(p) {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isExe(p, win) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && (win || (st.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

// names of the folders (links followed) inside d; [] when d cannot be read
function dirsIn(d) {
  try {
    return fs.readdirSync(d).filter((n) => isDir(path.join(d, n)));
  } catch {
    return [];
  }
}

function namesIn(d) {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
}

// value of key from a pyvenv.cfg, .modules.yaml (YAML line) or JSON object: a string, or null
function field(text, key) {
  let obj = null;
  try {
    obj = JSON.parse(text);
  } catch {
    obj = null;
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const v = obj[key];
    return typeof v === 'string' && v ? v : null;
  }
  const m = new RegExp(`^\\s*${key}\\s*:\\s*(.*?)\\s*$`, 'm').exec(text);
  if (!m) return null;
  const v = m[1].replace(/^["']|["']$/g, '');
  return v || null;
}

// ---- venv: the interpreter and the library of its install ----

function venvRule(P, realRoot, topAbs, real, win) {
  const cfg = P.join(topAbs, 'pyvenv.cfg');
  if (!isFile(cfg)) return false;
  const text = fs.readFileSync(cfg, 'utf8');
  const homes = [...text.matchAll(/^\s*home\s*=\s*(.*?)\s*$/gim)].map((m) => m[1]);
  if (homes.length !== 1 || !homes[0] || !P.isAbsolute(homes[0])) return false;
  const home = fs.realpathSync.native(homes[0]);
  if (!P.isAbsolute(home) || within(P, realRoot, home)) return false;
  const inst = win ? winInstall(P, home) : posixInstall(P, home, win);
  if (!inst) return false;
  const same = (a, b) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
  const dir = P.dirname(real);
  const name = P.basename(real);
  // (1) the interpreter itself
  if (same(dir, inst.bin) && PY_EXE.test(name)) return true;
  // (2) the library: inside the version folder, not in site-packages or dist-packages
  if (PY_LIB.test(name)) {
    for (const lib of inst.libs) {
      if (!within(P, lib, real)) continue;
      const parts = P.relative(lib, real).split(P.sep).map((s) => s.toLowerCase());
      if (parts.includes('site-packages') || parts.includes('dist-packages')) return false;
      return true;
    }
  }
  // (3) the shared library of the interpreter
  if (inst.shared && same(dir, inst.shared)) {
    if (win ? /^python.*\.dll$/i.test(name) : /^libpython/i.test(name)) return true;
  }
  return false;
}

// POSIX install: <prefix>/bin/python*, <prefix>/lib/pythonX.Y/os.py
function posixInstall(P, home, win) {
  if (P.basename(home) !== 'bin') return null;
  const prefix = P.dirname(home);
  const libRoot = P.join(prefix, 'lib');
  const verDirs = dirsIn(libRoot).filter((n) => PY_VER_DIR.test(n) && isFile(P.join(libRoot, n, 'os.py')));
  if (!verDirs.length) return null;
  if (!namesIn(home).some((n) => /^python/i.test(n) && isExe(P.join(home, n), win))) return null;
  return {
    bin: home,
    libs: verDirs.map((n) => fs.realpathSync.native(P.join(libRoot, n))),
    shared: fs.realpathSync.native(libRoot),
  };
}

// Windows install: python.exe, Lib\os.py; the library is Lib and DLLs
function winInstall(P, home) {
  if (!isFile(P.join(home, 'python.exe')) || !isFile(P.join(home, 'Lib', 'os.py'))) return null;
  return {
    bin: home,
    libs: [P.join(home, 'Lib'), P.join(home, 'DLLs')].filter(isDir).map((d) => fs.realpathSync.native(d)),
    shared: home,
  };
}

// ---- node_modules: pnpm store and virtual store ----

// the package rule: segs[nm] is node_modules, then <pkg> or <@scope>/<pkg> with package.json, and the file inside
// has no segment that starts with a dot
function packageFile(P, base, segs, nm) {
  if (segs[nm] !== 'node_modules') return false;
  const n = segs[nm + 1] && segs[nm + 1].startsWith('@') ? 2 : 1;
  const pkg = segs.slice(nm + 1, nm + 1 + n);
  const tail = segs.slice(nm + 1 + n);
  if (pkg.length !== n || pkg.some((s) => !s || s.startsWith('.'))) return false;
  if (!tail.length || tail.some((s) => !s || s.startsWith('.'))) return false;
  return isFile(P.join(base, ...segs.slice(0, nm + 1 + n), 'package.json'));
}

function nodeModulesRule(P, realRoot, topAbs, real) {
  const yaml = P.join(topAbs, '.modules.yaml');
  if (!isFile(yaml)) return false;
  const text = fs.readFileSync(yaml, 'utf8');
  const storeDir = field(text, 'storeDir');
  if (!storeDir || !P.isAbsolute(storeDir)) return false;
  const store = fs.realpathSync.native(storeDir);
  if (!P.isAbsolute(store) || within(P, realRoot, store)) return false;
  const storeOk = STORE_VER.test(P.basename(store))
    && dirsIn(P.join(store, 'files')).some((n) => HEX2.test(n));
  if (!storeOk) return false;
  const vsRaw = field(text, 'virtualStoreDir');
  const vsVal = vsRaw ? P.resolve(topAbs, vsRaw) : P.join(topAbs, '.pnpm');
  let vs = null;
  try {
    const r = fs.realpathSync.native(vsVal);
    if (P.basename(r) === '.pnpm' && P.basename(P.dirname(r)) === 'node_modules') vs = r;
  } catch {
    vs = null;
  }
  const rel = (b) => (b && within(P, b, real) ? P.relative(b, real).split(P.sep) : null);
  // <store>/v<N>/files/<2 hex>/<hash> (hash: 30+ hex, optional -exec)
  const f = rel(P.join(store, 'files'));
  if (f && f.length === 2 && HEX2.test(f[0]) && HEX_NAME.test(f[1])) return true;
  // <store>/links/**/node_modules/<pkg>/**
  const l = rel(P.join(store, 'links'));
  if (l) {
    const nm = l.indexOf('node_modules');
    if (nm >= 0 && packageFile(P, P.join(store, 'links'), l, nm)) return true;
  }
  // <virtual store>/<name>/node_modules/<pkg>/**
  const v = rel(vs);
  if (v && v.length > 1 && !v[0].startsWith('.') && packageFile(P, vs, v, 1)) return true;
  return false;
}

module.exports = { allowedOutside };
