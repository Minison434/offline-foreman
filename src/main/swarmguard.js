'use strict';
// Guard of a swarm card: an executor's tool call that would overwrite a project file with no saved copy,
// delete a folder or a pattern, or delete more than maxDeletes files in the card is refused until the owner says yes.
// Copy mode (opts.copy set, root is the folder of the copy): no "no saved copy" refusals; a command that names the real
// project folder, touches a path outside the copy or a linked dependency folder is refused whatever allow says.
// Nothing here runs a command or changes a file: check() only decides, the engine does not run a refused call.
const fs = require('fs');
const path = require('path');
const runcmd = require('./runcmd');
const { historyRule } = require('./swarmhistory');
const { RULES_FILE } = require('./rules');

// Commands that remove or move files (argv[0], lower case, no .exe)
const DELETE_CMDS = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'unlink', 'remove-item', 'ri', 'mv', 'move', 'ren', 'rename']);
// git subcommands that remove or move files; with paths they are checked file by file
const GIT_PATH_CMDS = new Set(['rm', 'mv', 'checkout']);
// git subcommands that can rewrite files the guard cannot name in advance: always refused until the owner says yes
const GIT_ALWAYS = new Set(['clean', 'restore']);
// commands whose last argument is a destination
const MOVE_CMDS = new Set(['mv', 'move', 'ren', 'rename']);
// copies: the destination is overwritten (a folder destination: each source's name in it)
const COPY_CMDS = new Set(['cp', 'copy', 'copy-item']);
// commands that write their file arguments (tee) or edit them in place (sed -i)
const WRITE_CMDS = new Set(['tee']);

const keyOf = (s) => String(s).normalize('NFC');
const isOption = (a) => /^-/.test(a) || /^\/[a-zA-Z]$/.test(a); // -f, --force, Windows /q
const slashes = (s) => String(s).replace(/\\/g, '/').toLowerCase();

// The project-relative path (with '/') of the argument, seen from folder cwd; null when it lies outside the project.
// rootOk: the project folder itself is '.' (a copy's target such as `cp x .`), not outside it.
function relOf(base, cwd, arg, rootOk = false) {
  const r = path.relative(base, path.resolve(cwd, String(arg)));
  if (r === '' && rootOk) return '.';
  if (r === '' || r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r)) return null;
  return r.split(path.sep).join('/');
}

/**
 * createGuard({root, snap, allow, maxDeletes, copy}) -> {check(name, args), refused(), frozen(rel), touched()}
 * check: null (the call may run), {path, why} (the owner's yes may allow it) or {path, why, noAsk: true} (a rule refusal, no question).
 * refused(): every path refused so far, in order (noAsk refusals are not in it).
 * frozen(rel): true for an existing project file that has no saved copy and is not in allow (for moves that the engine makes itself).
 * copy: null, or {realRoot, linked: [rel], deps(commandText, {cwd}) -> null|{why, noAsk: true}, dir, snapshot} for a guard of
 * a project copy.
 * touched(): project-relative paths that allowed commands deleted, moved, copied or wrote (sources and destinations).
 */
