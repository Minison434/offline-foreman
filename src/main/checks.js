// Checks that run on a worker's answer: pulling code out of it and running the manager's tests against it.
// Languages: JavaScript (the app's own runtime), Dart (the Dart SDK on PATH, e.g. the one inside Flutter), Python (a real install on PATH).
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn, spawnSync } = require('child_process');

const OUTPUT_CAP = 8000;

const LANGUAGES = {
  javascript: { fence: 'javascript', aliases: ['javascript', 'js', 'node', 'mjs', 'cjs'], solution: 'solution.js', tests: 'tests.js' },
  dart: { fence: 'dart', aliases: ['dart'], solution: 'solution.dart', tests: 'tests.dart' },
  python: { fence: 'python', aliases: ['python', 'py', 'python3'], solution: 'solution.py', tests: 'tests.py' },
};

/** The code block of [language] in [text] (the last one: models put the final version last), or null. */
function extractCode(text, language) {
  const names = (LANGUAGES[language] || { aliases: [language] }).aliases;
  // the whole info string is read: a block whose info string contains "selftest" is the worker's own test script, not the code
  const blocks = [...String(text).matchAll(/```([^\n]*)\n([\s\S]*?)```/g)]
    .filter((m) => !/\bselftest\b/i.test(m[1]))
    .map((m) => ({ lang: (/^[\w+-]*/.exec(m[1].trim())[0] || '').toLowerCase(), code: m[2] }));
  const same = blocks.filter((b) => names.includes(b.lang));
  const pick = same.length ? same : blocks.filter((b) => b.lang === '');
  return pick.length ? pick[pick.length - 1].code.replace(/\s+$/, '') + '\n' : null;
}

/** The syntax error message of a JavaScript test script, or null when it compiles (or the language cannot be checked without running). */
function testSyntaxError(code, language = 'javascript') {
  if (language !== 'javascript') return null;
  try {
    new vm.Script(String(code));
    return null;
  } catch (e) {
    return String(e.message || e);
  }
}

function findOnPath(names, skip) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || (skip && skip.test(dir))) continue;
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* not here */ }
    }
  }
  return null;
}

const runtimes = new Map();

/**
 * How to run tests of [language]: {command, args, shell, env} or null when no real runtime is installed.
 * Python is accepted only when `--version` really prints a version (the Windows Store launcher does not).
 */
