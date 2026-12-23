// A second attempt of the project agent on a red signal: it starts over from the original files in a copy of the project
// (swarmcopy), and the project is written only when the second one wins. No model calls here; the attempts are run by the
// caller.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { openCopy, listChanges, applyChanges, undoLastApply, closeCopy } = require('./swarmcopy');
const { SKIP_DIRS } = require('./workspace');
const { isTestPath, isTmpTest } = require('./agentboost');
const { RULES_FILE, FIRST_CHOICES } = require('./rules');

const OWN_TESTS_MAX = 4; // own test files of one attempt that are tried
const DIR_SKIP = new Set(['.git', 'node_modules']);
// folders a copy links to instead of holding them: a file in one is not in the copy
const LINK_DIRS = new Set(['node_modules', '.venv', 'venv', 'vendor']);
// folders of caches and build output: what a command changed there is never carried
const SERVICE_DIRS = new Set([...SKIP_DIRS, '.pytest_cache', '.mypy_cache', '.cache', '.nyc_output', 'target'].map((n) => n.toLowerCase()));

/** The reasons for a second attempt; empty = no signal. */
function signalOf(out) {
  const o = out || {};
  const signal = [];
  if (o.stop === 'server') return signal; // the server is dead: a second attempt would meet the same failure
  if (o.testsReturned && o.testsOk === false) signal.push('tests-red');
  if (o.stop === 'steps') signal.push('step-limit');
  if (o.violations > 0) signal.push('violations');
  return signal;
}

/** All folders and files of the project (relative, '/'), links not followed. */
function walk(base) {
  const dirs = [];
  const files = [];
  const visit = (rel) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(base, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (DIR_SKIP.has(e.name)) continue;
        dirs.push(child);
        visit(child);
      } else if (e.isFile()) files.push(child);
    }
  };
  visit('');
  return { dirs, files };
}

function readState(base, paths) {
  const state = new Map();
  for (const rel of paths) {
    const full = path.join(base, rel);
    let st = null;
    try { st = fs.lstatSync(full); } catch { /* no such file */ }
    state.set(rel, st && st.isFile() ? fs.readFileSync(full) : null);
  }
  return state;
}

/** Removes the emptied folders above [rel] that the project did not have before the task. */
function prune(base, rel, keepDirs) {
  for (let dir = path.posix.dirname(rel); dir !== '.' && dir !== '/'; dir = path.posix.dirname(dir)) {
    if (keepDirs.has(dir)) return;
    try { fs.rmdirSync(path.join(base, dir)); } catch (e) { if (e.code !== 'ENOENT') return; }
  }
}

/** Makes the files of [state] (path -> bytes or null) exactly so. Deletions go first: a file may become a folder. */
function applyState(base, state, keepDirs) {
  const gone = [...state].filter(([, bytes]) => bytes === null).map(([rel]) => rel).sort((a, b) => b.length - a.length);
  for (const rel of gone) {
    const full = path.join(base, rel);
    let st = null;
    try { st = fs.lstatSync(full); } catch { /* already gone */ }
    if (st && !st.isDirectory()) fs.rmSync(full, { force: true });
    prune(base, rel, keepDirs);
  }
  for (const [rel, bytes] of state) {
    if (bytes === null) continue;
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bytes);
  }
}

const same = (a, b) => (a === null || b === null ? a === b : a.equals(b));

