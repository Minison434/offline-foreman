// Behaviour check "new code vs old code" for the project agent (setting agentDiffCheck).
// The old version of a changed JavaScript file (kept by the checkpoint) and the current one are loaded in a separate Node process and
// called on the same inputs: the calls found in the project's own old tests, plus edge values by the type of each argument (empty,
// "constructor", NaN, -0, a call with fewer arguments). Where the results differ, the agent is shown both. The process has a time
// limit and read-only access to the project folder. This file is also the program that runs in that process (see the bottom).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const OUTPUT_CAP = 400 * 1024;
// time limit of one call (ms, wall clock inside the child); under load a normal call can overrun it, see the retry below
const CALL_MS = Number(process.env.HUB_DIFF_CALL_MS) || 100;

// ---------------------------------------------------------------- reading calls out of test sources

/** Splits the text of an argument list at top-level commas; skips strings, template literals, regexes-as-strings and comments. */
function splitArgs(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      cur += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i += 1; continue; }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 1; continue; }
    if ('([{'.includes(c)) depth += 1;
    if (')]}'.includes(c)) depth -= 1;
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Argument lists of the calls name(...) in [source]: [[argSource, ...], ...]. Declarations and method definitions are skipped. */
function extractCalls(source, name, max = 40) {
  const out = [];
  const re = new RegExp(`(?<![\\w$])${name.replace(/[$]/g, '\\$')}\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(source)) && out.length < max) {
    const before = source.slice(Math.max(0, m.index - 12), m.index);
    if (/(function|async|get|set)\s*\*?\s*$/.test(before)) continue;
    // find the matching parenthesis
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < source.length && depth > 0) {
      const c = source[i];
      if (c === '"' || c === "'" || c === '`') { i += 1; while (i < source.length && source[i] !== c) i += source[i] === '\\' ? 2 : 1; }
      else if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) continue;
    const inside = source.slice(start, i - 1);
    const args = splitArgs(inside);
    if (args.length <= 8 && args.every((a) => a.length <= 400)) out.push(args);
  }
  return out;
}

/** Names of the parameters in the source of a function: ['arr', 'size = 1', ...]. */
function paramNames(fn) {
  try {
    const src = Function.prototype.toString.call(fn);
    const open = src.indexOf('(');
    const arrow = /^(async\s*)?([\w$]+)\s*=>/.exec(src);
    if (arrow) return [arrow[2]];
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      if ('([{'.includes(src[i])) depth += 1;
      if (')]}'.includes(src[i])) { depth -= 1; if (depth === 0) return splitArgs(src.slice(open + 1, i)); }
    }
  } catch { /* unreadable */ }
  return [];
}

// ---------------------------------------------------------------- the pools of edge values (source text, evaluated fresh for each call)

const POOLS = {
  str: ["''", "' '", "'a'", "'ab'", "'ba'", "'A'", "'constructor'", "'__proto__'", "'0'", "'.'", "'..'", "'/'", "'//'", "'a/../b'", "'..a'", "'a?b#c'", "'%20'", "'%zz'", "'a\\\\b'", "'C:x'", "'x y  z'"],
  num: ['0', '-0', '1', '-1', '2', '3', '5', '1.5', 'NaN', 'Infinity', '10'],
  arr: ['[]', '[1]', '[1,2,3]', '[3,1,2]', '[1,1,2,2,3]', '["a","b","a"]', '[0,-0,NaN,NaN]', '[[1],[2]]', '[{a:1},{a:2}]', '["constructor","a","constructor"]', '[3,3]', '[undefined,null]'],
  obj: ['{}', '{a:1}', '{a:{b:2}}', '{constructor:1}', '{a:1,b:undefined}', 'Object.create(null)'],
  fn: ['x => x', 'x => String(x).length', 'x => x % 2', 'x => "constructor"', '(a, b) => a - b', 'x => !!x'],
  bool: ['true', 'false'],
};
const ALWAYS = ['undefined', 'null'];

function typeOfValue(v) {
  if (typeof v === 'function') return 'fn';
  if (Array.isArray(v)) return 'arr';
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return 'obj';
  return { string: 'str', number: 'num', bigint: 'num', boolean: 'bool' }[typeof v] || '';
}
function typeFromName(name) {
  const n = String(name).replace(/\s*=.*$/, '').replace(/^\.\.\./, '').toLowerCase();
  if (/(^|[^a-z])(fn|func|cb|callback|pred|predicate|mapper|iteratee|compar|key(fn|by)?|by|selector|getter)/.test(n) || /fn$/.test(n)) return 'fn';
  if (/^(n|k|i|j|size|count|limit|len|length|index|num|number|max|min|target|depth|ms|sec|days?|amount|total)$/.test(n)) return 'num';
  if (/(arr|list|items|nums|numbers|words|xs|values|rows|array)$/.test(n)) return 'arr';
  if (/(str|text|path|name|word|s|url|line|input|id)$/.test(n)) return 'str';
  if (/(obj|options|opts|config|map|data|record)$/.test(n)) return 'obj';
  return '';
}

