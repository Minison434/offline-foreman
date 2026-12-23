'use strict';
// What the commands of ws_run changed in the project. It is not part of «откати», but the owner is told: before and after
// each command `git status` and the size and mtime of the files it lists (nothing is copied). The record lives in
// <dataDir>/undo-scripts.json, apart from the journal of edits.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MAX_RECORDS = 100; // requests
const MAX_FILES = 200; // files of one request

const storeFile = (dataDir) => path.join(dataDir, 'undo-scripts.json');

function readRecords(dataDir) {
  try {
    const a = JSON.parse(fs.readFileSync(storeFile(dataDir), 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

function writeRecords(dataDir, list) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(storeFile(dataDir), JSON.stringify(list.slice(-MAX_RECORDS)));
  } catch {
    /* the record must never stop the work */
  }
}

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    // fsmonitor off: the config of the project must not start a program here
    execFile('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

function stamp(file) {
  try {
    const st = fs.lstatSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'gone';
  }
}

// The files git status lists under the root: Map path (from the root) -> size:mtime. null = cannot be checked.
async function snapshot(root) {
  try {
    const prefix = (await git(root, ['rev-parse', '--show-prefix'])).replace(/\r?\n$/, ''); // the root may be a sub-folder
    // a folder that the repository around it ignores: its status is always empty
    if (prefix && await git(root, ['check-ignore', '-q', '--', root]).then(() => true, (e) => { if (e.code === 1) return false; throw e; })) return null;
    const parts = (await git(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.'])).split('\0');
    const files = new Map();
    const add = (p) => {
      if (p && p.startsWith(prefix)) files.set(p.slice(prefix.length), stamp(path.join(root, p.slice(prefix.length))));
    };
    for (let i = 0; i < parts.length; i += 1) {
      if (!parts[i]) continue;
      add(parts[i].slice(3));
      if (/[RC]/.test(parts[i].slice(0, 2))) add(parts[i += 1]); // a rename: the old name follows
    }
    return files;
  } catch {
    return null;
  }
}

function changedBetween(root, before, after) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((p) => !before.has(p) || before.get(p) !== (after.has(p) ? after.get(p) : stamp(path.join(root, p))));
}

function inside(dir, parent) {
  const real = (p) => {
    try { p = fs.realpathSync(p); } catch { p = path.resolve(p); }
    return process.platform === 'win32' ? p.toLowerCase() : p;
  };
  const rel = path.relative(real(parent), real(dir));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function record(dataDir, req, root, changed, unchecked) {
  const list = readRecords(dataDir);
  let at = list.findIndex((r) => r.req === req && r.root === root);
  const rec = at < 0 ? { req, root, files: [], unchecked: false } : list.splice(at, 1)[0];
  const now = new Date().toISOString();
  rec.at = now;
  rec.told = false;
  rec.unchecked = rec.unchecked || unchecked;
  // the first time the script changed each file
  for (const p of changed) if (rec.files.length < MAX_FILES && !rec.files.some((f) => f[0] === p)) rec.files.push([p, now]);
  list.push(rec);
  writeRecords(dataDir, list);
}

/** The workspace whose ws_run also records what the command changed. A root inside dataDir (a copy of the swarm) is not looked at. */
function watchScripts(workspace, { dataDir, request }) {
  const run = async (name, args) => {
    const root = name === 'ws_run' && workspace.root ? workspace.root() : '';
    if (!root || inside(root, dataDir)) return workspace.run(name, args);
    const req = request();
    const before = await snapshot(root);
    const r = await workspace.run(name, args);
    // only a command that was started: a refused or not allowed one changed nothing
    if (!/^(exit code |timed out after )/.test(String(r && r.result))) return r;
    const after = before && await snapshot(root);
    const changed = after ? changedBetween(root, before, after) : [];
    if (!after || changed.length) record(dataDir, req, root, changed, !after);
    return r;
  };
  return { ...workspace, run };
}

module.exports = { watchScripts, readRecords, writeRecords };