function createGuard({ root, snap, allow = [], maxDeletes = 10, copy = null } = {}) {
  const base = path.resolve(String(root));
  const allowed = new Set((Array.isArray(allow) ? allow : []).map(keyOf));
  const refusedList = [];
  let deleted = 0; // files removed or moved by the calls that ran (allowed by the check) in this card
  const copyMode = !!copy;
  const linked = copyMode && Array.isArray(copy.linked) ? copy.linked.map((l) => String(l).split(/[\\/]/).join('/')) : [];
  const realNeedle = copyMode ? slashes(copy.realRoot).replace(/\/+$/, '') : '';
  const touchedSet = new Set();
  let pending = []; // rels of the current command, kept only when the command is allowed

  // 'folder' | 'missing' | 'file' (existing, a copy is known) | 'unknown' (existing, no copy)
  function stateOf(rel) {
    let st = null;
    try {
      st = fs.lstatSync(path.join(base, rel));
    } catch {
      return 'missing';
    }
    if (st.isDirectory()) return 'folder';
    return snap.read(rel) === undefined ? 'unknown' : 'file';
  }

  function refuse(rel, why) {
    if (!refusedList.includes(rel)) refusedList.push(rel);
    return { path: rel, why };
  }

  function note(rels) {
    for (const r of rels) if (r !== null && r !== undefined) pending.push(r);
  }

  // Copy mode: a target outside the copy, or in or above a linked dependency folder. Refused whatever allow says.
  function placeWhy(rel) {
    if (rel === null) return 'is outside the project copy';
    for (const l of linked) {
      if (rel === l || rel.startsWith(`${l}/`) || l.startsWith(`${rel}/`)) return "is the owner's real dependency folder";
    }
    return null;
  }

  function placeCheck(items) {
    if (!copyMode) return null;
    let first = null;
    for (const it of items) {
      const why = placeWhy(it.rel);
      if (!why) continue;
      const p = it.rel === null ? it.arg : it.rel;
      refuse(p, why);
      if (first === null) first = { path: p, why };
    }
    return first;
  }

  function writeCheck(rel) {
    if (rel === null || allowed.has(rel)) return null;
    if (!copyMode && stateOf(rel) === 'unknown') return refuse(rel, 'has no saved copy');
    return null;
  }

  // Targets of a remove or move: every bad one is listed, the first is returned. Only existing files are counted.
  function targetsCheck(items) {
    const place = placeCheck(items);
    if (place) return place;
    note(items.map((it) => it.rel));
    const bad = [];
    const files = [];
    for (const it of items) {
      if (it.rel === null || allowed.has(it.rel)) continue;
      if (/[*?]/.test(it.rel)) {
        bad.push({ rel: it.rel, why: 'is a pattern (* or ?), its files are not known' });
        continue;
      }
      const s = stateOf(it.rel);
      if (s === 'folder') bad.push({ rel: it.rel, why: 'is a folder' });
      else if (s === 'unknown' && !copyMode) bad.push({ rel: it.rel, why: 'has no saved copy' });
      else if ((s === 'file' || s === 'unknown') && !files.includes(it.rel)) files.push(it.rel);
    }
    if (!bad.length && deleted + files.length > maxDeletes) {
      for (const rel of files) bad.push({ rel, why: `would take the card past ${maxDeletes} deleted or moved files` });
    }
    if (!bad.length) {
      deleted += files.length;
      return null;
    }
    for (const b of bad) refuse(b.rel, b.why);
    return { path: bad[0].rel, why: bad[0].why };
  }

  // A move: every argument but the last is a source (checked as a delete); the last is the destination, which may be a folder.
  function moveCheck(list, itemsOf) {
    const opts = list.filter((a) => !isOption(a));
    if (opts.length < 2) return targetsCheck(itemsOf(list));
    const r = targetsCheck(itemsOf(opts.slice(0, -1)));
    if (r) return r;
    const destItem = itemsOf([opts[opts.length - 1]])[0];
    const place = placeCheck([destItem]);
    if (place) return place;
    const dest = destItem.rel;
    if (dest !== null && stateOf(dest) === 'folder') {
      note(opts.slice(0, -1).map((src) => relOf(base, base, path.join(dest, path.basename(String(src))))));
    } else {
      note([dest]);
    }
    if (dest === null || allowed.has(dest) || copyMode || stateOf(dest) !== 'unknown') return null;
    return refuse(dest, 'has no saved copy');
  }

  // Writes of existing project files: every target with no saved copy is refused (the first is returned).
  function overwriteCheck(items) {
    const place = placeCheck(items);
    if (place) return place;
    note(items.map((it) => it.rel));
    let first = null;
    for (const it of items) {
      if (it.rel === null || allowed.has(it.rel)) continue;
      if (copyMode || stateOf(it.rel) !== 'unknown') continue;
      refuse(it.rel, 'has no saved copy');
      if (first === null) first = { path: it.rel, why: 'has no saved copy' };
    }
    return first;
  }

  // A copy: the last argument is the destination; a folder destination takes each source under its own name.
  function copyCheck(list, itemsOf) {
    const opts = list.filter((a) => !isOption(a));
    if (opts.length < 2) return null;
    const destItem = itemsOf([opts[opts.length - 1]])[0];
    const dest = destItem.rel;
    note(itemsOf(opts.slice(0, -1)).map((it) => it.rel));
    if (dest === null) return placeCheck([destItem]);
    if (stateOf(dest) !== 'folder') return overwriteCheck([{ rel: dest, arg: destItem.arg }]);
    const targets = opts.slice(0, -1).map((src) => {
      const name = path.basename(String(src));
      return { rel: relOf(base, base, path.join(dest, name)), arg: path.join(dest, name) };
    });
    return overwriteCheck(targets);
  }

  // sed -i (or --in-place): the files are the arguments after the script; with -e or -f every argument is a file.
  function sedCheck(rest, itemsOf) {
    if (!rest.some((a) => /^--in-place/.test(a) || /^-[a-zA-Z]*i/.test(a))) return null;
    const scripted = rest.some((a) => /^(-[a-zA-Z]*[ef]|--expression|--file)/.test(a));
    const plain = rest.filter((a) => !isOption(a));
    const files = scripted ? plain : plain.slice(1);
    return overwriteCheck(itemsOf(files));
  }

  function gitAlways(cmdText) {
    if (allowed.has(cmdText)) return null;
    return refuse(cmdText, 'is a git command that can rewrite files the guard cannot name in advance');
  }

  // Copy mode: a command that names the real project folder (either slash style, any case) is refused.
  function namesRealRoot(text) {
    return realNeedle !== '' && slashes(text).includes(realNeedle);
  }

  function runCheck(args) {
    const parsed = runcmd.parseCommand(String(args.command ?? ''));
    if (parsed.error || !parsed.argv || !parsed.argv.length) return null;
    const argv = parsed.argv.map(String);
    const cwd = runcmd.cwdInside(base, String(args.cwd || ''));
    if (cwd === null) return copyMode ? refuse(String(args.command ?? '').trim(), 'is outside the project copy') : null;
    const name = path.basename(argv[0]).toLowerCase().replace(/\.exe$/, '');
    const cmdText = String(args.command ?? '').trim();
    const rest = argv.slice(1);
    // the targets: arguments that are not options, as project-relative paths (a pattern keeps its * or ?)
    const itemsOf = (list) => list.filter((a) => !isOption(a)).map((arg) => ({ rel: relOf(base, cwd, arg, copyMode), arg: String(arg) }));

    if (name === 'git') {
      const sub = String(rest[0] || '').toLowerCase();
      const args2 = rest.slice(1);
      if (copyMode && sub === 'clean') return linked.length ? refuse(cmdText, 'is a git clean while the copy has linked dependency folders') : null;
      if (copyMode && (sub === 'restore' || (sub === 'reset' && args2.includes('--hard')) || (sub === 'checkout' && args2.includes('--')))) return null;
      if (GIT_ALWAYS.has(sub)) return gitAlways(cmdText);
      if (sub === 'reset' && args2.includes('--hard')) return gitAlways(cmdText);
      if (sub === 'checkout' && args2.includes('--')) return gitAlways(cmdText);
      if (sub === 'mv') return moveCheck(args2, itemsOf);
      if (GIT_PATH_CMDS.has(sub)) return targetsCheck(itemsOf(args2));
      return null;
    }
    if (MOVE_CMDS.has(name)) return moveCheck(rest, itemsOf);
    if (COPY_CMDS.has(name)) return copyCheck(rest, itemsOf);
    if (name === 'sed') return sedCheck(rest, itemsOf);
    if (WRITE_CMDS.has(name)) return overwriteCheck(itemsOf(rest));
    if (DELETE_CMDS.has(name)) return targetsCheck(itemsOf(rest));
    return null;
  }

  function runDecision(args) {
    const cmdText = String(args.command ?? '').trim();
    if (copyMode) {
      if (namesRealRoot(String(args.command ?? '')) || namesRealRoot(String(args.cwd || ''))) {
        return refuse(cmdText, 'points at the real project folder, work only inside the copy');
      }
      const cwdAbs = runcmd.cwdInside(base, String(args.cwd || ''));
      const dw = typeof copy.deps === 'function' ? copy.deps(cmdText, { cwd: cwdAbs }) : null;
      // a rule refusal ({why, noAsk: true}) is not a question to the owner: it is not kept in refused()
      if (dw) return dw.noAsk ? { path: cmdText, why: dw.why, noAsk: true } : refuse(cmdText, dw.why);
      // git that goes behind the snapshot of the request is refused without a question, whatever allow says
      const why = historyRule(copy, cmdText, { cwd: cwdAbs });
      if (why) return { path: cmdText, why, noAsk: true };
    }
    return runCheck(args);
  }

  function check(name, args = {}) {
    const a = args || {};
    if (name === 'ws_write' || name === 'ws_edit') {
      const rel = relOf(base, base, String(a.path ?? ''));
      return writeCheck(rel);
    }
    if (name === 'ws_remember') return writeCheck(RULES_FILE);
    if (name === 'ws_run') {
      pending = [];
      const r = runDecision(a);
      if (r === null) for (const rel of pending) touchedSet.add(rel);
      pending = [];
      return r;
    }
    return null;
  }

  function frozen(rel) {
    if (copyMode) return false;
    const p = relOf(base, base, rel);
    if (p === null || allowed.has(p)) return false;
    return stateOf(p) === 'unknown';
  }

  function touched() {
    return [...touchedSet].sort();
  }

  return { check, refused: () => refusedList.slice(), frozen, touched };
}

module.exports = { createGuard };
