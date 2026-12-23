'use strict';
// History rule of a project copy: the copy's snapshot commit holds the owner's working state on top of the
// owner's HEAD. A git command that goes to a revision older than the snapshot would drop the owner's uncommitted changes.
// Nothing here changes a file: it only reads the copy with git rev-parse and merge-base.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const HINT = 'goes to a commit from before this request: earlier commits do not contain the owner\'s uncommitted changes. '
  + 'To bring files back to their state at the start of this request use `git checkout -- <file>` or `git restore <file>`.';

// refused whatever their revision: stash takes the uncommitted changes away, rebase and a forced branch rewrite history
const REWRITE_HINT = 'is not run here: it can take the owner\'s uncommitted changes away or move commits of the copy. '
  + 'To bring files back to their state at the start of this request use `git checkout -- <file>` or `git restore <file>`.';

const SUBS = new Set(['reset', 'checkout', 'restore', 'switch', 'revert', 'stash', 'rebase', 'branch']);
// global options of git (before the subcommand) whose value is the next word
const GLOBAL_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
// options of the subcommands whose next word is not a revision (a new branch name, a number, a file)
const SKIP_VALUE = {
  reset: new Set(['--pathspec-from-file']),
  checkout: new Set(['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file']),
  switch: new Set(['-c', '-C', '--create', '--force-create', '--orphan', '--conflict']),
  revert: new Set(['-m', '--mainline', '-X', '--strategy-option', '--strategy', '--cleanup']),
};
const SHELLS = /^(cmd|bash|sh|zsh|dash|powershell|pwsh)$/;
const SHELL_FLAG = /^(\/[ck]|-[a-z]*c|-command)$/i;
const WRAPPERS = new Set(['env', 'command', 'nohup', 'time', 'call', 'exec', 'sudo']);

const baseName = (w) => String(w).split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');

// The command text as segments (split at ; & | and new lines) of words; quotes group and are removed, as in runcmd.
function segments(text) {
  const out = [];
  let words = [];
  let cur = '';
  let inWord = false;
  let quote = null;
  const endWord = () => {
    if (inWord) words.push(cur);
    cur = '';
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (const ch of String(text)) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === '\'') {
      quote = ch;
      inWord = true;
    } else if (ch === ' ' || ch === '\t') endWord();
    else if (';&|\r\n()'.includes(ch)) endSegment();
    else {
      cur += ch;
      inWord = true;
    }
  }
  endSegment();
  return out;
}

function git(cwd, args) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  try {
    return { ok: true, out: execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, windowsHide: true }).toString().trim() };
  } catch {
    return { ok: false, out: '' };
  }
}

// The commit the argument names in the repository of cwd, or null when it is not a revision.
function commitOf(cwd, arg) {
  let rev = String(arg);
  if (!rev || rev.startsWith('-')) return null;
  if (!rev.startsWith(':/')) rev = `${rev.split(':')[0].replace(/\^\{tree\}$/, '')}^{commit}`;
  const r = git(cwd, ['rev-parse', '--verify', '-q', rev]);
  return r.ok && /^[0-9a-f]{40,64}$/.test(r.out) ? r.out : null;
}

const isAncestor = (cwd, a, b) => git(cwd, ['merge-base', '--is-ancestor', a, b]).ok;

// The revision arguments of `git <sub> ...`: words that may name a commit (paths are filtered out by rev-parse).
function revisionArgs(sub, args) {
  const out = [];
  const skip = SKIP_VALUE[sub];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') break;
    if (/^\d*[<>]/.test(a)) {
      if (/^\d*[<>]+$/.test(a)) i += 1;
      continue;
    }
    if (sub === 'restore') {
      // only the value of --source / -s is a revision, the other arguments are paths
      const long = /^(--so[a-z]*)(=(.*))?$/.exec(a);
      const short = /^-[a-rt-zA-Z]*s(.*)$/.exec(a);
      if (long && '--source'.startsWith(long[1])) out.push(long[2] ? long[3] : args[(i += 1)]);
      else if (short) out.push(short[1] ? short[1].replace(/^=/, '') : args[(i += 1)]);
      continue;
    }
    if (a === '-' && (sub === 'checkout' || sub === 'switch')) out.push('@{-1}');
    else if (a.startsWith('-')) {
      if (skip && skip.has(a)) i += 1;
    } else out.push(a);
  }
  return out.filter((a) => typeof a === 'string');
}