function linesOf(bytes) {
  if (bytes === null) return [];
  const lines = bytes.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Added plus removed lines, the lines of each side taken as a multiset. */
function lineDiff(before, after) {
  const count = new Map();
  for (const l of linesOf(before)) count.set(l, (count.get(l) || 0) - 1);
  for (const l of linesOf(after)) count.set(l, (count.get(l) || 0) + 1);
  let n = 0;
  for (const v of count.values()) n += Math.abs(v);
  return n;
}

const isTest = (rel) => isTestPath(rel) && !isTmpTest(rel);

/** ws_test with the files [hidden] out of sight. */
async function testsGreen(workspace, hidden) {
  const restore = await workspace.hideFiles(hidden);
  try {
    return (await workspace.run('ws_test', {})).ok === true;
  } finally {
    await restore();
  }
}

/** The one test file [rel] (with [bytes]) over the code [code]: the other test files are hidden. */
async function oneTest(workspace, base, keepDirs, originals, code, rel, bytes) {
  applyState(base, originals, keepDirs);
  applyState(base, new Map([...code, [rel, bytes]]), keepDirs);
  const others = walk(base).files.filter((f) => f !== rel && isTestPath(f) && !f.startsWith('.hub-'));
  return testsGreen(workspace, others);
}

/**
 * Which of the two attempts is better. originals: Map path -> bytes|null before the task; states: the same for the two
 * attempts, over the same paths. The disk is left in any state: the caller applies the winner.
 * -> {chosen: 1|2, why, scores: {1: {...}, 2: {...}}}
 */
async function choose({ workspace, originals, states, interrupted = false, keepDirs }) {
  const base = workspace.root();
  const keep = keepDirs || new Set(walk(base).dirs);
  const scores = { 1: {}, 2: {} };
  const changedOf = (state) => [...state].filter(([rel, bytes]) => !same(bytes, originals.get(rel) ?? null)).map(([rel]) => rel);
  const changed = states.map(changedOf);
  const result = (chosen, why) => ({ chosen, why, scores });
  /** null when the two values do not differ. */
  const better = (key, a, b, why = key, lessWins = false) => {
    scores[1][key] = a;
    scores[2][key] = b;
    if (a === b) return null;
    return result((a > b) !== lessWins ? 1 : 2, why);
  };
  let r = better('changed', changed[0].length, changed[1].length);
  // only "nothing at all against something" decides here
  if (r && (changed[0].length === 0 || changed[1].length === 0)) return { ...r, why: 'no-changes' };

  if (workspace.canTest()) {
    const visible = [];
    for (const state of states) {
      applyState(base, originals, keep);
      const oldTests = new Map([...originals].filter(([rel, bytes]) => bytes !== null && isTest(rel)));
      const newTests = [...state].filter(([rel, bytes]) => bytes !== null && isTestPath(rel) && (originals.get(rel) ?? null) === null).map(([rel]) => rel);
      applyState(base, new Map([...state, ...oldTests]), keep);
      visible.push(await testsGreen(workspace, newTests));
    }
    r = better('visible', visible[0], visible[1]);
    if (r) return r;

    const credited = [];
    for (let i = 0; i < 2; i += 1) {
      const own = changed[i].filter((rel) => isTest(rel) && states[i].get(rel) !== null).sort().slice(0, OWN_TESTS_MAX);
      const counted = [];
      for (const rel of own) {
        const bytes = states[i].get(rel);
        if (await oneTest(workspace, base, keep, originals, originals, rel, bytes)) continue;
        if (await oneTest(workspace, base, keep, originals, states[i], rel, bytes)) counted.push(rel);
      }
      credited.push(counted);
    }
    r = better('own', credited[0].length, credited[1].length, 'own-tests');
    if (r) return r;

    const passed = [0, 0];
    for (let i = 0; i < 2; i += 1) {
      for (const rel of credited[1 - i]) {
        if (await oneTest(workspace, base, keep, originals, states[i], rel, states[1 - i].get(rel))) passed[i] += 1;
      }
    }
    r = better('cross', passed[0], passed[1]);
    if (r) return r;
  }

  const size = (state) => [...state].reduce((n, [rel, bytes]) => (isTmpTest(rel) ? n : n + lineDiff(originals.get(rel) ?? null, bytes)), 0);
  r = better('diff', size(states[0]), size(states[1]), 'diff', true);
  // a broken-off attempt does not win by being smaller
  if (r) return interrupted && r.chosen === 2 ? { ...r, chosen: 1 } : r;
  return result(1, 'same');
}

const pathsOf = (edits) => [...new Set(edits.map((e) => e.path))];

/** Adds to [originals] the file each path of [edits] held before its first edit. Returns false when one cannot be had. */
function addOriginals(workspace, originals, edits) {
  let all = true;
  const seen = new Set();
  for (const e of edits) {
    if (seen.has(e.path)) continue;
    seen.add(e.path);
    if (originals.has(e.path)) continue;
    const o = e.id ? workspace.originalOf(e.id) : null;
    if (o) originals.set(e.path, o.bytes);
    else all = false;
  }
  return all;
}

/** [value] with the folder [from] written as [to] in every string of it (also '/'-separated and JSON-escaped). */
function renamePaths(value, from, to) {
  if (!from || !to || from === to) return value;
  const forms = [(x) => x, (x) => x.split('\\').join('/'), (x) => JSON.stringify(x).slice(1, -1)].map((f) => [f(from), f(to)]);
  const walkValue = (v) => {
    if (typeof v === 'string') return forms.reduce((text, [a, b]) => text.split(a).join(b), v);
    if (Array.isArray(v)) return v.map(walkValue);
    if (v && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walkValue(x)]));
    return v;
  };
  return walkValue(value);
}

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** True when the project holds at [rel] what the copy was made from: the same bytes, or nothing in both. */
function asCopied(base, files, rel) {
  let st = null;
  try {
    st = fs.lstatSync(path.join(base, rel));
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return false;
  }
  if (!has(files, rel)) return st === null;
  if (!st || !st.isFile()) return false;
  try { return sha256(fs.readFileSync(path.join(base, rel))) === files[rel]; } catch { return false; }
}