function runtimeFor(language, tests) {
  if (runtimes.has(language)) return runtimes.get(language);
  let rt = null;
  if (language === 'javascript') {
    rt = { command: process.execPath, args: [tests], env: { ELECTRON_RUN_AS_NODE: '1' } };
  } else if (language === 'dart') {
    const dart = findOnPath(['dart.exe', 'dart.bat', 'dart']);
    if (dart) rt = { command: dart, args: ['--enable-asserts', tests], shell: /\.(bat|cmd)$/i.test(dart), env: {} };
  } else if (language === 'python') {
    const py = findOnPath(['python.exe', 'python3.exe', 'python', 'python3'], /WindowsApps/i);
    if (py) {
      const v = spawnSync(py, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
      if (v.status === 0 && /^Python \d/.test(`${v.stdout}${v.stderr}`.trim())) rt = { command: py, args: [tests], env: {} };
    }
  }
  runtimes.set(language, rt);
  return rt;
}

/** True when tests in [language] can run on this computer. */
function canRun(language) {
  return Boolean(LANGUAGES[language] && runtimeFor(language, LANGUAGES[language].tests));
}

/**
 * Runs a test script against the worker's code in a throw-away folder.
 * The code is saved as solution.<ext>, the tests as tests.<ext> (they import ./solution); exit code 0 = passed.
 * The environment is nearly empty (no tokens or keys), there is a time limit and the output is capped.
 */
function runTests({ language = 'javascript', code, tests, timeoutSec = 20, command, env = {} }) {
  return new Promise((resolve) => {
    const spec = LANGUAGES[language];
    const rt = spec ? runtimeFor(language, spec.tests) : null;
    if (!rt) return resolve({ ok: false, timedOut: false, unavailable: true, output: `no ${language} runtime is installed` });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-test-'));
    fs.writeFileSync(path.join(dir, spec.solution), code);
    fs.writeFileSync(path.join(dir, spec.tests), tests);
    const base = { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '', TEMP: dir, TMP: dir };
    if (language === 'dart') {
      // the Dart launcher script needs the usual Windows folders; they hold no secrets
      for (const k of ['ComSpec', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'PUB_CACHE']) if (process.env[k]) base[k] = process.env[k];
    }
    const cleanEnv = { ...base, ...rt.env, ...env };
    const exe = command || rt.command;
    // JavaScript runs under Node's permission model: read and write only inside the test folder, no child processes
    const args = language === 'javascript' ? ['--permission', `--allow-fs-read=${dir}`, `--allow-fs-write=${dir}`, spec.tests] : rt.args;
    const child = rt.shell
      ? spawn(`"${exe}" ${args.join(' ')}`, { cwd: dir, env: cleanEnv, windowsHide: true, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(exe, args, { cwd: dir, env: cleanEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let timedOut = false;
    const add = (d) => { if (out.length < OUTPUT_CAP) out += d.toString('utf8'); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
    }, timeoutSec * 1000);
    const finish = (ok, extra) => {
      clearTimeout(timer);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder; the system cleans it later */ }
      resolve({ ok, timedOut, output: (out.slice(0, OUTPUT_CAP) + (extra || '')).trim() });
    };
    child.on('error', (e) => finish(false, `could not start: ${e.message}`));
    child.on('close', (code2) => finish(code2 === 0 && !timedOut, timedOut ? `\n(stopped after ${timeoutSec} s)` : ''));
  });
}

// A boot script that runs the model's script with the dangerous parts of the standard library switched off:
// no network, no subprocesses, no deleting or renaming files. It is a guard against accidents, not a security boundary.
const PY_BOOT = [
  'import sys, os, runpy',
  "for _m in ('socket','ssl','urllib','urllib2','urllib3','http','requests','ftplib','smtplib','telnetlib','subprocess','ctypes','multiprocessing','webbrowser','xmlrpc'):",
  '    sys.modules[_m] = None',
  'def _no(*a, **k):',
  "    raise PermissionError('not allowed here')",
  "for _n in ('system','popen','startfile','execv','execve','execl','execvp','spawnl','spawnv','spawnlp','kill','remove','unlink','rmdir','removedirs','rename'):",
  '    if hasattr(os, _n): setattr(os, _n, _no)',
  'import builtins, io',
  '_root = os.path.realpath(os.getcwd())',
  '_open = builtins.open',
  'def _guarded_open(file, *a, **k):',
  '    if isinstance(file, (str, bytes, os.PathLike)):',
  '        p = os.path.realpath(os.fsdecode(file))',
  '        if not (p == _root or p.startswith(_root + os.sep)):',
  "            raise PermissionError('only files in the working folder can be opened')",
  '    return _open(file, *a, **k)',
  'builtins.open = _guarded_open',
  'io.open = _guarded_open',
  "sys.argv = ['script.py']",
  "runpy.run_path('script.py', run_name='__main__')",
  '',
].join('\n');

/**
 * Runs a Python [script] on [files] ({name: text}) in a throw-away folder and returns {ok, output, timedOut}.
 * Standard library only; the script reads its data from the files by name. Same limits as the tests: tiny environment,
 * time limit, capped output.
 */
function runScript({ script, files = {}, timeoutSec = 20, outputCap = OUTPUT_CAP }) {
  return new Promise((resolve) => {
    const rt = runtimeFor('python', 'script.py');
    if (!rt) return resolve({ ok: false, timedOut: false, unavailable: true, output: 'no python runtime is installed' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-data-'));
    fs.writeFileSync(path.join(dir, 'script.py'), script);
    fs.writeFileSync(path.join(dir, '_boot.py'), PY_BOOT);
    for (const [name, text] of Object.entries(files)) {
      if (/^[\w.-]{1,60}$/.test(name)) fs.writeFileSync(path.join(dir, name), text);
    }
    const env = { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '', TEMP: dir, TMP: dir, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' };
    const child = spawn(rt.command, ['-X', 'utf8', '-s', '_boot.py'], { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let timedOut = false;
    const add = (d) => { if (out.length < outputCap) out += d.toString('utf8'); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
    }, timeoutSec * 1000);
    const finish = (ok, extra) => {
      clearTimeout(timer);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder; the system cleans it later */ }
      resolve({ ok, timedOut, output: (out.slice(0, outputCap) + (out.length >= outputCap ? '\n(output cut)' : '') + (extra || '')).trim() });
    };
    child.on('error', (e) => finish(false, `could not start: ${e.message}`));
    child.on('close', (code) => finish(code === 0 && !timedOut, timedOut ? `\n(stopped after ${timeoutSec} s)` : ''));
  });
}

module.exports = { LANGUAGES, extractCode, runTests, runScript, testSyntaxError, canRun };
