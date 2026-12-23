// was the changed code ever run? A live run changed Dart files and "checked" them with a JavaScript copy of
// their logic: every run was green, the changed code never ran. A command counts only if it, or a file it runs, refers
// to a changed code file (path, import, read). No model calls.
const fs = require('fs');
const path = require('path');
const { parseCommand } = require('./runcmd');
const { isTestPath, isTmpTest } = require('./agentboost');

const CODE = /\.([cm]?[jt]sx?|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|dart|swift|lua|vue|svelte)$/i; // text and data files are not code
const SKIP = new Set(['node_modules', '.git', 'build', 'dist', 'target', 'venv', '.venv', '__pycache__', '.dart_tool', 'vendor']);
const RUNNERS = /^(node|python[\d.]*|py|pytest|bash|sh|pwsh|powershell|ruby|php|deno|bun|npm|yarn|pnpm|npx|jest|vitest|mocha|flutter|dart)$/;
// these build the whole project from source: every changed file of the language is in what they run
const COMPILERS = { go: /\.go$/i, cargo: /\.rs$/i, dotnet: /\.cs$/i, mvn: /\.(java|kt)$/i, mvnw: /\.(java|kt)$/i, gradle: /\.(java|kt)$/i, gradlew: /\.(java|kt)$/i, tsc: /\.[cm]?tsx?$/i, make: CODE, ctest: CODE };
const DEPTH = 4;
// a file of these languages is run only by its own tools: a script of another language that reads it runs a copy at best
const NATIVE = [[/\.dart$/i, /^(dart|flutter)$/], [/\.go$/i, /^go$/], [/\.rs$/i, /^cargo$/], [/\.(java|kt)$/i, /^(java|mvnw?|gradlew?)$/], [/\.cs$/i, /^dotnet$/], [/\.(c|h|cpp|hpp)$/i, /^(make|ctest)$/], [/\.swift$/i, /^swift$/]];