/** Why the copy cannot stand for the project as the first attempt left it (state1), or null. -> {reason, file} */
function copyMismatch(base, copy, state1) {
  for (const [rel, bytes] of state1) {
    if (rel.split('/').some((s) => LINK_DIRS.has(s.toLowerCase()))) return { reason: 'not-copied', file: rel };
    if (bytes !== null) {
      if (!has(copy.files, rel)) return { reason: fs.existsSync(path.join(base, rel)) ? 'not-copied' : 'owner-changed', file: rel };
      if (sha256(bytes) !== copy.files[rel]) return { reason: 'owner-changed', file: rel };
    } else if (has(copy.files, rel) || fs.existsSync(path.join(base, rel))) return { reason: 'owner-changed', file: rel };
  }
  return null;
}

/** The files of the agent's version, kept in a folder of their own when they are not carried. -> the folder, or '' */
function keepVersion(dataDir, state, rels) {
  const dir = path.join(path.resolve(dataDir), 'second-try', `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const rel of rels) {
      const bytes = state.get(rel);
      if (bytes === null) continue;
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), bytes);
    }
    return dir;
  } catch {
    return '';
  }
}

/** A cache or build file; [rel] ending in '/' is a folder. */
function isService(rel) {
  const dirs = rel.split('/');
  const name = dirs.pop();
  return /\.pyc$/i.test(name) || dirs.some((d) => SERVICE_DIRS.has(d.toLowerCase()));
}

/** Which of [rels] the git of the project in [base] ignores (a tracked file is never one of them). */
function ignoredByProject(base, rels) {
  if (!rels.length) return Promise.resolve(new Set());
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  return new Promise((resolve, reject) => {
    const args = ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', 'check-ignore', '-z', '--stdin'];
    const child = execFile('git', args, { cwd: base, env, timeout: 60000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out) => {
      if (err && err.code !== 1) reject(err);
      else resolve(new Set(String(out).split('\0').filter(Boolean)));
    });
    child.stdin.on('error', () => {}); // git gone early: its exit code tells
    child.stdin.end(`${rels.join('\0')}\0`);
  });
}

/**
 * The whole copy against the files it was made from, so that what commands did is seen too.
 * -> {listed: Set of all changed files, paths: those a command's change may be carried of, blocked: paths that cannot be}
 */
async function changesOf(copy) {
  const ch = await listChanges(copy);
  const files = [...ch.added, ...ch.modified, ...ch.deleted];
  const wanted = (rel) => rel !== RULES_FILE && !isService(rel);
  const paths = files.filter(wanted);
  const skipped = ch.skipped.filter((x) => x.reason !== 'venv' && x.reason !== 'ignored').map((x) => x.path).filter(wanted);
  const ignored = copy.git ? await ignoredByProject(copy.root, [...paths, ...skipped]) : new Set();
  const kept = (rel) => !ignored.has(rel);
  return { listed: new Set(files), paths: paths.filter(kept), blocked: skipped.filter(kept) };
}

/**
 * The bytes a path of the second attempt had before the task, when the first one did not touch it: what the project holds,
 * checked against the copy. A file of the owner's (the carry refuses it) stands for itself when no checkpoint has the bytes.
 */
function startOf(workspace, base, files, rel, editId) {
  if (!asCopied(base, files, rel)) {
    if (!has(files, rel)) return null;
    const o = editId ? workspace.originalOf(editId) : null;
    if (o) return o.bytes;
  }
  return readState(base, [rel]).get(rel);
}

/**
 * Carries the paths [rels] of the copy (it holds [state]) into the project; before = the bytes the project holds there.
 * startFiles = the files the second attempt started from; after = the carried state, origins = the files from before the
 * task, edits = the edits of the second attempt (their checkpoints are moved to the project: its cards undo them).
 * All or nothing. -> {ok, added: [{path, checkpoint, created, preview?}]} | {ok: false, why, files, stuck, error}
 * added = every checkpoint of the project the carry leaves, a path's one that holds the file from before the task first.
 */
async function carry({ workspace, copy, startFiles, dataDir, rels, before, after, origins, edits, keepDirs, onBeforeWrite }) {
  const base = copy.root;
  const refuse = (why, files, extra = {}) => ({ ok: false, why, files: [...new Set(files)].sort(), stuck: [], error: '', ...extra });
  const changes = await listChanges(copy);
  const listed = new Set([...changes.added, ...changes.modified, ...changes.deleted]);
  const moved = rels.filter((rel) => !asCopied(base, startFiles, rel));
  if (moved.length) return refuse('owner-changed', moved);
  const unlisted = rels.filter((rel) => !listed.has(rel));
  if (unlisted.length) return refuse('not-carried', unlisted);
  // "undo" must give the files from before the task: the checkpoints of the second attempt move to the project, every
  // other path that differs from before the task gets one, before the carry, so that it is there even when the process
  // dies in the middle
  const added = [];
  const drop = () => { for (const a of added) workspace.dropCheckpoint(a.checkpoint); };
  let applyId = null;
  let res = null;
  let failed = null;
  let carried = [];
  try {
    const adopted = edits.filter((e) => e.id && workspace.adoptCheckpoint(e.id));
    const firstId = new Map(); // path -> its first adopted checkpoint
    for (const e of adopted) if (!firstId.has(e.path)) firstId.set(e.path, e.id);
    for (const [rel, bytes] of after) {
      const origin = origins.get(rel) ?? null;
      if (firstId.has(rel)) {
        // a command may have changed the file before the first edit: that checkpoint does not reach back to the task
        const o = workspace.originalOf(firstId.get(rel));
        if (o && same(o.bytes, origin)) continue;
      } else if (same(bytes, origin)) continue;
      const id = workspace.keepCheckpoint(rel, origin);
      if (!id) throw new Error(`no checkpoint of ${rel} could be written`);
      added.push({ path: rel, checkpoint: id, created: origin === null });
    }
    // after the ones above: «откати» restores the newest first
    carried = adopted.map((e) => ({ path: e.path, checkpoint: e.id, created: Boolean(e.created), preview: e.preview }));
    if (!rels.length) {
      added.push(...carried);
      return { ok: true, added };
    }
    res = await applyChanges(copy, { allowDeletes: true, only: rels, onBeforeWrite, onApplyStart: (id) => { applyId = id; } });
  } catch (err) {
    failed = err;
  }
  if (res && res.ok && !res.conflicts.length) {
    for (const rel of res.deleted) prune(base, rel, keepDirs);
    added.push(...carried);
    return { ok: true, added, recovered: res.recovered };
  }
  const stuck = res ? [...res.stuck, ...res.saved.map((x) => `${x.path} (kept as ${x.as})`)] : [];
  if (applyId) {
    const undo = await undoLastApply({ root: base, dataDir, applyId });
    stuck.push(...undo.conflicts.map((c) => c.path), ...undo.saved.map((x) => `${x.path} (kept as ${x.as})`));
  }
  drop();
  return refuse('owner-changed', res ? res.conflicts.map((c) => c.path) : [], { stuck, error: String((failed && failed.message) || (res && res.error) || ''), recovered: res && res.recovered });
}

function save(att) {
  try { if (att.out.save) att.out.save(); } catch { /* a session that cannot be saved must not lose the report */ }
}

const withLine = (done, line) => ({ ...done, content: done.content ? `${done.content}\n\n${line}` : line });

/**
 * runAttempt(att, emit) runs one attempt of the agent; att = {seed, out}. Returns what emit returned for the final 'done'.
 * onBeforeWrite goes to the carry (applyChanges). onCarried(files, dropped) is called when the second attempt is carried:
 * files = the checkpoints of the project it left (commands' changes too), dropped = the checkpoints of the first attempt,
 * which go: the journal holds no other entry of the project for what was carried.
 */
async function runWithSecondTry({ runAttempt, workspace, emit, aborted = () => false, dataDir, onBeforeWrite, onCarried = () => {} }) {
  /** One attempt: every event goes on at once, 'done' is held back. [clean] takes the copy's folder out of the events. */
  const start = async (seed, clean = (x) => x) => {
    const att = { seed, out: {} };
    const held = { att, done: null, error: null, broke: false, ms: 0 };
    const t0 = Date.now();
    try {
      await runAttempt(att, (e) => {
        if (e && e.type === 'done') { held.done = clean(e); return held.done; }
        return emit(clean(e));
      });
    } catch (err) {
      held.broke = true;
      held.error = err;
    }
    held.ms = Date.now() - t0;
    return held;
  };
  const summary = (held) => ({ steps: held.done ? held.done.attempts ?? null : null, ms: held.ms, edits: pathsOf(held.att.out.edits || []) });

  const inCopy = Boolean(workspace.rootOverride && workspace.rootOverride()); // a swarm works in its own copy
  const base = workspace.root();
  const keepDirs = new Set(walk(base).dirs);
  // ws_remember writes the rules file past the checkpoints: its bytes (null = no file) are kept here for each attempt
  const readRules = () => readState(workspace.root(), [RULES_FILE]).get(RULES_FILE);
  const putRules = (bytes) => { if (!same(readRules(), bytes)) applyState(workspace.root(), new Map([[RULES_FILE, bytes]]), keepDirs); };
  const rules0 = readRules();
  const first = await start(null);
  if (first.broke) {
    save(first.att);
    throw first.error;
  }
  const out1 = first.att.out;
  const signal = signalOf(out1);
  /** The first attempt stays as the result. */
  const finish = (secondTry, attempts, line) => {
    save(first.att); // before 'done': what saving emits (lessons) belongs to the run
    if (!first.done) return undefined;
    return emit({ ...(line ? withLine(first.done, line) : first.done), secondTry: { ...secondTry, attempts } });
  };
  if (!signal.length) return finish({ signal, ran: false }, [summary(first)]);
  const skip = (skipped, line) => finish({ signal, ran: false, skipped }, [summary(first)], line);

  const edits1 = out1.edits || [];
  if ((out1.actions || []).some((a) => a.name === 'ws_run')) return skip('shell');
  if (out1.denied > 0) return skip('denied');
  if (!workspace.originalOf || !workspace.dropCheckpoint || !workspace.keepCheckpoint || !workspace.adoptCheckpoint || edits1.some((e) => !e.id || !workspace.originalOf(e.id))) return skip('cannot-restore');
  // originals: the bytes before the task of the paths with a checkpoint; state1: the same paths after the first attempt
  const originals = new Map();
  // a checkpoint of the rules file (ws_write, ws_edit): the common mechanism restores it, from the bytes before the task
  // (the checkpoint may already hold a remembered line)
  const rulesEdited = () => {
    if (!originals.has(RULES_FILE)) return false;
    originals.set(RULES_FILE, rules0);
    return true;
  };
  let state1;
  let rules1;
  try {
    rules1 = readRules();
    addOriginals(workspace, originals, edits1);
    rulesEdited();
    state1 = readState(base, originals.keys());
  } catch {
    return skip('cannot-restore');
  }
  const remembered1 = !same(rules0, rules1);
  if (inCopy || (workspace.rootOverride && workspace.rootOverride())) return skip('swarm');

  const opened = await openCopy({ root: base, dataDir, include: FIRST_CHOICES });
  if (!opened.ok) return skip(opened.reason);
  let { copy } = opened; // the second attempt works in it; a fresh one replaces it for the choice and the carry
  const startFiles = copy.files;
  let open = true;
  const blocked = new Set(); // what the second attempt changed and the carry cannot take
  const aside = new Map(); // the bytes of the blocked files

  let second = null;
  let choice = null;
  let states;
  let winner;
  let rules2;
  let result = null; // the carry of a winning second attempt
  let failed = false;
  let early = null; // {skipped, line}: no second attempt after all
  try {
    const mismatch = copyMismatch(base, copy, remembered1 ? new Map([...state1, [RULES_FILE, rules1]]) : state1);
    if (mismatch) {
      early = { skipped: mismatch.reason, line: mismatch.reason === 'owner-changed' ? `Second attempt not run (${signal.join(', ')}): ${mismatch.file} was changed in the project after the first attempt.` : '' };
    } else if (workspace.rootOverride && workspace.rootOverride()) {
      early = { skipped: 'swarm' };
    } else {
      try {
        workspace.setRootOverride(copy.dir);
        const copyRoot = workspace.root();
        const clean = (x) => renamePaths(renamePaths(x, copyRoot, base), copy.dir, base);
        let rulesCopy;
        try {
          applyState(copyRoot, originals, keepDirs);
          if (remembered1 && !originals.has(RULES_FILE)) putRules(rules0);
          rulesCopy = readRules();
        } catch {
          early = { skipped: 'cannot-restore' };
        }
        if (!early) {
          emit({ type: 'second-try', phase: 'start', signal });
          second = await start({ auditItems: out1.auditItems, previous: out1.previous, injected: out1.injected, mapText: out1.mapText, realRoot: base }, clean);
          if (second.broke && second.error) second.error = Object.assign(second.error, { message: clean(String(second.error.message || second.error)) });
          try {
            // the state of attempt 2 is read at once, before anything else runs in its copy
            rules2 = readRules();
            const changes = await changesOf(copy);
            const tools = new Map(); // path -> the checkpoint of its first edit in attempt 2
            for (const e of second.att.out.edits || []) if (!tools.has(e.path)) tools.set(e.path, e.id);
            if (tools.has(RULES_FILE) && !originals.has(RULES_FILE)) originals.set(RULES_FILE, rules0);
            const state2 = new Map();
            for (const rel of new Set([...originals.keys(), ...tools.keys(), ...changes.paths])) {
              const known = originals.has(rel);
              const start = known ? originals.get(rel) : startOf(workspace, base, startFiles, rel, tools.get(rel));
              const now = readState(copyRoot, [rel]).get(rel);
              if (rel !== RULES_FILE && now !== null && !has(startFiles, rel) && !changes.listed.has(rel) && !same(now, start)) {
                blocked.add(rel);
                aside.set(rel, now);
                if (!known) continue;
                state2.set(rel, start);
              } else state2.set(rel, now);
              originals.set(rel, start);
            }
            for (const rel of changes.blocked) blocked.add(rel);
            if (originals.has(RULES_FILE)) state1.set(RULES_FILE, rules1);
            for (const [rel, bytes] of originals) if (!state1.has(rel)) state1.set(rel, bytes);
            states = [state1, state2];

            // the choice runs in a fresh copy: nothing attempt 2 left behind that is not carried can turn a test green
            workspace.setRootOverride(null);
            closeCopy(copy);
            open = false;
            const fresh = await openCopy({ root: base, dataDir, include: FIRST_CHOICES });
            if (!fresh.ok) throw new Error(fresh.message);
            copy = fresh.copy;
            open = true;
            workspace.setRootOverride(copy.dir);
            const evalRoot = workspace.root();
            applyState(evalRoot, originals, keepDirs);
            if (!originals.has(RULES_FILE)) putRules(rules0);
            choice = await choose({ workspace, originals, states, interrupted: second.broke, keepDirs });
            winner = states[choice.chosen - 1];
            applyState(evalRoot, originals, keepDirs);
            applyState(evalRoot, winner, keepDirs);
            // a rules file without a checkpoint is carried like the others, but it does not count in the choice
            if (!originals.has(RULES_FILE) && !same(rules2, rulesCopy)) state1.set(RULES_FILE, rules1);
            if (!originals.has(RULES_FILE)) putRules(choice.chosen === 1 ? rules1 : rules2);
          } catch {
            failed = true;
          }
        }
      } finally {
        workspace.setRootOverride(null);
      }
      if (!early && !failed && choice.chosen === 2) {
        const after = new Map(winner);
        const before = new Map(state1);
        if (!originals.has(RULES_FILE)) {
          before.set(RULES_FILE, rules1);
          after.set(RULES_FILE, rules2);
        }
        const rels = [...after.keys()].filter((rel) => !same(after.get(rel), before.get(rel) ?? null)).sort();
        try {
          result = blocked.size
            ? { ok: false, why: 'not-carried', files: [...blocked].sort(), stuck: [], error: '' }
            : await carry({ workspace, copy, startFiles, dataDir, rels, before, after, origins: new Map([[RULES_FILE, rules0], ...originals]), edits: second.att.out.edits || [], keepDirs, onBeforeWrite });
        } catch (err) {
          result = { ok: false, why: 'owner-changed', files: [], stuck: [], error: String(err.message || err) };
        }
        // the rules file written by ws_remember only is not a change of the request, as in a run without a second attempt
        if (result.ok) onCarried(result.added.filter((a) => a.path !== RULES_FILE || originals.has(RULES_FILE)), edits1.map((e) => e.id));
        if (!result.ok) {
          result.deleted = rels.filter((rel) => after.get(rel) === null);
          result.dir = keepVersion(dataDir, new Map([...after, ...aside]), [...new Set([...rels, ...aside.keys()])]);
        }
      }
    }
  } finally {
    workspace.setRootOverride(null);
    if (open) closeCopy(copy);
  }
  if (early) return skip(early.skipped, early.line);

  const interrupted = second.broke;
  const stopped = () => interrupted && aborted();
  const edits2 = second.att.out.edits || [];
  const attempts = [summary(first), summary(second)];
  // the checkpoints of the attempt that is not kept go, and its cards lose their "undo" button
  const forget = (edits) => {
    const ids = edits.map((e) => e.id).filter(Boolean);
    for (const id of ids) workspace.dropCheckpoint(id);
    return ids;
  };
  if (failed) {
    emit({ type: 'second-try', phase: 'chosen', chosen: 1, why: 'error', signal, scores: {}, interrupted, dropped: forget(edits2) });
    if (stopped()) { save(first.att); throw second.error; }
    return finish({ signal, ran: true, chosen: 1, why: 'error', interrupted }, attempts);
  }

  const { scores } = choice;
  const refused = result && !result.ok;
  const chosen = refused ? 1 : choice.chosen;
  const why = refused ? result.why : choice.why;
  const dropped = forget(chosen === 1 ? edits2 : edits1);
  const won = chosen === 1 ? first : second;
  save(won.att);
  const note = refused ? { files: result.files, dir: result.dir } : {};
  emit({ type: 'second-try', phase: 'chosen', chosen, why, signal, scores, interrupted, dropped, ...note });
  if (stopped()) throw second.error;

  const secondTry = { signal, ran: true, chosen, why, scores, interrupted, attempts };
  if (refused) {
    if (!first.done) return undefined;
    const reason = result.files.length
      ? `${result.files.join(', ')} ${result.why === 'owner-changed' ? 'changed in the project while it ran' : 'cannot be carried from the copy'}`
      : `the project could not be written (${result.error})`;
    const parts = [`Second attempt ran (${signal.join(', ')}); its version was chosen but NOT carried: ${reason}. The project keeps attempt 1.`];
    parts.push(result.dir ? `The agent's version is in ${result.dir}.` : "The agent's version could not be saved aside.");
    if (result.deleted.length) parts.push(`It deletes: ${result.deleted.join(', ')}.`);
    if (result.stuck.length) parts.push(`Check these files, they could not be put back: ${result.stuck.join(', ')}.`);
    return emit({ ...withLine(first.done, parts.join(' ')), secondTry });
  }
  if (!won.done && interrupted) {
    const message = String((second.error && second.error.message) || second.error);
    return emit({ ...first.done, content: `The second attempt broke off: ${message}. Its files are kept.`, edits: pathsOf(edits2), verified: false, secondTry });
  }
  if (!won.done) return undefined;
  return emit({ ...withLine(won.done, `Second attempt ran (${signal.join(', ')}); kept attempt ${chosen} (${why}).`), secondTry });
}

module.exports = { signalOf, choose, runWithSecondTry, renamePaths };