// ---------------------------------------------------------------- the part that runs in the separate process

function runChild(jobFile) {
  const Module = require('module');
  const util = require('util');
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const out = (o) => fs.writeSync(1, JSON.stringify(o) + '\n');
  // budget counts CPU time of this process, not wall clock: under machine load wall time runs out while the child does no work
  const cpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  const left = () => job.budgetMs - cpuMs();
  const realLog = console.log;
  console.log = () => {}; console.info = () => {}; console.warn = () => {}; console.error = () => {};
  const scope = { require, path, process, Buffer };
  const evalSrc = (src) => new Function('require', 'path', 'process', 'Buffer', `return (${src});`)(scope.require, scope.path, scope.process, scope.Buffer);
  const tryEval = (src) => { try { return { ok: true, v: evalSrc(src) }; } catch { return { ok: false }; } };

  const load = () => {
    const filename = job.filename;
    const oldMod = new Module(filename, null);
    oldMod.filename = filename;
    oldMod.paths = Module._nodeModulePaths(path.dirname(filename));
    let oldExports;
    let newExports;
    try { oldMod._compile(job.oldSource, filename); oldExports = oldMod.exports; } catch (e) { return { error: `the old version cannot be loaded: ${e.message}` }; }
    try { newExports = require(filename); } catch (e) { return { error: `the new version cannot be loaded: ${e.message}` }; }
    return { oldExports, newExports };
  };
  const loaded = load();
  if (loaded.error) { out({ note: loaded.error }); out({ end: true }); return; }
  const { oldExports, newExports } = loaded;

  const members = (ex) => {
    const m = new Map();
    if (typeof ex === 'function') m.set('default', ex);
    if (ex && (typeof ex === 'object' || typeof ex === 'function')) for (const k of Object.keys(ex)) m.set(k, ex[k]);
    return m;
  };
  const oldM = members(oldExports);
  const newM = members(newExports);
  const isClass = (f) => /^class\b/.test(Function.prototype.toString.call(f));
  const describe = (r) => (r.threw ? `throws ${r.name}` : util.inspect(r.v, { depth: 3, breakLength: Infinity, maxArrayLength: 12, maxStringLength: 80 }).slice(0, 160));
  // one call runs under a time limit, so an input that makes a function loop forever (chunk(list, 0)) costs a fraction of a second
  const vm = require('vm');
  const caller = new vm.Script('globalThis.__diffF.apply(undefined, globalThis.__diffArgs)');
  let hangs = 0;
  const callOnce = (f, args, ms = CALL_MS) => {
    try {
      globalThis.__diffF = f;
      globalThis.__diffArgs = args;
      const v = caller.runInThisContext({ timeout: ms });
      return { v };
    } catch (e) {
      if (e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') { hangs += 1; return { threw: true, name: 'Timeout', message: `no result within ${ms} ms` }; }
      return { threw: true, name: (e && e.constructor && e.constructor.name) || 'Error', message: String(e && e.message).slice(0, 80) };
    }
  };
  const same = (a, b) => (a.threw || b.threw ? Boolean(a.threw) === Boolean(b.threw) && a.name === b.name : util.isDeepStrictEqual(a.v, b.v));
  const sources = job.sources.map((s) => s.text);
  const summary = {};

  const run = async () => {
    for (const [name, oldF] of oldM) {
      if (left() <= 0) { out({ note: 'time budget used before all functions were compared' }); break; }
      const newF = newM.get(name);
      if (newF === undefined) { out({ diff: { fn: name, kind: 'removed', args: [], old: typeof oldF === 'function' ? 'an exported function' : 'an exported value', now: 'no longer exported' } }); continue; }
      if (typeof oldF !== 'function') {
        if (!util.isDeepStrictEqual(oldF, newF)) out({ diff: { fn: name, kind: 'value', args: [], old: util.inspect(oldF, { depth: 2, breakLength: Infinity }).slice(0, 120), now: util.inspect(newF, { depth: 2, breakLength: Infinity }).slice(0, 120) } });
        continue;
      }
      if (typeof newF !== 'function') { out({ diff: { fn: name, kind: 'removed', args: [], old: 'a function', now: typeof newF } }); continue; }
      if (isClass(oldF) || isClass(newF)) { out({ note: `${name}: a class, not compared` }); continue; }

      // inputs: the calls in the old tests, then one argument at a time from the pools, then a sample of combinations
      const seen = [];
      const seenKey = new Set();
      for (const s of sources) {
        for (const args of extractCalls(s, name)) {
          const k = args.join('\u0001');
          if (!seenKey.has(k) && args.every((a) => tryEval(a).ok)) { seenKey.add(k); seen.push(args); }
        }
      }
      const names = paramNames(oldF);
      const arity = Math.min(6, Math.max(oldF.length, names.length, ...seen.map((a) => a.length), 1));
      const pools = [];
      for (let i = 0; i < arity; i += 1) {
        const types = new Set();
        const own = [];
        for (const args of seen) {
          if (i < args.length) { own.push(args[i]); const t = typeOfValue(evalSrc(args[i])); if (t) types.add(t); }
        }
        const hint = names[i] ? typeFromName(names[i]) : '';
        if (hint) types.add(hint);
        const kinds = types.size ? [...types] : ['str', 'num', 'arr'];
        const typed = kinds.flatMap((t) => (types.size ? POOLS[t] : POOLS[t].slice(0, 5)));
        pools.push([...new Set([...own.slice(0, 12), ...typed, ...ALWAYS])]);
      }
      const base = seen.length ? seen[0].slice() : pools.map((p) => p[0]);
      while (base.length < arity) base.push(pools[base.length][0]);
      const cases = [];
      const caseKey = new Set();
      const add = (args) => { const k = args.join('\u0001'); if (!caseKey.has(k)) { caseKey.add(k); cases.push(args); } };
      for (const a of seen) { add(a); for (let n = a.length - 1; n >= 0; n -= 1) add(a.slice(0, n)); }
      for (let i = 0; i < arity; i += 1) for (const v of pools[i]) { const a = base.slice(); a[i] = v; add(a); if (i > 0) add(a.slice(0, i + 1)); }
      let seed = 12345;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (let k = 0; k < 400 && cases.length < job.maxCases * 2; k += 1) add(pools.map((p) => p[Math.floor(rnd() * p.length)]));

      let nondeterministic = false;
      hangs = 0;
      let shown = 0;
      let ran = 0;
      for (const args of cases.slice(0, job.maxCases)) {
        if (left() <= 0) { out({ note: `${name}: time budget used after ${ran} inputs` }); break; }
        if (hangs > 12) { out({ note: `${name}: stopped after many inputs without a result` }); break; }
        const a1 = args.map((x) => tryEval(x));
        const a2 = args.map((x) => tryEval(x));
        if (a1.some((x) => !x.ok)) continue;
        // an input on which the OLD version never returned did not "work before": it is not compared
        let o = callOnce(oldF, a1.map((x) => x.v));
        if (o.name === 'Timeout') continue;
        let n = callOnce(newF, a2.map((x) => x.v));
        let limit = CALL_MS;
        if (n.name === 'Timeout') {
          // a call can overrun CALL_MS only because the machine is loaded: repeat both with 10x the limit and decide by that
          limit = CALL_MS * 10;
          o = callOnce(oldF, args.map((x) => evalSrc(x)), limit);
          if (o.name === 'Timeout') continue;
          n = callOnce(newF, args.map((x) => evalSrc(x)), limit);
        }
        for (const r of [o, n]) if (r.v && typeof r.v.then === 'function') { r.v = undefined; r.async = true; }
        ran += 1;
        if (same(o, n)) continue;
        // a function that is not deterministic (time, random numbers) cannot be compared this way
        const o2 = callOnce(oldF, args.map((x) => evalSrc(x)), limit);
        if (!same(o, o2)) { nondeterministic = true; break; }
        if (shown < 6) { shown += 1; out({ diff: { fn: name, kind: o.threw ? 'now-returns' : n.threw ? 'now-throws' : 'changed', args, old: describe(o), now: describe(n) } }); }
      }
      summary[name] = nondeterministic ? 'not deterministic, skipped' : ran;
    }
    out({ summary });
    out({ end: true });
  };
  run().catch((e) => { out({ note: `comparison failed: ${e.message}` }); out({ end: true }); }).then(() => { console.log = realLog; process.exit(0); });
}

// ---------------------------------------------------------------- the part that starts it

/**
 * Compares the old and the new version of one file. Returns {ok, diffs, summary, notes, timedOut}.
 * oldSource: text of the file before the change. filename: absolute path of the file. root: the project folder.
 * sources: [{path, text}] files to read calls from (the old tests). Never throws.
 */
function compareVersions({ oldSource, filename, root, sources = [], budgetMs = 15000, maxCases = 250 }) {
  return new Promise((resolve) => {
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-diff-'));
      const child = path.join(dir, 'child.js');
      fs.writeFileSync(child, fs.readFileSync(__filename, 'utf8'));
      const job = path.join(dir, 'job.json');
      fs.writeFileSync(job, JSON.stringify({ oldSource, filename, budgetMs, maxCases, sources: sources.slice(0, 20).map((s) => ({ path: s.path, text: String(s.text).slice(0, 200000) })) }));
      const env = { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '', TEMP: dir, TMP: dir, ELECTRON_RUN_AS_NODE: '1' };
      if (process.env.HUB_DIFF_CALL_MS) env.HUB_DIFF_CALL_MS = process.env.HUB_DIFF_CALL_MS;
      const proc = spawn(process.execPath, ['--permission', `--allow-fs-read=${dir}`, `--allow-fs-read=${root}`, child, 'child', job], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      let errText = '';
      let timedOut = false;
      proc.stdout.on('data', (d) => { if (text.length < OUTPUT_CAP) text += d.toString('utf8'); });
      proc.stderr.on('data', (d) => { if (errText.length < 4000) errText += d.toString('utf8'); });
      const timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32' && proc.pid) spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
        else proc.kill('SIGKILL');
      }, budgetMs + (Number(process.env.DIFFTEST_WALL_SLACK_MS) || 8000));
      const done = () => {
        clearTimeout(timer);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder */ }
        const res = { ok: true, diffs: [], notes: [], summary: {}, timedOut };
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const o = JSON.parse(line);
            if (o.diff) res.diffs.push(o.diff);
            else if (o.note) res.notes.push(o.note);
            else if (o.summary) res.summary = o.summary;
          } catch { /* a cut line */ }
        }
        if (timedOut) res.notes.push('the comparison was stopped at the time limit');
        if (!text.trim() && errText.trim()) { res.ok = false; res.notes.push(errText.trim().slice(0, 300)); }
        resolve(res);
      };
      proc.on('error', (e) => { text = ''; errText = `could not start: ${e.message}`; done(); });
      proc.on('close', done);
    } catch (e) {
      try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve({ ok: false, diffs: [], notes: [String(e.message || e)], summary: {}, timedOut: false });
    }
  });
}

