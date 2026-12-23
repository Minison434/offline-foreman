// Running one command for the project agent (the ws_run tool). There is no shell: the command line is split into
// arguments here, shell operators are refused, and the program is started directly. Only commands whose start is on the
// allowlist run without asking; the rest are confirmed by the person first (see workspace.js).
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { isTest } = require('./mapparse');

const OUTPUT_KEEP = 20000; // characters of output kept while the command runs (the tail)
const TAIL = 6000; // characters of output returned to the model

const DEFAULT_ALLOWLIST = [
  'git status', 'git diff', 'git log', 'git add', 'git commit', 'git checkout -b', 'git branch', 'git stash list',
  'npm test', 'npm run', 'pytest', 'cargo check', 'cargo test', 'rg', 'ls', 'dir',
];

// Characters that chain or substitute commands. "$(" is refused through the "(" it contains.
const OPERATORS = new Set(['|', '&', ';', '<', '>', '`', '(', ')']);

// Windows commands that exist only inside cmd.exe
const WIN_BUILTINS = new Set(['dir', 'type']);

// Tools that Windows starts through a .cmd file (npm.cmd and so on); they run through cmd.exe
const WIN_SHELL_TOOLS = new Set(['npm', 'npx', 'yarn', 'pnpm']);

// Characters cmd.exe interprets; an argument with one of them is refused for .cmd/.bat commands
const WIN_CMD_FORBIDDEN = /[&|<>^%!()"]/;

/**
 * Splits a command line into argv. Spaces separate words; '...' and "..." group words and are removed.
 * No escapes: a backslash is an ordinary character. Returns {argv} or {error}.
 */
function parseCommand(str) {
  const s = String(str ?? '');
  const argv = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        argv.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    if (ch === '\n' || ch === '\r' || OPERATORS.has(ch)) return { error: s.includes('\\"') ? 'shell operators are not allowed. \\" does not escape a quote here: inside "..." use \'...\' for strings, or write a script file and run it' : 'shell operators are not allowed' };
    cur += ch;
    inToken = true;
  }
  if (quote) return { error: 'unbalanced quotes' };
  if (inToken) argv.push(cur);
  if (!argv.length) return { error: 'empty command' };
  return { argv };
}

/** True when the start of argv is one of the allowlist entries, word by word. The first word ignores case. */
function isAllowed(argv, allowlist) {
  if (!Array.isArray(argv) || !argv.length || !Array.isArray(allowlist)) return false;
  return allowlist.some((entry) => {
    const words = String(entry || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length || words.length > argv.length) return false;
    return words.every((w, i) => (i === 0 ? w.toLowerCase() === String(argv[0]).toLowerCase() : w === argv[i]));
  });
}

/**
 * Absolute path of [rel] inside [root], with links resolved, or null when it is outside or does not exist.
 * An empty [rel] means the root itself.
 */
function cwdInside(root, rel) {
  let base;
  let real;
  try {
    base = fs.realpathSync(path.resolve(String(root || '')));
    real = fs.realpathSync(path.resolve(base, String(rel || '').trim() || '.'));
  } catch {
    return null;
  }
  const r = path.relative(base, real);
  if (r === '') return real;
  if (path.isAbsolute(r) || r.split(path.sep)[0] === '..') return null;
  return real;
}

// Read-only and test commands the swarm checks may run with nobody asked (see checkAllowed).
const GIT_READ = new Set(['status', 'diff', 'log', 'show']);
const NPM_SCRIPTS = new Set(['test', 'lint', 'typecheck', 'check']);
// Long options of git that write a file or start a program; a prefix of one of them is refused too (git takes prefixes)
const GIT_BAD_LONG = ['--output', '--ext-diff', '--textconv', '--exec'];

// pytest options that only pick the output or the set of tests; any other option (--basetemp, --junitxml, -p, ...) is refused
const PYTEST_OK = new Set(['-q', '-v', '-x']);
// rg options that start a program (--pre, --hostname-bin); the '=' form is refused too
const RG_BAD = ['--pre', '--hostname-bin'];

// pytest: an option must be in PYTEST_OK; any other argument (a path, a.py::name) must not contain '='.
function pytestOk(rest) {
  return rest.every((a) => (a.startsWith('-') ? PYTEST_OK.has(a) : !a.includes('=')));
}

// True when a git argument (after the subcommand) writes a file or starts a program.
function badGitArg(a) {
  if (a === '-o') return true;
  if (!a.startsWith('--') || a === '--') return false;
  const name = a.split('=')[0];
  return GIT_BAD_LONG.some((long) => long.startsWith(name));
}

/**
 * Filter for the commands the swarm checks run with nobody asked. True only for read-only and test commands:
 * git status|diff|log|show (no flag before the subcommand, no writing options), npm test and npm run test|lint|typecheck|check
 * (no arguments at all), pytest, cargo check|test (no --fix), rg (no --pre), ls, dir, and a node/python file that is a test
 * file. Anything else is false. This is not the ws_run allowlist: the caller still asks that list.
 * Arguments are checked too: pytest takes only -q/-v/-x as options and no '=' in its other arguments; cargo check|test
 * take no option at all (the name of a test only); rg refuses --pre and --hostname-bin; node/python take exactly one
 * argument, the test file.
 */