const slash = (p) => String(p).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripComments = (file, text) => (/\.(py|rb|sh|ps1)$/i.test(file) ? text.replace(/(^|\s)#.*$/gm, '$1') : text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:"'\\])\/\/.*$/gm, '$1'));

/** True when [text] names [file]: its path or file name, or an import of it. */
function refersTo(text, file) {
  const parts = file.split('/');
  const base = parts[parts.length - 1];
  if (new RegExp(`(^|[^\\w-])${esc(base)}(?![\\w-])`).test(text)) return true;
  let stem = base.replace(/\.[^.]+$/, '');
  if ((stem === 'index' || stem === '__init__') && parts.length > 1) stem = parts[parts.length - 2];
  if (/\.[cm]?[jt]sx?$/i.test(base)) return new RegExp(`(require\\s*\\(|\\bimport\\b|\\bfrom\\b)[^\\n;]*['"][^'"\\n]*(?<![\\w-])${esc(stem)}['"]`).test(text);
  if (/\.py$/i.test(base)) return new RegExp(`(^|[;\\n"'])\\s*(from|import)\\s[^\\n;]*\\b${esc(stem)}\\b|-m\\s+[\\w.]*\\b${esc(stem)}\\b`).test(text);
  return false;
}

/** root() - the project folder; testCommand - what ws_test runs. */
function createRunCoverage({ root, testCommand = '' }) {
  const changed = new Map(); // changed code file -> was it run after its last edit

  const read = (rel) => {
    try {
      const abs = path.resolve(root(), rel);
      return fs.statSync(abs).isFile() && fs.statSync(abs).size < 1e6 ? fs.readFileSync(abs, 'utf8') : null;
    } catch { return null; }
  };
  function projectFiles() {
    const out = [];
    const walk = (rel, depth) => {
      let entries = [];
      try { entries = fs.readdirSync(path.resolve(root(), rel || '.'), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= 3000) return;
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { if (depth < 8 && !SKIP.has(e.name) && !e.name.startsWith('.')) walk(p, depth + 1); } else if (CODE.test(e.name)) out.push(p);
      }
    };
    walk('', 0);
    return out;
  }

  function noteEdit(edit) {
    if (!edit || !edit.path) return;
    const p = slash(edit.path);
    if (CODE.test(p) && !isTestPath(p) && !isTmpTest(p) && !/\.tmp\./.test(p)) changed.set(p, false);
  }

  function noteRun(tool, args) {
    if ((tool !== 'ws_run' && tool !== 'ws_test') || ![...changed.values()].includes(false)) return;
    const command = tool === 'ws_test' ? String(testCommand || '') : String((args || {}).command || '');
    const cwd = slash(String((args || {}).cwd || '')).replace(/^\.$/, '');
    const argv = parseCommand(command).argv || [];
    const tool0 = String(argv[0] || '').replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    const at = (p) => (cwd ? `${cwd}/${slash(p)}` : slash(p));
    const own = argv.length && /[\\/]/.test(argv[0]) && read(at(argv[0])) !== null;
    const compiles = COMPILERS[tool0] || (/^(npm|yarn|pnpm|flutter|dart)$/.test(tool0) && argv.some((x) => /^build/.test(x)) ? CODE : null);
    if (compiles) { for (const f of changed.keys()) if (compiles.test(f)) changed.set(f, true); return; }
    if (command && !own && !RUNNERS.test(tool0)) return; // looking at a file is not running it

    const files = projectFiles();
    const can = (f) => own || NATIVE.every(([ext, tools]) => !ext.test(f) || tools.test(tool0));
    const mark = (f) => { if (changed.has(f) && can(f)) changed.set(f, true); };
    const queue = [{ text: command, depth: 0 }];
    const seen = new Set();
    const add = (file, depth) => {
      if (seen.has(file)) return;
      seen.add(file);
      mark(file);
      const text = read(file);
      if (text !== null) queue.push({ text: stripComments(file, text), depth });
    };
    for (const a of argv.slice(own ? 0 : 1)) if (!a.startsWith('-') && read(at(a)) !== null) add(at(a), 0);
    // a test run without named files runs the test files under its folders
    const testRun = !command || /(^|\s)(--test|test|pytest|unittest|jest|vitest|mocha)(\s|:|$)/.test(command);
    if (testRun && ![...seen].some((f) => isTestPath(f))) {
      const dirs = argv.slice(1).filter((a) => !a.startsWith('-') && !/\.\w+$/.test(a)).map((a) => at(a).replace(/\/+$/, '')).filter((d) => files.some((f) => f.startsWith(`${d}/`)));
      const tests = files.filter((f) => isTestPath(f) && (dirs.length ? dirs.some((d) => f.startsWith(`${d}/`)) : !cwd || f.startsWith(`${cwd}/`)));
      // no test file is recognised: what the run covers cannot be told, so nothing is claimed
      if (!tests.length) { for (const f of changed.keys()) mark(f); return; }
      for (const f of tests) add(f, 0);
      if (/^(npm|yarn|pnpm)$/.test(tool0)) queue.push({ text: read(at('package.json')) || '', depth: 0 });
    }
    while (queue.length) {
      const { text, depth } = queue.shift();
      for (const [f, ran] of changed) if (!ran && refersTo(text, f)) { add(f, depth + 1); mark(f); }
      if (depth < DEPTH) for (const f of files) if (!seen.has(f) && refersTo(text, f)) add(f, depth + 1);
    }
  }

  /** The changed code files that are still there, when none of them was ever run; else []. */
  function neverRun() {
    const here = [...changed].filter(([f]) => read(f) !== null);
    return here.length && here.every(([, ran]) => !ran) ? here.map(([f]) => f) : [];
  }

  return { noteEdit, noteRun, neverRun };
}

const NEVER_RUN = { Russian: 'Изменённый код ни разу не запускался.', Ukrainian: 'Змінений код жодного разу не запускався.', English: 'The changed code was never run.' };

module.exports = { createRunCoverage, refersTo, NEVER_RUN };
