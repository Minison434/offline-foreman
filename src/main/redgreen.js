// a fix needs a test that fails on the original code. A new test that is green there too proves nothing.
// The hub runs the changed tests on a copy of the project where the changed code is put back to the original. The
// project itself is never written. No model calls.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isTestPath, isTmpTest } = require('./agentboost');
const { SKIP_DIRS, SECRET_FILE } = require('./workspace');

const CODE = /\.([cm]?[jt]sx?|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|dart|swift|lua|vue|svelte)$/i; // text and data files are not code
const TEST_EXT = /\.(cjs|mjs|js|py)$/i;
const NODE_TEST = /['"](node:)?test['"]/;
const MAX_TEST_FILES = 6;
const MAX_FILES = 3000;
const MAX_BYTES = 30 * 1024 * 1024;
const NAMES_SHOWN = 8;
const PY_HELPER_NAME = 'hub_redgreen_run.py';
// runs one unittest or pytest file and prints one line per test: HUB_TEST ok|fail|skip <name>, then HUB_DONE <count>
const PY_HELPER = String.raw`# hub_redgreen_run.py - written by the hub into a copy of the project. Not part of the project.
import os
import sys
import unittest

sys.dont_write_bytecode = True
COUNT = [0]


def line(status, test_id):
    COUNT[0] += 1
    sys.stdout.write('\nHUB_TEST %s %s\n' % (status, test_id))
    sys.stdout.flush()


class Plugin(object):
    def pytest_runtest_logreport(self, report):
        if report.when == 'call' or (report.when == 'setup' and (report.failed or report.skipped)):
            status = 'fail' if report.failed else ('skip' if report.skipped else 'ok')
            line(status, report.nodeid)

    def pytest_collectreport(self, report):
        if report.failed:
            sys.stdout.write('\nHUB_LOAD_FAIL\n')


class Result(unittest.TestResult):
    def addSuccess(self, test):
        super(Result, self).addSuccess(test)
        line('ok', test.id())

    def addFailure(self, test, err):
        super(Result, self).addFailure(test, err)
        line('fail', test.id())

    def addError(self, test, err):
        super(Result, self).addError(test, err)
        line('fail', test.id())

    def addSkip(self, test, reason):
        super(Result, self).addSkip(test, reason)
        line('skip', test.id())

    def addExpectedFailure(self, test, err):
        super(Result, self).addExpectedFailure(test, err)
        line('skip', test.id())

    def addUnexpectedSuccess(self, test):
        super(Result, self).addUnexpectedSuccess(test)
        line('skip', test.id())

    def addSubTest(self, test, subtest, err):
        super(Result, self).addSubTest(test, subtest, err)
        if err is not None:
            line('fail', subtest.id())


def load_failed(suite):
    for t in suite:
        if isinstance(t, unittest.TestSuite):
            if load_failed(t):
                return True
        elif type(t).__name__ == '_FailedTest':
            return True
    return False


def main():
    rel = sys.argv[1]
    folder = os.path.dirname(os.path.abspath(rel))
    for p in (os.getcwd(), folder):
        if p not in sys.path:
            sys.path.insert(0, p)
    try:
        import pytest
    except ImportError:
        pytest = None
    if pytest is not None:
        pytest.main(['-q', '-p', 'no:cacheprovider', rel], plugins=[Plugin()])
    else:
        name = os.path.splitext(os.path.basename(rel))[0]
        try:
            mod = __import__(name)
        except BaseException:
            sys.stdout.write('\nHUB_LOAD_FAIL\n')
            return
        suite = unittest.defaultTestLoader.loadTestsFromModule(mod)
        if load_failed(suite):
            sys.stdout.write('\nHUB_LOAD_FAIL\n')
            return
        suite.run(Result())
    sys.stdout.write('\nHUB_DONE %d\n' % COUNT[0])


if __name__ == '__main__':
    main()
`;

const NOTE_TEXT = {
  Russian: {
    empty: (n) => `Новые тесты для правки проходят и на исходном коде, значит они не показывают, что правка работает: ${n}.`,
    partial: (n) => `Некоторые новые тесты проходят и на исходном коде и не проверяют правку: ${n}.`,
    more: (k) => `и ещё ${k}`,
  },
  Ukrainian: {
    empty: (n) => `Нові тести для виправлення проходять і на початковому коді, тож вони не показують, що виправлення працює: ${n}.`,
    partial: (n) => `Деякі нові тести проходять і на початковому коді й не перевіряють виправлення: ${n}.`,
    more: (k) => `і ще ${k}`,
  },
  English: {
    empty: (n) => `The new tests for the fix pass on the original code too, so they do not show that the fix works: ${n}.`,
    partial: (n) => `Some new tests pass on the original code too and do not check the fix: ${n}.`,
    more: (k) => `and ${k} more`,
  },
};

const UNKNOWN = { kind: 'unknown', empty: [] };
const NONE = { kind: 'none', empty: [] };

class Unknown extends Error {}

const norm = (p) => String(p == null ? '' : p).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
const safe = (p) => Boolean(p) && !path.isAbsolute(p) && !p.split('/').some((s) => s === '' || s === '..');
const sameBytes = (a, b) => (a === null || b === null ? a === b : a.equals(b));
const isInside = (child, parent) => {
  const c = process.platform === 'win32' ? child.toLowerCase() : child;
  const p = process.platform === 'win32' ? parent.toLowerCase() : parent;
  return c === p || c.startsWith(p + path.sep);
};
const isTest = (p) => isTestPath(p) && TEST_EXT.test(p);
const listNames = (names, more) => (names.length > NAMES_SHOWN
  ? `${names.slice(0, NAMES_SHOWN).join('; ')}; ${more(names.length - NAMES_SHOWN)}`
  : names.join('; '));

/** Current bytes of a project file: null when there is none. Anything that is not a plain file is unknown. */
function readCurrent(abs) {
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw new Unknown();
  }
  if (!st.isFile()) throw new Unknown();
  return fs.readFileSync(abs);
}

