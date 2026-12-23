'use strict';
// Code checks for a swarm card (design 4.5, step 1). Runs nothing itself: every run and every read goes through deps.
// Arguments are never mutated.

const { isTest } = require('./mapparse');

const TAIL_MAX = 400;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const str = (v) => (v === undefined || v === null ? '' : String(v));
const tailOf = (v) => str(v).slice(-TAIL_MAX);

// The one form of a path used in this module: '/' separators, no leading './', no trailing '/'.
function normPath(p) {
  let s = str(p).replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

// A path a check may read: relative, not empty, no '..' segment.
function isSafePath(p) {
  const s = normPath(p);
  if (!s || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return false;
  return !s.split('/').includes('..');
}

// True when p is the entry itself or lies inside it (the entry is a file or a folder).
function within(p, entry) {
  const a = normPath(p);
  const e = normPath(entry);
  if (!e) return false;
  return a === e || a.startsWith(`${e}/`);
}

// Names of failed tests in a test output. Up to 5. Empty array when no name is found.
// `node --test`: TAP (the default without a terminal up to Node 22) and spec (the default since Node 23).
const SPEC_TIME = /\s+\(\d+(?:\.\d+)?(?:ms| ms| s)\)$/; // "name (4.589ms)": only the last group, a name may have brackets
const DIRECTIVE = /(^|[^\\])#\s*(TODO|SKIP)\b/i; // a '#' that belongs to the name is written "\#" in TAP
function failedTestNames(output) {
  const names = [];
  const add = (n) => {
    const s = str(n).trim();
    if (s && !names.includes(s)) names.push(s);
  };
  for (const raw of str(output).split('\n')) {
    if (names.length >= 5) break;
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r$/, '');
    let m = /^\s*not ok\s+\d+\s*(?:-\s*)?(.*)$/.exec(line);
    if (m) {
      if (!DIRECTIVE.test(m[1])) add(m[1].replace(/\\([\\#])/g, '$1'));
      continue;
    }
    m = /^\s*[✖✕]\s+(.+?)\s*$/.exec(line);
    if (m) {
      // the header of the spec summary is not a test; a TODO test does not fail the run
      if (m[1] !== 'failing tests:' && !/\s#\s*(TODO|SKIP)\b.*$/i.test(m[1])) add(m[1].replace(SPEC_TIME, ''));
      continue;
    }
    m = /FAILED\s+(\S+::\S+)/.exec(line);
    if (m) {
      add(m[1]);
      continue;
    }
    m = /^\s*test\s+(.+?)\s+\.\.\.\s+FAILED\s*$/.exec(line);
    if (m) add(m[1]);
  }
  return names.slice(0, 5);
}

// Runs one dep. A throw, a missing function, ran === false or denied === true means "could not run": ok null.
async function run(fn, ...args) {
  if (typeof fn !== 'function') return { ok: null, output: '' };
  let r;
  try {
    r = await fn(...args);
  } catch (e) {
    return { ok: null, output: '' };
  }
  if (!isObj(r) || r.ran === false || r.denied === true) return { ok: null, output: isObj(r) ? str(r.output) : '' };
  return { ok: r.ok === true, output: str(r.output) };
}

// Checks: test/cmd/file/grep/diff (judge and owner are not run here).
// Returns { checks: [{n, type, ok, tail, name?}], files_changed: [paths], tests_added: [paths], outside: [paths] }.
// deps.ownEdits (optional) gives the paths the executor changed; other do_not_touch changes are outside, not a check.
async function runChecks(card, deps) {
  const c = isObj(card) ? card : {};
  const d = isObj(deps) ? deps : {};
  const items = Array.isArray(c.items) ? c.items.filter(isObj) : [];
  const checks = [];
  const testCmd = str(c.test_command);
  const testCmdName = testCmd || 'tests';

  // Project test command runs once; every test check reuses it.
  const testCache = new Map();
  const testRun = async (value) => {
    const key = str(value);
    if (!testCache.has(key)) {
      const args = key ? [key] : [];
      testCache.set(key, await run(d.runTest, ...args));
    }
    return testCache.get(key);
  };

  const readCache = new Map();
  // { ran, text }: ran false = could not read at all; text null = the file is not there or cannot be read.
  const readText = async (p) => {
    if (readCache.has(p)) return readCache.get(p);
    let res;
    if (typeof d.readFile !== 'function' || !isSafePath(p)) {
      res = { ran: false, text: null };
    } else {
      try {
        const t = await d.readFile(p);
        res = { ran: true, text: typeof t === 'string' ? t : null };
      } catch (e) {
        res = { ran: true, text: null };
      }
    }
    readCache.set(p, res);
    return res;
  };

  // Changed files: [{path, status}], or null when the list cannot be made.
  let changed = null;
  try {
    const list = typeof d.listChanged === 'function' ? await d.listChanged() : null;
    if (Array.isArray(list)) {
      changed = list.filter(isObj).map((x) => ({
        path: normPath(x.path),
        status: x.status === 'deleted' || x.status === 'added' ? x.status : 'modified',
      })).filter((x) => x.path);
    }
  } catch (e) {
    changed = null;
  }

  // a) project test command, when the card names one.
  if (testCmd) {
    const a = await testRun('');
    const rec = { n: 0, type: 'test', ok: a.ok, tail: tailOf(a.output) };
    if (a.ok === false) {
      const names = failedTestNames(a.output);
      rec.name = names.length ? names.join(', ') : testCmdName;
    }
    checks.push(rec);
  }

  // b) do_not_touch: any changed file (deleted too) equal to an entry or inside it.
  // With ownEdits, only the executor's own files are a failure; other changed files go to outside (not a check).
  const own = typeof d.ownEdits === 'function' ? new Set((d.ownEdits() || []).map(normPath)) : null;
  const outside = [];
  const dnt = Array.isArray(c.do_not_touch) ? c.do_not_touch.filter(isNonEmptyStr) : [];
  if (changed) {
    for (const f of changed) {
      if (dnt.some((e) => within(f.path, e))) {
        if (own && !own.has(f.path)) outside.push(f.path);
        else checks.push({ n: 0, type: 'diff', ok: false, name: 'do_not_touch', tail: f.path });
      }
    }
  }

  // c) changed files must exist and be readable; a deleted test file is a failure.
  if (changed) {
    for (const f of changed) {
      if (f.status === 'deleted') {
        if (isTest(f.path)) checks.push({ n: 0, type: 'test', ok: false, name: f.path, tail: 'тест удалён' });
        continue;
      }
      if (!isSafePath(f.path)) continue;
      const r = await readText(f.path);
      if (r.ran && r.text === null) checks.push({ n: 0, type: 'file', ok: false, name: f.path, tail: 'файл не читается' });
    }
  }

  // d) new and changed test files: run them on the current code and on the original copy.
  const testsAdded = [];
  if (changed) {
    for (const f of changed) {
      if (f.status !== 'deleted' && isTest(f.path) && !testsAdded.includes(f.path)) testsAdded.push(f.path);
    }
  }
  const ranOnOrig = [];
  const greenOnOrig = [];
  // Proof: a new or changed test that is red on the original copy and green on the current code.
  const provenFiles = [];
  for (const f of testsAdded) {
    const cur = await run(d.runTestFile, f);
    if (cur.ok === false) {
      const names = failedTestNames(cur.output);
      checks.push({
        n: 0,
        type: 'test',
        ok: false,
        name: names.length ? `${f}: ${names.join(', ')}` : f,
        tail: tailOf(cur.output),
        test_file: f,
      });
    }
    const orig = await run(d.runTestOnOrig, f);
    if (orig.ok !== null) {
      ranOnOrig.push(f);
      if (orig.ok === true) greenOnOrig.push(f);
    }
    if (orig.ok === false && cur.ok === true) provenFiles.push(f);
  }
  // Every test that ran on the original copy is green: those tests prove nothing about the change.
  const proofless = ranOnOrig.length > 0 && greenOnOrig.length === ranOnOrig.length ? greenOnOrig : null;

  // Item checks (item.check and item.extra_checks).
  const emptyTestRecs = [];
  for (const it of items) {
    const n = it.n;
    const list = [it.check, ...(Array.isArray(it.extra_checks) ? it.extra_checks : [])];
    for (const ch of list) {
      if (!isObj(ch) || ch.type === 'judge' || ch.type === 'owner') continue;
      const rec = await itemCheck(n, ch);
      if (!rec) continue;
      checks.push(rec.rec);
      if (rec.emptyTest) emptyTestRecs.push(rec.rec);
    }
  }
  if (proofless) {
    for (const rec of emptyTestRecs) {
      if (rec.ok === true) {
        rec.ok = null;
        rec.tail = `тест ничего не доказывает: ${proofless.join(', ')}`;
      }
    }
  }

  async function itemCheck(n, ch) {
    const v = ch.value;
    if (ch.type === 'test') {
      const value = typeof v === 'string' ? v : '';
      const r = await testRun(value);
      const rec = { n, type: 'test', ok: r.ok, tail: tailOf(r.output) };
      if (r.ok === false) {
        const names = failedTestNames(r.output);
        rec.name = names.length ? names.join(', ') : (value || testCmdName);
      }
      // The engine does not pass the value to the runner: the proof is the card's (see the note in the report).
      if (r.ok === true && provenFiles.length > 0) rec.proof = true;
      return { rec, emptyTest: value === '' };
    }
    let ok = null;
    let tail = '';
    if (ch.type === 'cmd') {
      if (isNonEmptyStr(v)) {
        const r = await run(d.runCmd, v);
        ok = r.ok;
        tail = tailOf(r.output);
      }
    } else if (ch.type === 'file') {
      if (isNonEmptyStr(v) && isSafePath(v)) {
        const r = await readText(normPath(v));
        if (r.ran) {
          ok = r.text !== null && r.text.trim().length > 0;
          tail = ok ? 'файл есть' : 'файла нет или он пуст';
        }
      }
    } else if (ch.type === 'grep') {
      const g = isObj(v) ? v : null;
      let re = null;
      if (g && isSafePath(g.path) && typeof g.pattern === 'string' && (g.expect === 'present' || g.expect === 'absent')) {
        try {
          re = new RegExp(g.pattern);
        } catch (e) {
          re = null;
        }
      }
      if (re) {
        const r = await readText(normPath(g.path));
        if (r.ran) {
          if (r.text === null) {
            ok = g.expect === 'absent' ? null : false;
          } else {
            const m = re.test(r.text);
            ok = g.expect === 'present' ? m : !m;
          }
          tail = `grep ${normPath(g.path)} ${g.expect}: ${g.pattern}`;
        }
      }
    } else if (ch.type === 'diff') {
      const dv = isObj(v) ? v : {};
      const hasOnly = Array.isArray(dv.only);
      const hasUntouched = Array.isArray(dv.untouched);
      const list = hasOnly ? dv.only : hasUntouched ? dv.untouched : null;
      const valid = changed && list && hasOnly !== hasUntouched && list.length > 0 && list.every(isNonEmptyStr);
      if (valid) {
        const entries = list.map(normPath);
        if (hasOnly) ok = changed.every((f) => entries.some((e) => within(f.path, e)));
        else ok = !changed.some((f) => entries.some((e) => within(f.path, e)));
        tail = `changed: ${changed.map((f) => f.path).join(', ')}`;
      }
    }
    return { rec: { n, type: ch.type, ok, tail: tailOf(tail) }, emptyTest: false };
  }

  return {
    checks,
    files_changed: changed ? [...new Set(changed.map((f) => f.path))] : [],
    tests_added: testsAdded,
    outside: [...new Set(outside)],
  };
}

module.exports = { runChecks, failedTestNames, normPath, isSafePath, within };
