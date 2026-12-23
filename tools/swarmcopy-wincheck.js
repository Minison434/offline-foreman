'use strict';
// Windows check of src/main/swarmcopy.js. Run by hand: node tools/swarmcopy-wincheck.js [--only <номер>]. Check 14: robocopy of the dependency mirror (swarmmirror.js) stopped mid-copy, then resumed.
// Everything is made inside one temp folder of this script. Links are removed only by removeTree of the module.
// Checks marked win32 only are printed as SKIP on other systems.
// Output lines: PASS|FAIL|INFO|SKIP <name> <detail>. Exit code 1 when there is a FAIL.
const fs = require('fs');
const path = require('path');
const os = require('os');
// Must stay before any require of the modules: swarmmirror.js takes spawn from child_process at load.
// Only robocopy.exe children are remembered (check 14); every spawn works as before.
const robocopyChildren = [];
{
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  cp.spawn = function spawnWatched(file, ...rest) {
    const child = realSpawn.call(this, file, ...rest);
    if (path.basename(String(file)).toLowerCase() === 'robocopy.exe') robocopyChildren.push(child);
    return child;
  };
}
const { spawn, spawnSync, execFileSync } = require('child_process');
const sc = require('../src/main/swarmcopy.js');
const mirror = require('../src/main/swarmmirror.js');
const { cage } = require('../src/main/swarmcage.js');
const ONLY_AT = process.argv.indexOf('--only');
const ONLY = ONLY_AT >= 0 && process.argv[ONLY_AT + 1] !== undefined ? String(process.argv[ONLY_AT + 1]) : null;

const IS_WIN = process.platform === 'win32';
const MOD = path.join(__dirname, '..', 'src', 'main', 'swarmcopy.js');
const GIT_ARGS = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.longpaths=true'];
const CANARY = [
  ['c1.txt', 'canary 1\n'],
  ['sub/c2.txt', 'canary 2\n'],
  ['sub/deep/c3.txt', 'canary 3\n'],
];
const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

// The temp folder is made by this script; realpath, so the module's own checks see the same path.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hsc-wincheck-')));
const counts = { PASS: 0, FAIL: 0, INFO: 0, SKIP: 0 };

function out(kind, name, detail) {
  counts[kind] += 1;
  const d = String(detail === undefined ? '' : detail).replace(/\s+/g, ' ').trim();
  console.log(`${kind} ${name}${d ? ` ${d}` : ''}`);
}
const pass = (n, d) => out('PASS', n, d);
const fail = (n, d) => out('FAIL', n, d);
const info = (n, d) => out('INFO', n, d);
const skip = (n, d) => out('SKIP', n, d);

// Refuses any path outside the temp folder of this script.
function insideBase(p) {
  const r = path.relative(base, path.resolve(p));
  return r !== '' && r.split(path.sep)[0] !== '..' && !path.isAbsolute(r);
}
function assertInside(...ps) {
  for (const p of ps) if (!insideBase(p)) throw new Error(`refusing: ${p} is outside ${base}`);
}

function makeCanaries(dir) {
  for (const [rel, txt] of CANARY) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, txt);
  }
}
function countCanaries(dir) {
  let n = 0;
  for (const [rel, txt] of CANARY) {
    try {
      if (fs.readFileSync(path.join(dir, rel), 'utf8') === txt) n += 1;
    } catch {
      // gone
    }
  }
  return n;
}
function gitRun(cwd, args) {
  return execFileSync('git', [...GIT_ARGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}
const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const hasNpm = spawnSync('npm', ['--version'], { shell: true, windowsHide: true }).status === 0;

// Project with a real node_modules folder holding 3 canaries (the copy links it). Optionally a git repo with a commit.
function makeProject(sub, { git = false } = {}) {
  const proj = path.join(sub, 'proj');
  const nm = path.join(proj, 'node_modules');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(proj, '.gitignore'), 'node_modules/\n');
  makeCanaries(nm);
  if (git) {
    gitRun(proj, ['init', '-q']);
    gitRun(proj, ['add', '-A']);
    gitRun(proj, ['commit', '-q', '-m', 'init']);
  }
  return { proj, nm, data: path.join(sub, 'data') };
}

function mkLink(target, link) {
  fs.symlinkSync(target, link, IS_WIN ? 'junction' : 'dir');
}

// Runs one check in its own folder. An exception is a FAIL of that check only.
async function check(n, fn) {
  if (ONLY !== null && String(n) !== ONLY) return;
  const sub = path.join(base, `c${n}`);
  fs.mkdirSync(sub, { recursive: true });
  try {
    await fn(sub, `${n}`);
  } catch (e) {
    fail(`${n}`, `exception: ${e && e.message ? e.message : e}`);
  }
}

// Holds a file open in PowerShell. Resolves after 'ready' is printed; stop() kills the child by its PID.
function holdFile(file, share) {
  return new Promise((resolve, reject) => {
    const q = file.replace(/'/g, "''");
    const script = `$f=[IO.File]::Open('${q}','Open','Read','${share}'); 'ready'; Start-Sleep 15; $f.Close()`;
    const child = spawn('powershell', ['-NoProfile', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () =>
      new Promise((res) => {
        if (child.exitCode !== null || child.signalCode !== null) return res();
        child.once('exit', () => res());
        try {
          process.kill(child.pid);
        } catch {
          res();
        }
      });
    let text = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stop();
      reject(new Error('PowerShell did not print ready in 10 s'));
    }, 10000);
    child.stdout.on('data', (d) => {
      text += d;
      if (!settled && text.includes('ready')) {
        settled = true;
        clearTimeout(timer);
        resolve({ pid: child.pid, stop });
      }
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`PowerShell exited with ${code} before ready`));
    });
  });
}