function checkAllowed(argv) {
  if (!Array.isArray(argv) || !argv.length) return false;
  const name = String(argv[0]).toLowerCase();
  const rest = argv.slice(1).map(String);
  if (name === 'git') return rest.length >= 1 && GIT_READ.has(rest[0]) && !rest.some(badGitArg);
  if (name === 'npm') {
    if (rest.length === 1 && rest[0] === 'test') return true;
    return rest.length === 2 && rest[0] === 'run' && NPM_SCRIPTS.has(rest[1]);
  }
  if (name === 'pytest') return pytestOk(rest);
  if (name === 'ls' || name === 'dir') return true;
  if (name === 'cargo') return rest.length >= 1 && (rest[0] === 'check' || rest[0] === 'test') && rest.slice(1).every((a) => !a.startsWith('-'));
  if (name === 'rg') return !rest.some((a) => RG_BAD.some((bad) => a === bad || a.startsWith(bad + '=')));
  if (SCRIPT_RUNNERS[name]) return rest.length === 1 && !rest[0].startsWith('-') && isTest(rest[0]);
  return false;
}

const SCRIPT_RUNNERS = {
  node: ['.js', '.mjs', '.cjs'],
  python: ['.py'],
  python3: ['.py'],
  py: ['.py'],
};

/**
 * True when argv is `node <file>` or `python <file>` (python3, py) and the file is an existing regular file inside
 * [root] (links out are refused). The file must be the first argument: a flag before it (-e, -c, --test, ...) makes it
 * false. Anything after the file is the script's own arguments. Any error gives false.
 */
function isScriptRun(argv, root, cwd) {
  try {
    if (!Array.isArray(argv) || argv.length < 2 || !root || !cwd) return false;
    const exts = SCRIPT_RUNNERS[String(argv[0]).toLowerCase()];
    if (!exts) return false;
    const file = String(argv[1]);
    if (!file || file.startsWith('-')) return false;
    if (!exts.includes(path.extname(file).toLowerCase())) return false;
    const real = cwdInside(root, path.resolve(String(cwd), file));
    if (real === null) return false;
    return fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

/** True on Windows when argv must run through cmd.exe: .cmd/.bat files, npm-like tools and cmd builtins. */
function needsCmd(name) {
  const lower = String(name).toLowerCase();
  return /\.(cmd|bat)$/.test(lower) || WIN_SHELL_TOOLS.has(lower) || WIN_BUILTINS.has(lower);
}

/**
 * The cmd.exe call for argv: {file: 'cmd.exe', args: ['/d', '/s', '/c', line]}, where line is the command line built
 * from argv. An argument with a character cmd.exe interprets gives {error} and nothing runs. Arguments with spaces
 * are wrapped in double quotes; when the line starts with a quote it is wrapped once more, because /s strips the
 * outer pair.
 */
function buildWinCmd(argv) {
  const [name, ...rest] = argv;
  const lower = String(name).toLowerCase();
  const parts = [WIN_SHELL_TOOLS.has(lower) ? `${lower}.cmd` : String(name), ...rest].map(String);
  if (parts.some((p) => WIN_CMD_FORBIDDEN.test(p))) return { error: 'argument has characters that are not allowed for .cmd commands' };
  let line = parts.map((p) => (p === '' || /\s/.test(p) ? `"${p}"` : p)).join(' ');
  if (line.startsWith('"')) line = `"${line}"`;
  return { file: 'cmd.exe', args: ['/d', '/s', '/c', line] };
}

/**
 * Runs argv without a shell. Resolves {ok, code, output, timedOut, timeoutSec}; never rejects. [output] is the tail of
 * stdout and stderr. On timeout the process is killed and the result is returned at once.
 */
function runArgv({ argv, cwd, timeoutSec = 120, platform = process.platform, spawnFn = spawn, env, keep = OUTPUT_KEEP }) {
  return new Promise((resolve) => {
    const [name, ...rest] = argv;
    let cmd = name;
    let args = rest;
    let winOpts = {};
    if (platform === 'win32' && needsCmd(name)) {
      const built = buildWinCmd(argv);
      if (built.error) {
        resolve({ ok: false, code: null, timedOut: false, timeoutSec, output: built.error });
        return;
      }
      cmd = built.file;
      args = built.args;
      winOpts = { windowsVerbatimArguments: true };
    }
    let out = '';
    let timedOut = false;
    let done = false;
    let timer = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, code: null, timedOut, timeoutSec, ...r });
    };
    const add = (d) => {
      out = (out + d.toString()).slice(-keep);
    };
    let child;
    try {
      // on Linux the child leads its own process group, so a timeout can stop what it started too
      // env is passed only when given: without it the spawn options are the same as before
      const envOpt = env ? { env } : {};
      child = spawnFn(cmd, args, { cwd, shell: false, windowsHide: true, detached: platform !== 'win32', ...winOpts, ...envOpt });
    } catch (e) {
      finish({ output: String(e.message || e) });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
        else if (Number.isInteger(child.pid) && child.pid > 1) {
          try {
            process.kill(-child.pid, 'SIGKILL'); // the whole process group
          } catch {
            child.kill('SIGKILL');
          }
        } else child.kill('SIGKILL');
      } catch { /* the process is already gone */ }
      finish({ output: out });
    }, timeoutSec * 1000);
    if (child.stdout) child.stdout.on('data', add);
    if (child.stderr) child.stderr.on('data', add);
    child.on('error', (e) => finish({ output: out + String(e.message || e) }));
    child.on('close', (code) => finish({ ok: code === 0, code, output: out }));
  });
}

/** Text for the model: the exit line, then the tail of the output. */
function formatOutput(r) {
  const head = r.timedOut ? `timed out after ${r.timeoutSec} s` : `exit code ${r.code}`;
  const out = String(r.output || '');
  if (!out) return head;
  if (out.length <= TAIL) return `${head}\n${out}`;
  return `${head}\n[...truncated, showing the last ${TAIL} characters]\n${out.slice(-TAIL)}`;
}

module.exports = { parseCommand, DEFAULT_ALLOWLIST, isAllowed, checkAllowed, cwdInside, isScriptRun, buildWinCmd, runArgv, formatOutput };