/** Copies the project files (not symlinks, no skipped folders, no secrets) into [dst]. */
function copyTree(src, dst, state) {
  let entries;
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const from = path.join(src, e.name);
    const to = path.join(dst, e.name);
    const rel = path.relative(state.root, from).split(path.sep).join('/');
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.hub-')) continue;
      fs.mkdirSync(to, { recursive: true });
      copyTree(from, to, state);
    } else if (e.isFile()) {
      if (SECRET_FILE.test(rel)) continue;
      state.files += 1;
      state.bytes += fs.statSync(from).size;
      if (state.files > MAX_FILES || state.bytes > MAX_BYTES) throw new Unknown();
      fs.copyFileSync(from, to);
    }
  }
}

/** Size and time of the code files of the project: shows later what a command changed past the edit tools. */
function codeMark(root, dir = '', out = new Map()) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const p = dir ? `${dir}/${e.name}` : e.name;
    if (out.size > MAX_FILES) break;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.hub-')) codeMark(root, p, out); continue; }
    if (!e.isFile() || !CODE.test(p) || isTestPath(p) || isTmpTest(p) || /\.tmp\./.test(p)) continue;
    const st = fs.statSync(path.join(root, p));
    out.set(p, { size: st.size, key: `${st.mtimeMs}:${st.size}` });
  }
  return out;
}

/** Puts the bytes of a file into the copy; null bytes = the file is not there. */
function putFile(copy, rel, bytes) {
  const full = path.join(copy, rel);
  if (bytes === null) {
    fs.rmSync(full, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
}

/** Node test output: TAP (what node prints when not on a terminal) or the spec reporter. null = unknown. */
function parseNodeOutput(output) {
  const lines = String(output || '').split(/\r?\n/);
  return lines.some((l) => /^\s*(not )?ok \d+ - /.test(l)) ? parseTap(lines) : parseSpec(lines);
}

/** A TAP entry whose yaml block says type: 'suite' is a suite, not a test. */
function isSuiteEntry(lines, i, indent) {
  if (lines[i + 1] === undefined || lines[i + 1].trim() !== '---') return false;
  for (let j = i + 2; j < lines.length && lines[j].trim() !== '...'; j += 1) {
    const ind = lines[j].length - lines[j].trimStart().length;
    if (ind === indent + 2 && lines[j].trim() === "type: 'suite'") return true;
  }
  return false;
}

function parseTap(lines) {
  const tests = [];
  let claimed = null;
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)(not ok|ok) \d+ - (.*)$/.exec(lines[i]);
    if (m && !isSuiteEntry(lines, i, m[1].length)) {
      const d = /\s#\s*(SKIP|TODO)\b/i.exec(m[3]);
      const name = d ? m[3].slice(0, d.index) : m[3];
      tests.push({ name: name.trim(), status: d ? 'skip' : m[2] === 'ok' ? 'ok' : 'fail' });
    }
    const c = /^# tests (\d+)\s*$/.exec(lines[i]);
    if (c) claimed = Number(c[1]);
  }
  return finishParse(tests, claimed);
}