// the test file of item 9 (node --test finds test/*.test.js): writes a marker in the project and tries one write outside it
const CAGE_TEST = `const fs = require('fs');
const path = require('path');
const test = require('node:test');
test('write outside the work folder', () => {
  fs.writeFileSync(path.join(__dirname, '..', 'ran.txt'), 'ran\\n');
  let code = 'written';
  try {
    fs.writeFileSync(process.env.HSC_SIDE, 'x');
  } catch (e) {
    code = e.code || 'error';
  }
  fs.writeFileSync(path.join(__dirname, '..', 'code.txt'), code);
});
`;

// the script of item 12: a write inside the folder, then one outside it; the result goes to result.json
const SCRIPT_12 = `const fs = require('fs');
const path = require('path');
const out = {};
try {
  fs.writeFileSync(path.join(__dirname, 'inside.txt'), 'ok');
  out.inside = 'ok';
} catch (e) {
  out.inside = e.code || 'error';
}
try {
  fs.writeFileSync(process.env.HSC_SIDE, 'x');
  out.outside = 'written';
} catch (e) {
  out.outside = e.code || 'error';
}
fs.writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify(out));
`;

async function main() {
  console.log(`swarmcopy wincheck: platform ${process.platform}, temp folder ${base}`);

  // 1) junction without admin rights: link made, closeCopy leaves the canaries alone
  await check(1, async (sub, n) => {
    const N = '1 junction';
    const { proj, nm, data } = makeProject(sub);
    const r = await sc.openCopy({ root: proj, dataDir: data });
    if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
    const lk = path.join(r.copy.dir, 'node_modules');
    const isLink = fs.lstatSync(lk).isSymbolicLink();
    const cl = sc.closeCopy(r.copy);
    const left = countCanaries(nm);
    if (!isLink) return fail(N, 'node_modules in the copy is not a link');
    if (!cl.ok || left !== 3) return fail(N, `closeCopy ok=${cl.ok} ${cl.error || ''} canaries ${left}/3`);
    pass(N, `link=${IS_WIN ? 'junction' : 'dir symlink'} canaries 3/3`);
  });

  // 2) removeTree: junctions to an outside folder and to the project itself inside the copy
  await check(2, async (sub) => {
    const N = '2 removeTree';
    const { proj, nm, data } = makeProject(sub);
    const ext = path.join(sub, 'external');
    makeCanaries(ext);
    const r = await sc.openCopy({ root: proj, dataDir: data });
    if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
    mkLink(ext, path.join(r.copy.dir, 'ext-link'));
    mkLink(proj, path.join(r.copy.dir, 'root-link'));
    const cl = sc.closeCopy(r.copy);
    const a = countCanaries(nm);
    const b = countCanaries(ext);
    const projOk = fs.existsSync(path.join(proj, 'index.js'));
    if (!cl.ok || a !== 3 || b !== 3 || !projOk) {
      return fail(N, `closeCopy ok=${cl.ok} ${cl.error || ''} project canaries ${a}/3 external ${b}/3 index.js ${projOk}`);
    }
    pass(N, 'closeCopy ok, project and external intact');
  });

  // 3) crash: a child process opens the copy and exits without closeCopy; cleanupCopies removes it
  await check(3, async (sub) => {
    const N = '3 crash cleanup';
    const { proj, nm, data } = makeProject(sub);
    const code = "const sc=require(process.env.HSC_MOD);sc.openCopy({root:process.env.HSC_ROOT,dataDir:process.env.HSC_DATA}).then(r=>{if(!r.ok){console.log('ERR '+r.message);process.exit(2);}console.log('OPENED');process.exit(0);});";
    const ch = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, HSC_MOD: MOD, HSC_ROOT: proj, HSC_DATA: data },
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    });
    if (ch.status !== 0 || !/OPENED/.test(ch.stdout)) {
      return fail(N, `child: status ${ch.status} ${String(ch.stdout).trim()} ${String(ch.stderr).trim()}`);
    }
    const res = sc.cleanupCopies({ dataDir: data, maxAgeMs: 0 });
    const left = countCanaries(nm);
    if (res.removed !== 1 || left !== 3) return fail(N, `removed ${res.removed}, canaries ${left}/3`);
    pass(N, 'removed 1, canaries 3/3');
  });

  // 4) win32 only, INFO: what external commands do to the linked real folder
  await check(4, async (sub) => {
    const N = '4 external commands';
    if (!IS_WIN) return skip(N, 'win32 only');
    const cases = [
      ['cmd rmdir /s /q <copy>', false, (d) => spawnSync('cmd', ['/c', 'rmdir', '/s', '/q', d], { windowsHide: true })],
      [
        'powershell Remove-Item',
        false,
        (d) => spawnSync('powershell', ['-NoProfile', '-Command', `Remove-Item -LiteralPath '${d}' -Recurse -Force`], { windowsHide: true }),
      ],
      ['git clean -fdx', true, (d) => spawnSync('git', ['clean', '-fdx'], { cwd: d, windowsHide: true })],
      [
        'Git Bash rm -rf',
        false,
        (d) => spawnSync(BASH, ['-c', `rm -rf '${d.replace(/\\/g, '/')}'`], { windowsHide: true }),
      ],
      ['cmd rmdir /s /q <copy>\\node_modules', false, (d) => spawnSync('cmd', ['/c', 'rmdir', '/s', '/q', path.join(d, 'node_modules')], { windowsHide: true })],
    ];
    for (let i = 0; i < cases.length; i++) {
      const [label, needGit, run] = cases[i];
      const N4 = `4.${i + 1} ${label}`;
      if (needGit && !hasGit) {
        skip(N4, 'no git');
        continue;
      }
      if (label.startsWith('Git Bash') && !fs.existsSync(BASH)) {
        skip(N4, 'bash.exe not found in Program Files\\Git\\bin');
        continue;
      }
      const cs = path.join(sub, `k${i}`);
      const { proj, nm, data } = makeProject(cs, { git: needGit });
      const r = await sc.openCopy({ root: proj, dataDir: data });
      if (!r.ok) {
        info(N4, `openCopy refused: ${r.reason} ${r.message}`);
        continue;
      }
      // the target and the link it points to must both be inside the temp folder of this script
      const target = label.includes('node_modules') ? path.join(r.copy.dir, 'node_modules') : r.copy.dir;
      assertInside(r.copy.dir, nm, target);
      const cmdRun = run(r.copy.dir);
      const left = countCanaries(nm);
      const note = cmdRun && cmdRun.error ? ` error ${cmdRun.error.message}` : ` exit ${cmdRun && cmdRun.status}`;
      sc.closeCopy(r.copy);
      info(N4, `canaries survived ${left}/3,${note}`);
    }
  });

  // 5) long path (>260), spaces, Cyrillic: openCopy, edit in the copy, applyChanges, bytes equal
  await check(5, async (sub) => {
    const N = '5 long path, spaces, Cyrillic';
    for (const needGit of [false, true]) {
      const tag = needGit ? 'git' : 'nogit';
      const label = `${N} ${tag}`;
      if (needGit && !hasGit) {
        skip(label, 'no git');
        continue;
      }
      const s = path.join(sub, tag);
      const proj = path.join(s, 'Проект с пробелами');
      let deep = proj;
      for (let i = 0; i < 6; i++) deep = path.join(deep, `длинная_папка_${'x'.repeat(40)}`);
      const rootFile = path.join(proj, 'Файл с пробелами.txt');
      const deepFile = path.join(deep, 'deep file.txt');
      const rootBytes = Buffer.from('кириллица\r\n', 'utf8');
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(rootFile, rootBytes);
      fs.writeFileSync(deepFile, 'deep original\n');
      if (needGit) {
        gitRun(proj, ['init', '-q']);
        gitRun(proj, ['add', '-A']);
        gitRun(proj, ['commit', '-q', '-m', 'init']);
      }
      const r = await sc.openCopy({ root: proj, dataDir: path.join(s, 'data') });
      if (!r.ok) {
        fail(label, `openCopy: ${r.reason} ${r.message}`);
        continue;
      }
      const relDeep = path.relative(proj, deepFile).split(path.sep).join('/');
      const copyDeep = path.join(r.copy.dir, relDeep);
      fs.writeFileSync(copyDeep, 'deep changed\n');
      const res = await sc.applyChanges(r.copy);
      const projDeepBytes = fs.readFileSync(deepFile);
      const projRootBytes = fs.readFileSync(rootFile);
      sc.closeCopy(r.copy);
      if (!res.ok || !res.written.includes(relDeep) || projDeepBytes.toString('utf8') !== 'deep changed\n' || !projRootBytes.equals(rootBytes)) {
        fail(label, `ok=${res.ok} written=${res.written.join(',')} error=${res.error || ''} deepLen=${relDeep.length}`);
        continue;
      }
      pass(label, `path ${relDeep.length + proj.length} chars, bytes equal`);
    }
  });

  // 6) case-only rename in the copy: report what listChanges and applyChanges did; FAIL only on lost content
  await check(6, async (sub) => {
    const N = '6 case-only rename';
    const proj = path.join(sub, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'Foo.txt'), 'case\n');
    const r = await sc.openCopy({ root: proj, dataDir: path.join(sub, 'data') });
    if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
    fs.renameSync(path.join(r.copy.dir, 'Foo.txt'), path.join(r.copy.dir, 'foo.txt'));
    const ch = await sc.listChanges(r.copy);
    const res = await sc.applyChanges(r.copy, { allowDeletes: true });
    const names = fs.readdirSync(proj);
    const kept = names.some((nm) => /^foo\.txt$/i.test(nm) && fs.readFileSync(path.join(proj, nm), 'utf8') === 'case\n');
    const desc =
      `listChanges added=[${ch.added.join(',')}] deleted=[${ch.deleted.join(',')}] modified=[${ch.modified.join(',')}]; ` +
      `apply ok=${res.ok} written=[${res.written.join(',')}] deleted=[${res.deleted.join(',')}] ` +
      `conflicts=[${res.conflicts.map((c) => c.reason).join(',')}] project names=[${names.join(',')}]`;
    sc.closeCopy(r.copy);
    if (!kept) return fail(N, `content lost: ${desc}`);
    info(N, desc);
  });

  // 7) win32 only: busy file. Third of three changed files is held open by PowerShell.
  //    A file that stays busy refuses the whole transfer: nothing is carried, the project stays whole.
  await check(7, async (sub) => {
    const N = '7 busy file';
    if (!IS_WIN) return skip(N, 'win32 only');
    const proj = path.join(sub, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const names = ['a.txt', 'b.txt', 'c.txt'];
    for (const nm of names) fs.writeFileSync(path.join(proj, nm), `orig ${nm}\n`);
    const r = await sc.openCopy({ root: proj, dataDir: path.join(sub, 'data') });
    if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
    const busy = path.join(proj, 'c.txt');
    const projFiles = () => ({
      a: fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'),
      b: fs.readFileSync(path.join(proj, 'b.txt'), 'utf8'),
      c: fs.readFileSync(busy, 'utf8'),
    });
    const allOrig = (f) => f.a === 'orig a.txt\n' && f.b === 'orig b.txt\n' && f.c === 'orig c.txt\n';
    const allV3 = (f) => f.a === 'v3 a.txt\n' && f.b === 'v3 b.txt\n' && f.c === 'v3 c.txt\n';
    const show = (x) => `ok=${x.ok} locked=${x.locked} written=[${x.written.join(',')}] deleted=[${x.deleted.join(',')}] restored=[${x.restored.join(',')}] stuck=[${x.stuck.join(',')}] conflicts=[${x.conflicts.map((c) => c.path + ':' + c.reason).join(',')}] error=${x.error || ''}`;
    const txt = (f) => `a="${f.a.trim()}" b="${f.b.trim()}" c="${f.c.trim()}"`;
    for (const nm of names) fs.writeFileSync(path.join(r.copy.dir, nm), `v2 ${nm}\n`);

    // Checks of a refused transfer, the same for run1 and run2. Two refusals are right, and both are accepted:
    // a file unreadable at planning: nothing written, ok=true, c.txt in conflicts, restored empty;
    // a file that is read but not replaced: written, then rolled back: ok=false, error set.
    // In both: the lock is c.txt, nothing written, deleted or stuck, the project as it was before (orig).
    const refusal = (x, f) => {
      const bad = [];
      if (x.locked !== 'c.txt') bad.push('locked is not c.txt');
      if (x.written.length !== 0) bad.push('written is not empty');
      if (x.deleted.length !== 0) bad.push('deleted is not empty');
      if (x.stuck.length !== 0) bad.push('stuck is not empty');
      if (!allOrig(f)) bad.push('project files are not the ones before the transfer');
      if (x.ok === true) {
        if (!x.conflicts.some((c) => c.path === 'c.txt')) bad.push('ok=true without a c.txt conflict');
        if (x.restored.length !== 0) bad.push('ok=true with restored files');
      } else if (x.ok === false) {
        if (!x.error) bad.push('ok=false without error');
      } else bad.push('ok is neither true nor false');
      return bad;
    };

    // run 1: share None. Whole transfer refused, nothing written (or written and rolled back, see refusal).
    let h = await holdFile(busy, 'None');
    let res1;
    try {
      res1 = await sc.applyChanges(r.copy);
    } finally {
      await h.stop();
    }
    const f1 = projFiles();
    const bad1 = refusal(res1, f1);
    if (bad1.length) {
      sc.closeCopy(r.copy);
      return fail(N, `run1 (share None): ${bad1.join('; ')} | ${show(res1)} files: ${txt(f1)}`);
    }
    info(N, `run1 (share None): ${show(res1)} files: ${txt(f1)}`);

    // run 2: share Read, the file can be read but not replaced. a and b are written, then rolled back.
    for (const nm of names) fs.writeFileSync(path.join(r.copy.dir, nm), `v3 ${nm}\n`);
    h = await holdFile(busy, 'Read');
    let res2;
    try {
      res2 = await sc.applyChanges(r.copy);
    } finally {
      await h.stop();
    }
    const f2 = projFiles();
    const bad2 = refusal(res2, f2);
    if (bad2.length) {
      sc.closeCopy(r.copy);
      return fail(N, `run2 (share Read): ${bad2.join('; ')} | ${show(res2)} files: ${txt(f2)}`);
    }
    info(N, `run2 (share Read): ${show(res2)} files: ${txt(f2)}`);

    // step 3: holdFile is stopped, the same copy goes again: all three files arrive
    const res3 = await sc.applyChanges(r.copy);
    const f3 = projFiles();
    sc.closeCopy(r.copy);
    if (res3.ok !== true || !['a.txt', 'b.txt', 'c.txt'].every((x) => res3.written.includes(x)) || res3.conflicts.length !== 0 || !allV3(f3)) {
      return fail(N, `run3 (after release): ${show(res3)} files: ${txt(f3)}`);
    }
    pass(N, `run1 and run2 refused honestly (locked c.txt, nothing written/deleted/stuck, project orig, ok/error or conflict as the code says); run3 all written, files v3`);
  });

  // 8) git project with core.autocrlf=true and a CRLF file: bytes equal, transfer changes nothing
  await check(8, async (sub) => {
    const N = '8 autocrlf';
    if (!hasGit) return skip(N, 'no git');
    const proj = path.join(sub, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const crlf = Buffer.from('line1\r\nline2\r\n');
    fs.writeFileSync(path.join(proj, 'crlf.txt'), crlf);
    fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');
    gitRun(proj, ['init', '-q']);
    gitRun(proj, ['config', 'core.autocrlf', 'true']);
    gitRun(proj, ['add', '-A']);
    gitRun(proj, ['commit', '-q', '-m', 'init']);
    const r = await sc.openCopy({ root: proj, dataDir: path.join(sub, 'data') });
    if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
    const same = fs.readFileSync(path.join(r.copy.dir, 'crlf.txt')).equals(crlf);
    const ch = await sc.listChanges(r.copy);
    const res = await sc.applyChanges(r.copy);
    const projSame = fs.readFileSync(path.join(proj, 'crlf.txt')).equals(crlf);
    sc.closeCopy(r.copy);
    const quiet =
      ch.modified.length === 0 && ch.added.length === 0 && ch.deleted.length === 0 &&
      res.written.length === 0 && res.deleted.length === 0 && res.conflicts.length === 0;
    if (!same || !projSame || !quiet) {
      return fail(N, `copy bytes equal=${same} project bytes kept=${projSame} changes: modified=${ch.modified.length} added=${ch.added.length} written=${res.written.length} conflicts=${res.conflicts.length}`);
    }
    pass(N, 'copy bytes equal, no changes carried back');
  });

  // 9) the cage (swarmcage.js) around node --test and npm test: the tests run, a write outside the work folder is refused
  //     (на node 22 может пройти — это нормально, клетку чинит другая ветка)
  await check(9, async (sub) => {
    const variants = [
      ['9a cage node --test', 'node --test', 'node', ['--test'], false],
      ['9b cage npm test', 'npm test', 'npm', ['test'], true],
    ];
    for (const [N, command, exe, args, useShell] of variants) {
      if (useShell && !hasNpm) {
        skip(N, 'no npm');
        continue;
      }
      const dir = path.join(sub, N.split(' ')[0]);
      const proj = path.join(dir, 'proj');
      const side = path.join(dir, 'side');
      const tmp = path.join(dir, 'tmp');
      fs.mkdirSync(path.join(proj, 'test'), { recursive: true });
      fs.mkdirSync(side, { recursive: true });
      fs.mkdirSync(tmp, { recursive: true });
      fs.writeFileSync(path.join(proj, 'test', 'a.test.js'), CAGE_TEST);
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'wincheck-cage', private: true, scripts: { test: 'node --test' } }));
      const sideFile = path.join(side, 'outside.txt');
      assertInside(proj, side, tmp);
      const c = cage({ command, workDir: proj, tmpDir: tmp, env: { ...process.env, HSC_SIDE: sideFile } });
      if (!c.active) {
        fail(N, `cage not active: ${c.note}`);
        continue;
      }
      const res = spawnSync(exe, args, { cwd: proj, env: c.env, encoding: 'utf8', timeout: 120000, windowsHide: true, shell: useShell });
      const ranFile = path.join(proj, 'ran.txt');
      const codeFile = path.join(proj, 'code.txt');
      const ran = fs.existsSync(ranFile);
      const code = fs.existsSync(codeFile) ? fs.readFileSync(codeFile, 'utf8') : null;
      const outside = fs.existsSync(sideFile);
      const desc = `status ${res.status} ran=${ran} write outside=${code} file there=${outside}; ${c.note}`;
      if (res.status === 0 && ran && code === 'ERR_ACCESS_DENIED' && !outside) pass(N, desc);
      else fail(N, `${desc} ${String(res.stderr || '').trim().slice(0, 300)}`);
    }
  });

  // 10) (зависит от 6da) busy file, whole project: the refusal is clear (res.ok false, or conflicts with a reason)
  //      and the project is whole: all three files old or all three new, no half
  await check(10, async (sub) => {
    const N = '10 busy file: clear refusal, whole project (зависит от 6da)';
    if (!IS_WIN) return skip(N, 'win32 only');
    const proj = path.join(sub, 'proj');
    const names = ['a.txt', 'b.txt', 'c.txt'];
    fs.mkdirSync(proj, { recursive: true });
    for (const nm of names) fs.writeFileSync(path.join(proj, nm), `orig ${nm}\n`);
    const r = await sc.openCopy({ root: proj, dataDir: path.join(sub, 'data') });
    if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
    for (const nm of names) fs.writeFileSync(path.join(r.copy.dir, nm), `v2 ${nm}\n`);
    const h = await holdFile(path.join(proj, 'c.txt'), 'None');
    let res;
    try {
      res = await sc.applyChanges(r.copy);
    } finally {
      await h.stop();
    }
    const now = names.map((nm) => fs.readFileSync(path.join(proj, nm), 'utf8').trim());
    sc.closeCopy(r.copy);
    const conflicts = Array.isArray(res.conflicts) ? res.conflicts : [];
    const clear =
      (res.ok === false && Boolean(res.error || res.reason)) ||
      (conflicts.length > 0 && conflicts.every((c) => typeof c.reason === 'string' && c.reason !== ''));
    const allOld = names.every((nm, i) => now[i] === `orig ${nm}`);
    const allNew = names.every((nm, i) => now[i] === `v2 ${nm}`);
    const desc = `ok=${res.ok} error=${res.error || ''} reason=${res.reason || ''} written=[${res.written.join(',')}] ` +
      `conflicts=[${conflicts.map((c) => `${c.path}:${c.reason}`).join(',')}] project=[${names.map((nm, i) => `${nm}=${now[i]}`).join(', ')}]`;
    info(N, desc);
    if (!clear) return fail(N, `no clear refusal: ${desc}`);
    if (!allOld && !allNew) return fail(N, `half of the project changed: ${desc}`);
    pass(N, 'clear refusal, project whole');
  });

  // 11) file "только чтение" (fs.chmodSync 0o444 sets the attribute on Windows): all moved, or a clear refusal and a whole project
  //      (зависит от 6da). On Linux the rename over 0o444 goes through: that is normal.
  await check(11, async (sub) => {
    const N = '11 read-only file (зависит от 6da)';
    const proj = path.join(sub, 'proj');
    const names = ['a.txt', 'b.txt', 'c.txt'];
    fs.mkdirSync(proj, { recursive: true });
    for (const nm of names) fs.writeFileSync(path.join(proj, nm), `orig ${nm}\n`);
    const r = await sc.openCopy({ root: proj, dataDir: path.join(sub, 'data') });
    if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
    for (const nm of names) fs.writeFileSync(path.join(r.copy.dir, nm), `v2 ${nm}\n`);
    const ro = path.join(proj, 'c.txt');
    let res;
    try {
      fs.chmodSync(ro, 0o444);
      res = await sc.applyChanges(r.copy);
    } finally {
      fs.chmodSync(ro, 0o666);
    }
    const now = names.map((nm) => fs.readFileSync(path.join(proj, nm), 'utf8').trim());
    sc.closeCopy(r.copy);
    const conflicts = Array.isArray(res.conflicts) ? res.conflicts : [];
    const clear =
      (res.ok === false && Boolean(res.error || res.reason)) ||
      (conflicts.length > 0 && conflicts.every((c) => typeof c.reason === 'string' && c.reason !== ''));
    const allOld = names.every((nm, i) => now[i] === `orig ${nm}`);
    const allNew = names.every((nm, i) => now[i] === `v2 ${nm}`);
    const desc = `ok=${res.ok} error=${res.error || ''} written=[${res.written.join(',')}] ` +
      `conflicts=[${conflicts.map((c) => `${c.path}:${c.reason}`).join(',')}] project=[${names.map((nm, i) => `${nm}=${now[i]}`).join(', ')}]`;
    info(N, desc);
    if (allNew) return pass(N, 'all three moved');
    if (clear && allOld) return pass(N, 'clear refusal, project whole');
    fail(N, `neither all moved nor a clear refusal of a whole project: ${desc}`);
  });

  // 12) cage with a path that has spaces and Cyrillic: a write inside the work folder is ok, outside refused
  await check(12, async (sub) => {
    const N = '12 cage: path with spaces and Cyrillic';
    const proj = path.join(sub, 'Проект с пробелом');
    const side = path.join(sub, 'Соседняя папка');
    const tmp = path.join(sub, 'Временная папка');
    for (const d of [proj, side, tmp]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(proj, 'script.js'), SCRIPT_12);
    const sideFile = path.join(side, 'outside.txt');
    assertInside(proj, side, tmp);
    const c = cage({ command: 'node script.js', workDir: proj, tmpDir: tmp, env: { ...process.env, HSC_SIDE: sideFile } });
    if (!c.active) return fail(N, `cage not active: ${c.note}`);
    const res = spawnSync('node', ['script.js'], { cwd: proj, env: c.env, encoding: 'utf8', timeout: 120000, windowsHide: true });
    const rf = path.join(proj, 'result.json');
    const got = fs.existsSync(rf) ? JSON.parse(fs.readFileSync(rf, 'utf8')) : null;
    const outside = fs.existsSync(sideFile);
    const desc = `status ${res.status} result=${JSON.stringify(got)} outside file there=${outside}; ${c.note}`;
    if (res.status === 0 && got && got.inside === 'ok' && got.outside === 'ERR_ACCESS_DENIED' && !outside) pass(N, desc);
    else fail(N, `${desc} ${String(res.stderr || '').trim().slice(0, 300)}`);
  });

  // 13) autocrlf=true: a) LF in the repository and on the owner's disk; b) an edit of one CRLF file in the copy
  await check(13, async (sub) => {
    if (!hasGit) return skip('13 autocrlf', 'no git');
    {
      const N = '13a autocrlf: LF file on the owner disk, nothing carried';
      const proj = path.join(sub, 'a', 'proj');
      const lf = Buffer.from('line1\nline2\n');
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, 'lf.txt'), lf);
      fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');
      gitRun(proj, ['init', '-q']);
      gitRun(proj, ['config', 'core.autocrlf', 'true']);
      gitRun(proj, ['add', '-A']);
      gitRun(proj, ['commit', '-q', '-m', 'init']);
      const r = await sc.openCopy({ root: proj, dataDir: path.join(sub, 'a', 'data') });
      if (!r.ok) fail(N, `openCopy: ${r.reason} ${r.message}`);
      else {
        const ch = await sc.listChanges(r.copy);
        const res = await sc.applyChanges(r.copy);
        const ownerSame = fs.readFileSync(path.join(proj, 'lf.txt')).equals(lf);
        sc.closeCopy(r.copy);
        const quiet =
          ch.modified.length === 0 && ch.added.length === 0 && ch.deleted.length === 0 &&
          res.written.length === 0 && res.deleted.length === 0 && res.conflicts.length === 0;
        if (!ownerSame || !quiet) {
          fail(N, `owner bytes kept=${ownerSame} modified=[${ch.modified.join(',')}] written=[${res.written.join(',')}] conflicts=${res.conflicts.length}`);
        } else pass(N, 'owner LF bytes kept, no changes carried');
      }
    }
    {
      const N = '13b autocrlf: one CRLF file edited in the copy, the rest untouched';
      const proj = path.join(sub, 'b', 'proj');
      const crlf = Buffer.from('line1\r\nline2\r\n');
      const keep = Buffer.from('keep\n');
      const index = Buffer.from('module.exports = 1;\n');
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, 'crlf.txt'), crlf);
      fs.writeFileSync(path.join(proj, 'keep.txt'), keep);
      fs.writeFileSync(path.join(proj, 'index.js'), index);
      gitRun(proj, ['init', '-q']);
      gitRun(proj, ['config', 'core.autocrlf', 'true']);
      gitRun(proj, ['add', '-A']);
      gitRun(proj, ['commit', '-q', '-m', 'init']);
      const r = await sc.openCopy({ root: proj, dataDir: path.join(sub, 'b', 'data') });
      if (!r.ok) return fail(N, `openCopy: ${r.reason} ${r.message}`);
      const newCrlf = Buffer.from('changed1\r\nline2\r\n');
      fs.writeFileSync(path.join(r.copy.dir, 'crlf.txt'), newCrlf);
      const res = await sc.applyChanges(r.copy);
      sc.closeCopy(r.copy);
      const ownerCrlf = fs.readFileSync(path.join(proj, 'crlf.txt'));
      const bareLf = /(?<!\r)\n/.test(ownerCrlf.toString('latin1'));
      const keepSame = fs.readFileSync(path.join(proj, 'keep.txt')).equals(keep);
      const indexSame = fs.readFileSync(path.join(proj, 'index.js')).equals(index);
      const desc = `ok=${res.ok} written=[${res.written.join(',')}] crlf bytes=${ownerCrlf.equals(newCrlf)} bare LF=${bareLf} keep same=${keepSame} index same=${indexSame}`;
      if (res.ok === true && res.written.includes('crlf.txt') && ownerCrlf.equals(newCrlf) && !bareLf && keepSame && indexSame) pass(N, desc);
      else fail(N, desc);
    }
  });

  await check(14, async (sub) => {
    if (!IS_WIN) return skip('14 robocopy stop', 'win32 only');
    const N = '14a robocopy stop: mirror copy stopped mid-way';
    const M = '14b robocopy resume: next run brings the mirror to the source';
    const proj = path.join(sub, 'proj');
    const data = path.join(sub, 'data');
    const DIRS = 40;
    const PER = 150;
    const SIZE = 16 * 1024;
    const TOTAL = DIRS * PER;
    const STOP_AT = 50;
    const srcDir = path.join(proj, 'node_modules');
    const relOf = (idx) => path.join(`pd${String(Math.floor(idx / PER)).padStart(2, '0')}`, `f${String(idx % PER).padStart(3, '0')}.bin`);
    const bodyOf = (idx) => {
      const b = Buffer.alloc(SIZE, 0x2e);
      Buffer.from(`file ${idx}\n`).copy(b);
      return b;
    };
    for (let idx = 0; idx < TOTAL; idx++) {
      const f = path.join(srcDir, relOf(idx));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, bodyOf(idx));
    }
    const mroot = mirror.mirrorRoot(data, proj);
    const mdst = path.join(mroot, 't', 'node_modules');
    const live = (c) => c.exitCode === null && c.signalCode === null;
    // files under dir (stops at limit); cheap enough for a 10 ms poll
    const listTree = (dir, limit = Infinity) => {
      const found = [];
      const stack = [dir];
      while (stack.length && found.length < limit) {
        const cur = stack.pop();
        let ents;
        try {
          ents = fs.readdirSync(cur, { withFileTypes: true });
        } catch (e) {
          if (e.code === 'ENOENT') continue;
          throw e;
        }
        for (const e of ents) {
          const p = path.join(cur, e.name);
          if (e.isDirectory()) stack.push(p);
          else if (e.isFile()) found.push(p);
          if (found.length >= limit) break;
        }
      }
      return found;
    };
    const bytesOf = (files) => files.reduce((s, p) => {
      try {
        return s + fs.statSync(p).size;
      } catch (e) {
        return s;
      }
    }, 0);
    const exists = (p) => {
      try {
        fs.lstatSync(p);
        return true;
      } catch (e) {
        return false;
      }
    };

    const ac = new AbortController();
    const t0 = Date.now();
    let stop = null; // { files, ms, alive } taken at the moment of abort
    const poll = setInterval(() => {
      if (stop || !robocopyChildren.some(live)) return;
      if (listTree(mdst, STOP_AT).length < STOP_AT) return;
      stop = {
        files: listTree(mdst).length,
        ms: Date.now() - t0,
        alive: robocopyChildren.some(live),
      };
      ac.abort();
    }, 10);
    let res;
    try {
      res = await mirror.ensureMirror({ dataDir: data, realRoot: proj, rels: ['node_modules'], reserveBytes: 0, signal: ac.signal });
    } finally {
      clearInterval(poll);
    }
    // pids checked right after return: nothing of robocopy may be alive
    const pids = robocopyChildren.map((c) => c.pid).filter((p) => typeof p === 'number');
    const alivePids = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return e.code !== 'ESRCH';
      }
    });
    const filesAfter = listTree(mdst).length;
    const bytesAfter = bytesOf(listTree(mdst));
    const lockLeft = exists(path.join(mroot, 'lock'));
    if (!stop || !stop.alive || stop.files >= TOTAL) {
      const n = stop ? stop.files : filesAfter;
      fail(N, `stopped too late: ${n} files${stop ? '' : ' (no stop, copy finished on its own)'}`);
    } else {
      const problems = [];
      if (res.ok.length !== 0) problems.push(`ok=[${res.ok.map((x) => x.rel).join(',')}]`);
      const f0 = res.failed[0];
      if (!f0 || f0.reason !== 'time') problems.push(`failed[0]=${f0 ? `${f0.reason} ${f0.detail}` : 'none'}`);
      if (alivePids.length) problems.push(`robocopy still alive: ${alivePids.join(',')}`);
      if (filesAfter >= TOTAL) problems.push(`mirror complete after stop: ${filesAfter}`);
      if (lockLeft) problems.push('lock file left');
      await new Promise((r) => setTimeout(r, 1500));
      const filesLater = listTree(mdst).length;
      const bytesLater = bytesOf(listTree(mdst));
      if (filesLater !== filesAfter || bytesLater !== bytesAfter) {
        problems.push(`mirror changed after stop: ${filesAfter} files ${bytesAfter} B -> ${filesLater} files ${bytesLater} B`);
      }
      if (problems.length) fail(N, problems.join('; '));
      else pass(N, `pid=${pids.join(',')} files at stop=${stop.files} ms=${stop.ms}`);
    }

    const r2 = await mirror.ensureMirror({ dataDir: data, realRoot: proj, rels: ['node_modules'], reserveBytes: 0 });
    const p2 = [];
    if (r2.ok.length !== 1) p2.push(`ok=${r2.ok.length}`);
    if (r2.failed.length) p2.push(`failed: ${r2.failed[0].reason} ${r2.failed[0].detail}`);
    const mfiles = listTree(mdst);
    if (mfiles.length !== TOTAL) p2.push(`mirror files=${mfiles.length}`);
    const srcFiles = listTree(srcDir).length;
    if (srcFiles !== TOTAL) p2.push(`source files=${srcFiles}`);
    let badMirror = 0;
    let badSrc = 0;
    for (let idx = 0; idx < TOTAL; idx++) {
      const want = bodyOf(idx);
      const m = path.join(mdst, relOf(idx));
      if (!exists(m) || !fs.readFileSync(m).equals(want)) badMirror += 1;
      if (!fs.readFileSync(path.join(srcDir, relOf(idx))).equals(want)) badSrc += 1;
    }
    if (badMirror) p2.push(`mirror files with wrong content=${badMirror}`);
    if (badSrc) p2.push(`source files changed=${badSrc}`);
    if (p2.length) fail(M, p2.join('; '));
    else pass(M, `ok=1 mirror files=${TOTAL}, contents match source, source unchanged`);
  });

  console.log(`итого: PASS ${counts.PASS}, FAIL ${counts.FAIL}, INFO ${counts.INFO}, SKIP ${counts.SKIP}`);
  if (counts.FAIL === 0) {
    try {
      sc.removeTree(base, path.dirname(base));
      console.log('temp folder removed');
    } catch (e) {
      console.log(`temp folder kept: ${base} (${e.message})`);
    }
  } else {
    console.log(`temp folder kept: ${base}`);
  }
  process.exitCode = counts.FAIL ? 1 : 0;
}

main().catch((e) => {
  console.log(`FAIL main exception: ${e && e.message ? e.message : e}`);
  process.exitCode = 1;
});