// stash (all but list and show), rebase, and branch with -f / --force / -M / -C
function rewrites(sub, args) {
  if (sub === 'rebase') return true;
  if (sub === 'stash') return !['list', 'show'].includes(args[0]);
  for (const a of args) {
    if (a === '--') break;
    if (a.startsWith('--forc') && '--force'.startsWith(a)) return true;
    // a cluster of short options; what follows -u is its value
    if (/^-[^-]/.test(a) && /[fMC]/.test(a.slice(1).split('u')[0])) return true;
  }
  return false;
}

// True when this argument of the subcommand reaches a commit that does not contain the snapshot.
function losesState(cwd, snapshot, sub, arg) {
  const older = (rev) => rev !== null && !isAncestor(cwd, snapshot, rev);
  // revert: taking back the snapshot or anything before it removes the owner's work
  const reverted = (rev) => rev !== null && isAncestor(cwd, rev, snapshot);
  const range = /^(.*?)(\.\.\.?)(.*)$/.exec(arg);
  if (range && !arg.startsWith(':/')) {
    const from = commitOf(cwd, range[1] || 'HEAD');
    const to = commitOf(cwd, range[3] || 'HEAD');
    if (from === null || to === null) return false;
    // A..B of revert: everything of B that A does not have; A older than the snapshot takes the snapshot in
    if (sub === 'revert') return older(from) && isAncestor(cwd, snapshot, to);
    const base = git(cwd, ['merge-base', from, to]);
    return base.ok && older(base.out);
  }
  const rev = commitOf(cwd, arg);
  return sub === 'revert' ? reverted(rev) : older(rev);
}

// The folder git works in after its -C options; the copy's own repository only (another repository has no snapshot).
function repoFolder(dir, cwd, changes) {
  let at = typeof cwd === 'string' && cwd ? cwd : dir;
  for (const c of changes) at = path.resolve(at, c);
  if (!fs.existsSync(at)) return dir;
  const top = git(at, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return dir;
  try {
    return fs.realpathSync(top.out) === fs.realpathSync(dir) ? at : null;
  } catch {
    return dir;
  }
}

// Checks one segment; returns the refused command (for the message) or null.
function checkSegment(copy, words, cwd, depth) {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || WRAPPERS.has(baseName(words[i])))) i += 1;
  if (i >= words.length) return null;
  const name = baseName(words[i]);
  if (SHELLS.test(name)) {
    const at = words.findIndex((w, k) => k > i && SHELL_FLAG.test(w));
    if (at < 0 || depth >= 3) return null;
    return checkText(copy, words.slice(at + 1).join(' '), cwd, depth + 1);
  }
  if (name !== 'git') return null;
  const changes = [];
  let k = i + 1;
  for (; k < words.length && words[k].startsWith('-'); k += 1) {
    if (words[k] === '-C' && k + 1 < words.length) changes.push(words[k + 1]);
    if (GLOBAL_VALUE.has(words[k])) k += 1;
  }
  const sub = String(words[k] || '').toLowerCase();
  if (!SUBS.has(sub)) return null;
  const folder = repoFolder(copy.dir, cwd, changes);
  if (folder === null) return null;
  const args = words.slice(k + 1);
  const cmd = words.slice(i).join(' ');
  if (sub === 'stash' || sub === 'rebase' || sub === 'branch') return rewrites(sub, args) ? { cmd, hint: REWRITE_HINT } : null;
  return revisionArgs(sub, args).some((a) => losesState(folder, copy.snapshot, sub, a)) ? { cmd, hint: HINT } : null;
}

function checkText(copy, text, cwd, depth) {
  for (const words of segments(text)) {
    const bad = checkSegment(copy, words, cwd, depth);
    if (bad) return bad;
  }
  return null;
}

/**
 * copy: {dir, snapshot}. cwd: the folder of the command (inside the copy).
 * null (the command may run) or the explanation for the model. Silent without a snapshot (the project is not git).
 */
function historyRule({ dir, snapshot } = {}, cmdText, { cwd } = {}) {
  if (!dir || !snapshot) return null;
  const bad = checkText({ dir, snapshot }, String(cmdText || ''), cwd, 0);
  return bad ? `\`${bad.cmd}\` ${bad.hint}` : null;
}

module.exports = { historyRule };