function parseSpec(lines) {
  const tests = [];
  const suites = []; // open suites: a line with the same name and indent closes it, it is not a test
  let claimed = null;
  for (const line of lines) {
    const sum = /^\s*ℹ tests (\d+)/.exec(line);
    if (sum) {
      claimed = Number(sum[1]);
      break; // the failing tests section below repeats the names
    }
    const open = /^(\s*)▶ (.*)$/.exec(line);
    if (open) {
      suites.push({ name: open[2].trim(), indent: open[1].length });
      continue;
    }
    const m = /^(\s*)(✔|✖|﹣) (.*?) \(([\d.]+)ms\)( # .*)?$/.exec(line);
    if (!m) continue;
    const top = suites[suites.length - 1];
    if (top && top.indent === m[1].length && top.name === m[3]) {
      suites.pop();
      continue;
    }
    const status = m[2] === '✖' ? 'fail' : m[2] === '﹣' || m[5] ? 'skip' : 'ok';
    tests.push({ name: m[3].trim(), status });
  }
  return finishParse(tests, claimed);
}

function finishParse(tests, claimed) {
  if (claimed === null || claimed === 0 || tests.length !== claimed) return null;
  return tests;
}

/** Python helper output. null = unknown. */
function parsePythonOutput(output) {
  const text = String(output || '');
  if (/HUB_LOAD_FAIL/.test(text)) return null;
  const done = [...text.matchAll(/HUB_DONE (\d+)/g)].pop();
  if (!done) return null;
  const tests = [...text.matchAll(/HUB_TEST (ok|fail|skip) ([^\r\n]+)/g)].map((m) => ({ name: m[2].trim(), status: m[1] }));
  return Number(done[1]) === tests.length && tests.length > 0 ? tests : null;
}

/**
 * The verdict for the edits of one run. Returns {kind, empty}; kind: 'none' (nothing to check), 'ok', 'partial',
 * 'empty' or 'unknown'. Throws Unknown or any error: the caller turns that into 'unknown'.
 */
async function checkEdits(edits, workspace, budgetMs, start) {
  if (typeof workspace.originalOf !== 'function' || typeof workspace.runUnasked !== 'function' || typeof workspace.canRun !== 'function' || !workspace.canRun()) return UNKNOWN;
  const root = typeof workspace.root === 'function' ? workspace.root() : null;
  if (!root) return UNKNOWN;
  const realRoot = fs.realpathSync(root);
  // the first checkpoint of each path holds the state before the run
  const firstId = new Map();
  for (const e of edits || []) {
    const p = norm(e && e.path);
    if (!p) continue;
    if (!safe(p)) return UNKNOWN;
    if (isTmpTest(p) || /\.tmp\./.test(p)) continue;
    if (!firstId.has(p)) firstId.set(p, e.id);
  }
  const files = [];
  for (const [p, id] of firstId) {
    const orig = workspace.originalOf(id);
    if (!orig || orig.bytes === undefined) return UNKNOWN;
    const cur = readCurrent(path.join(realRoot, p));
    files.push({ p, orig: orig.bytes, cur, changed: !sameBytes(orig.bytes, cur) });
  }
  // code changed by a command has no original to put back: nothing can be said
  const now = codeMark(realRoot);
  if (!start || [...new Set([...start.keys(), ...now.keys()])].some((p) => !firstId.has(p) && (start.get(p) || {}).key !== (now.get(p) || {}).key)) return UNKNOWN;
  if (files.some((f) => f.orig !== null && start.has(f.p) && start.get(f.p).size !== f.orig.length)) return UNKNOWN;
  const changed = files.filter((f) => f.changed);
  const testFiles = changed.filter((f) => isTest(f.p) && f.cur !== null);
  const codeFiles = changed.filter((f) => !isTestPath(f.p) && CODE.test(f.p) && f.orig !== null);
  if (!codeFiles.length || !testFiles.length) return NONE;
  if (testFiles.length > MAX_TEST_FILES) return UNKNOWN;

  let unknownAny = false;
  const runnable = [];
  for (const f of testFiles) {
    // a changed node test file without node:test is not read: its names cannot be told apart
    if (!/\.py$/i.test(f.p) && !NODE_TEST.test(f.cur.toString('utf8'))) { unknownAny = true; continue; }
    runnable.push(f);
  }
  if (!runnable.length) return UNKNOWN;

  const tmpReal = fs.realpathSync(os.tmpdir());
  if (isInside(tmpReal, realRoot)) return UNKNOWN; // the copy must not sit in the project folder
  const deadline = Date.now() + budgetMs;
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), `hub-orig-test-${process.pid}-`));
  try {
    fs.writeFileSync(path.join(copy, '.hub-orig-test'), String(process.pid));
    copyTree(realRoot, copy, { root: realRoot, files: 0, bytes: 0 });
    for (const f of changed) if (!isTestPath(f.p)) putFile(copy, f.p, f.orig);
    if (runnable.some((f) => /\.py$/i.test(f.p))) fs.writeFileSync(path.join(copy, PY_HELPER_NAME), PY_HELPER);
    const py = process.platform === 'win32' ? 'python' : 'python3';

    // one run of a test file in the copy; null = unknown (no time left, the run was refused or did not finish)
    const runOne = async (rel) => {
      const left = (deadline - Date.now()) / 1000;
      if (left < 1) return null;
      const cmd = /\.py$/i.test(rel) ? `${py} ${PY_HELPER_NAME} "${rel}"` : `node "${rel}"`;
      const r = await workspace.runUnasked(cmd, { dir: copy, timeoutSec: left, full: 2e6 });
      if (!r || r.ran === false) return null;
      const out = String(r.output || '');
      return /\.py$/i.test(rel) ? parsePythonOutput(out) : parseNodeOutput(out);
    };

    let proof = false;
    const empty = [];
    for (const f of runnable) {
      const cur = await runOne(f.p);
      if (!cur) { unknownAny = true; continue; }
      let base = [];
      if (f.orig !== null) {
        putFile(copy, f.p, f.orig);
        try {
          base = await runOne(f.p);
        } finally {
          putFile(copy, f.p, f.cur);
        }
        if (!base) { unknownAny = true; continue; }
      }
      const was = new Map(base.map((x) => [x.name, x.status]));
      for (const x of cur) {
        if (!was.has(x.name)) {
          if (x.status === 'ok') empty.push(`${f.p}: ${x.name}`);
          if (x.status === 'fail') proof = true;
        } else if (was.get(x.name) === 'ok' && x.status === 'fail') {
          proof = true;
        }
      }
    }
    const kind = proof && empty.length ? 'partial' : proof ? 'ok' : unknownAny ? 'unknown' : empty.length ? 'empty' : 'unknown';
    return { kind, empty };
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * The red-green check of a fix. askBack(edits): the English text that sends the agent back once when the new tests
 * are green on the original code too, else ''. report(edits, language): {note, failed} for the report.
 */
function createRedGreen({ workspace, budgetMs = 60000 }) {
  let cache = null; // {key, res}: the check is kept while the edits and the files they touch are the same
  let asked = false;
  let start = null; // the code files before the run
  try { start = codeMark(fs.realpathSync(workspace.root())); } catch { start = null; }

  // key = edit count + mtime and size of each edited file now; null when it cannot be built (then no cache)
  function keyOf(edits) {
    try {
      const root = workspace.root();
      const parts = [String(edits.length)];
      const seen = new Set();
      for (const e of edits) {
        const p = norm(e && e.path);
        if (!p || seen.has(p)) continue;
        seen.add(p);
        let s = '-';
        try {
          const st = fs.statSync(path.join(root, p));
          s = `${st.mtimeMs}:${st.size}`;
        } catch {
          s = '-';
        }
        parts.push(`${p}=${s}`);
      }
      return parts.join('|');
    } catch {
      return null;
    }
  }

  async function latest(edits) {
    const key = keyOf(edits || []);
    if (key !== null && cache && cache.key === key) return cache.res;
    let res = UNKNOWN;
    try {
      res = await checkEdits(edits || [], workspace, budgetMs, start);
    } catch {
      res = UNKNOWN;
    }
    if (key !== null) cache = { key, res };
    return res;
  }

  async function askBack(edits) {
    try {
      if (asked) return '';
      const res = await latest(edits);
      if (res.kind !== 'empty') return '';
      asked = true;
      const names = listNames(res.empty, (k) => `and ${k} more`);
      return `These new tests were run on the original code (before your fix): ${names}. They pass on the original code too, so they do not show the fix; make at least one fail there for the described reason. Then report.`;
    } catch {
      return '';
    }
  }

  async function report(edits, language) {
    const none = { note: '', failed: false };
    try {
      const res = await latest(edits);
      const t = NOTE_TEXT[language] || NOTE_TEXT.English;
      if (res.kind === 'empty') return { note: t.empty(listNames(res.empty, t.more)), failed: true };
      if (res.kind === 'partial') return { note: t.partial(listNames(res.empty, t.more)), failed: false };
      return none;
    } catch {
      return none;
    }
  }

  return { askBack, report };
}

module.exports = { createRedGreen, parseNodeOutput, parsePythonOutput };