const isTestPath = (p) => /(^|\/)(tests?|__tests__|spec)\//i.test(p) || /\.(test|spec)\.[cm]?js$/i.test(p);
const isComparable = (p) => /\.(c?js)$/i.test(p) && !isTestPath(p);

/** The message that shows the agent where the old and the new behaviour differ. Diffs: [{file, fn, kind, args, old, now}]. */
function diffPrompt(diffs, limit = 10) {
  const rank = { removed: 0, value: 0, 'now-throws': 1, changed: 2, 'now-returns': 3 };
  const perKey = new Map();
  const list = [...diffs].sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9)).filter((d) => { const k = `${d.file}|${d.fn}|${d.kind}`; perKey.set(k, (perKey.get(k) || 0) + 1); return perKey.get(k) <= 2; }).slice(0, limit);
  const lines = list.map((d, i) => {
    const call = d.kind === 'removed' || d.kind === 'value' ? d.fn : `${d.fn}(${d.args.join(', ')})`;
    const text = (s) => String(s).replace(/\s+/g, ' ').slice(0, 150);
    return `${i + 1}. ${d.file}: ${text(call)}\n   before your change: ${text(d.old)}\n   now: ${text(d.now)}`;
  });
  const more = diffs.length > list.length ? `\n(${diffs.length - list.length} more differences not shown)` : '';
  return `Behaviour check by OfflineForeman: the version of your changed files from BEFORE your work and the current version were run on the same inputs (taken from the old tests of the project and from edge values). The results differ here:\n${lines.join('\n')}${more}\n\nGo through the list. If the task statement asks for exactly this difference, leave it. If it does not, the old behaviour worked and you broke it: change the code so that those inputs give the old result again (keep what the statement asks for), run ws_test, and then report. Do not change a test to hide a difference.`;
}

module.exports = { compareVersions, extractCalls, splitArgs, diffPrompt, isComparable, isTestPath, POOLS };

if (require.main === module && process.argv[2] === 'child') runChild(process.argv[3]);
