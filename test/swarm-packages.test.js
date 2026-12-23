'use strict';
// package rule of a swarm copy. Installs go only into the copy; global installs and Python installs
// outside a venv inside the copy are refused as noAsk (no question to the owner). Real folders only, temp dirs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sw = require('../src/main/swarmwork');
const { dirLink } = require('./links');

function mkCopy({ linked = [] } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-pkg-')));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-pkg-root-'));
  return { dir, root, copy: { dir, root, linked: linked.slice(), depsStamp: {} } };
}
function cleanup(...ps) {
  for (const p of ps) fs.rmSync(p, { recursive: true, force: true });
}
// a real venv inside the copy: folder with pyvenv.cfg and bin/ (and Scripts/)
function realVenv(dir, name = '.venv-copy') {
  const v = path.join(dir, name);
  fs.mkdirSync(path.join(v, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(v, 'Scripts'), { recursive: true });
  fs.writeFileSync(path.join(v, 'pyvenv.cfg'), 'home = /usr/bin\n');
  return v;
}
const WHY_VENV = /only into a virtual environment inside the copy/;

// ---- 1. global installs: always a refusal without a question ----
test('1) global installs are refused as noAsk, whatever the flags or wrappers', () => {
  const { dir, root, copy } = mkCopy();
  try {
    const cmds = [
      'npm i -g x',
      'npm --prefix x i -g',
      'npm install --location=global x',
      'pnpm add -g x',
      'bun add -g x',
      'yarn global add x',
      'cmd /c "npm i -g x"',
      'bash -c "npm i --global x"',
      'cargo install x',
      'cargo +nightly install x',
      'pipx install x',
      'poetry add x',
      'poetry install',
    ];
    for (const cmd of cmds) {
      const r = sw.depsRule(copy, cmd, { cwd: dir });
      assert.equal(r && r.noAsk, true, `must refuse without a question: ${cmd}`);
      assert.match(r.why, /globally/, cmd);
    }
  } finally {
    cleanup(dir, root);
  }
});

test('1) pip --user is refused as noAsk, also from a venv inside the copy', () => {
  const { dir, root, copy } = mkCopy();
  try {
    const v = realVenv(dir);
    for (const cmd of ['pip install --user x', 'pip3 install --user=true x', `${v}/bin/pip install --user x`, '.venv-copy/bin/pip install --user x']) {
      const r = sw.depsRule(copy, cmd, { cwd: dir });
      assert.equal(r && r.noAsk, true, cmd);
      assert.match(r.why, /pip --user/, cmd);
    }
  } finally {
    cleanup(dir, root);
  }
});

test('1) uv pip and bare pip outside a venv are refused as noAsk with the venv hint', () => {
  const { dir, root, copy } = mkCopy();
  try {
    for (const cmd of ['pip install x', 'pip3.11 install x', 'python -m pip install x', 'py -m pip -q install x', 'uv pip install --system x', 'uv pip install x', 'cmd /c "pip install x"', 'bash -c "pip install x"']) {
      const r = sw.depsRule(copy, cmd, { cwd: dir });
      assert.equal(r && r.noAsk, true, cmd);
      assert.match(r.why, WHY_VENV, cmd);
    }
  } finally {
    cleanup(dir, root);
  }
});

// ---- 2. node_modules / vendor: the link is replaced by the copy's own folder, then the command runs ----
test('2) an npm install with a linked node_modules makes the copy own folder and runs (returns null)', () => {
  const { dir, root, copy } = mkCopy({ linked: ['node_modules'] });
  try {
    fs.mkdirSync(path.join(root, 'node_modules', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'lib', 'i.js'), 'x\n');
    dirLink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
    assert.equal(sw.depsRule(copy, 'npm install x', { cwd: dir }), null);
    assert.equal(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false);
    assert.deepEqual(copy.linked, []);
  } finally {
    cleanup(dir, root);
  }
});

test('2) npm test keeps the linked node_modules', () => {
  const { dir, root, copy } = mkCopy({ linked: ['node_modules'] });
  try {
    assert.equal(sw.depsRule(copy, 'npm test', { cwd: dir }), null);
    assert.deepEqual(copy.linked, ['node_modules']);
  } finally {
    cleanup(dir, root);
  }
});

// ---- 3. Python: only from a venv inside the copy ----
test('3) a venv inside the copy: pip, python -m pip, Windows Scripts form, option before install are allowed', () => {
  const { dir, root, copy } = mkCopy();
  try {
    realVenv(dir);
    for (const cmd of [
      '.venv-copy/bin/pip install x',
      '.venv-copy/bin/python -m pip install x',
      '.venv-copy/bin/python -m pip -q install x',
      '.venv-copy\\Scripts\\python.exe -m pip install x',
      '.venv-copy\\Scripts\\pip.exe install x',
      '.venv-copy/bin/pip list',
    ]) {
      assert.equal(sw.depsRule(copy, cmd, { cwd: dir }), null, cmd);
    }
  } finally {
    cleanup(dir, root);
  }
});

test('3) a venv inside the copy, command run from a subfolder of the copy: allowed', () => {
  const { dir, root, copy } = mkCopy();
  try {
    realVenv(dir);
    fs.mkdirSync(path.join(dir, 'sub'));
    assert.equal(sw.depsRule(copy, '../.venv-copy/bin/pip install x', { cwd: path.join(dir, 'sub') }), null);
  } finally {
    cleanup(dir, root);
  }
});

test('3) a bare pip next to a venv part (&&) is refused: every part is checked', () => {
  const { dir, root, copy } = mkCopy();
  try {
    realVenv(dir);
    const r = sw.depsRule(copy, '.venv-copy/bin/pip install x && pip install y', { cwd: dir });
    assert.equal(r && r.noAsk, true);
    assert.match(r.why, WHY_VENV);
  } finally {
    cleanup(dir, root);
  }
});

test('3) the bypass: .venv/bin/pip when .venv is a link to the owner venv is refused', () => {
  const { dir, root, copy } = mkCopy({ linked: ['.venv'] });
  try {
    const ownVenv = realVenv(root, '.venv');
    dirLink(ownVenv, path.join(dir, '.venv'));
    for (const cmd of ['.venv/bin/pip install x', '.venv/bin/python -m pip install x', '.venv\\Scripts\\python.exe -m pip install x']) {
      const r = sw.depsRule(copy, cmd, { cwd: dir });
      assert.equal(r && r.noAsk, true, cmd);
      assert.match(r.why, WHY_VENV, cmd);
    }
  } finally {
    cleanup(dir, root);
  }
});

test('3) the bypass: a venv under a linked parent folder of the copy is refused', () => {
  const { dir, root, copy } = mkCopy();
  try {
    const real = path.join(root, 'outer');
    realVenv(real, 'venv-real');
    dirLink(real, path.join(dir, 'outer'));
    const r = sw.depsRule(copy, 'outer/venv-real/bin/pip install x', { cwd: dir });
    assert.equal(r && r.noAsk, true);
    assert.match(r.why, WHY_VENV);
  } finally {
    cleanup(dir, root);
  }
});

test('3) a venv folder without pyvenv.cfg is not a venv: refused', () => {
  const { dir, root, copy } = mkCopy();
  try {
    fs.mkdirSync(path.join(dir, 'fake', 'bin'), { recursive: true });
    const r = sw.depsRule(copy, 'fake/bin/pip install x', { cwd: dir });
    assert.equal(r && r.noAsk, true);
    assert.match(r.why, WHY_VENV);
  } finally {
    cleanup(dir, root);
  }
});

test('3) a venv outside the copy is refused', () => {
  const { dir, root, copy } = mkCopy();
  try {
    realVenv(root, 'owner-venv');
    const r = sw.depsRule(copy, '../owner-venv/bin/pip install x', { cwd: dir });
    assert.equal(r && r.noAsk, true);
    assert.match(r.why, WHY_VENV);
  } finally {
    cleanup(dir, root);
  }
});

test('3) the venv install form is refused for --user even when it is the venv', () => {
  const { dir, root, copy } = mkCopy();
  try {
    realVenv(dir);
    const r = sw.depsRule(copy, '.venv-copy/bin/python -m pip install --user x', { cwd: dir });
    assert.equal(r && r.noAsk, true);
  } finally {
    cleanup(dir, root);
  }
});

// ---- 4. venv creation: never in a folder linked to the project ----
const WHY_LINKED = /only in a new folder of the copy, never in a folder linked to the project/;
test('4) python -m venv into a linked folder of the copy is refused as noAsk (python, python3, py, virtualenv, uv)', () => {
  const { copy, dir, root } = mkCopy({ linked: ['.venv'] });
  try {
    for (const cmd of ['python -m venv .venv', 'python3 -m venv .venv', 'py -m venv .venv', 'virtualenv .venv', 'uv venv .venv', 'uv venv', 'python -m venv --prompt x .venv', 'python -m venv .venv/sub', 'python -m venv ./.venv && ls']) {
      const r = sw.depsRule(copy, cmd, { cwd: dir });
      assert.ok(r && r.noAsk === true, `${cmd}: refused`);
      assert.match(r.why, WHY_LINKED, cmd);
    }
  } finally {
    cleanup(dir, root);
  }
});
test('4) python -m venv through the owner real folder path (a linked folder) is refused as noAsk', () => {
  const { copy, dir, root } = mkCopy({ linked: ['.venv'] });
  try {
    const r = sw.depsRule(copy, `python -m venv "${path.join(root, '.venv')}"`, { cwd: dir });
    assert.ok(r && r.noAsk === true, 'the real .venv of the owner is refused');
  } finally {
    cleanup(dir, root);
  }
});
test('4) uv venv with no argument in a copy with a linked .venv is refused; a new folder name is allowed', () => {
  const { copy, dir, root } = mkCopy({ linked: ['.venv'] });
  try {
    assert.equal(sw.depsRule(copy, 'uv venv newenv', { cwd: dir }), null, 'a new folder is allowed');
    assert.equal(sw.depsRule(copy, 'python -m venv .venv-copy', { cwd: dir }), null, 'a new folder is allowed');
    assert.ok(sw.depsRule(copy, 'uv venv', { cwd: dir }).noAsk, 'no argument = .venv, linked: refused');
  } finally {
    cleanup(dir, root);
  }
});
test('4) a venv in a folder that is not linked is allowed (the copy own folder)', () => {
  const { copy, dir, root } = mkCopy({ linked: [] });
  try {
    assert.equal(sw.depsRule(copy, 'python -m venv .venv', { cwd: dir }), null);
  } finally {
    cleanup(dir, root);
  }
});

// ---- 5. listChanges: a folder with pyvenv.cfg and no copied file under it is one record, reason venv ----
const swarmcopy = require('../src/main/swarmcopy');
test('5) a venv folder of the swarm under any name: one skipped record {path:"<rel>/", reason:"venv"}, not walked', async () => {
  const { dir, root } = mkCopy({ linked: [] });
  try {
    realVenv(dir, 'env-copy'); // any name, with pyvenv.cfg
    fs.writeFileSync(path.join(dir, 'env-copy', 'lib.py'), 'x = 1\n');
    fs.mkdirSync(path.join(dir, 'sub'));
    realVenv(path.join(dir, 'sub'), 'v2');
    const copy = { dir, root, files: {}, missing: [], linked: [], git: null };
    const res = await swarmcopy.listChanges(copy);
    const venv = res.skipped.filter((x) => x.reason === 'venv').map((x) => x.path);
    assert.deepEqual(venv, ['env-copy/', 'sub/v2/']);
    assert.equal(res.skipped.some((x) => x.path.startsWith('env-copy/') && x.path !== 'env-copy/'), false, 'nothing under the venv is listed');
    assert.deepEqual(res.added, [], 'the venv files are not changes');
  } finally {
    cleanup(dir, root);
  }
});

// ---- 6. quotes and backslashes: a path with spaces is one word ----
test('6) a quoted path with spaces into a linked folder is refused: both quotes, backslashes, shells, wrappers', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm pkg space-')));
  const dir = path.join(base, 'the copy');
  const root = path.join(base, 'My Project');
  fs.mkdirSync(dir);
  fs.mkdirSync(root);
  const copy = { dir, root, linked: ['node_modules'], depsStamp: {} };
  const real = path.join(root, 'node_modules');
  const win = `${root}\\node_modules`;
  try {
    for (const cmd of [
      `python -m venv "${real}"`,
      `python -m venv '${real}'`,
      `python -m venv "${win}"`,
      `python -mvenv "${real}"`,
      `virtualenv "${win}"`,
      `uv venv "${real}"`,
      `uv.exe venv "${win}"`,
      `"C:\\Program Files\\Python312\\python.exe" -m venv node_modules`,
      `cmd /c python -m venv "${real}"`,
      `cmd /c "python -m venv "${real}""`,
      `bash -c "python -m venv '${real}'"`,
      `powershell -Command "python -m venv '${win}'"`,
      `env A=1 python -m venv "${real}"`,
    ]) {
      const r = sw.depsRule(copy, cmd, { cwd: dir });
      assert.ok(r && r.noAsk === true, `${cmd}: refused`);
      assert.match(r.why, WHY_LINKED, cmd);
    }
    assert.equal(sw.depsRule(copy, `python -m venv "${path.join(dir, 'new venv')}"`, { cwd: dir }), null);
    assert.equal(sw.depsRule(copy, 'cmd /c "python -m venv .venv-copy"', { cwd: dir }), null);
  } finally {
    cleanup(base);
  }
});

test('6) a venv command that cannot be read for sure is refused', () => {
  const { copy, dir, root } = mkCopy({ linked: ['node_modules'] });
  try {
    for (const cmd of [
      'python -m venv "newenv',
      'python -m venv %CD%\\x',
      'python -m venv $HOME/x',
      'python -m venv `pwd`/x',
      'python -m venv My\\ Dir',
      'bash -c "python -m venv \\"my env\\""',
    ]) {
      const r = sw.depsRule(copy, cmd, { cwd: dir });
      assert.ok(r && r.noAsk === true, `${cmd}: refused`);
      assert.match(r.why, /cannot tell for sure/, cmd);
    }
    assert.equal(sw.depsRule(copy, 'grep "venv', { cwd: dir }), null, 'no venv is created here');
  } finally {
    cleanup(dir, root);
  }
});

test('6) Windows paths are read as one word, the backslashes stay', () => {
  assert.deepEqual(sw.venvTargetsOf('python -m venv "C:\\My Project\\node_modules"'), { targets: ['C:\\My Project\\node_modules'], unclear: false });
  assert.deepEqual(sw.venvTargetsOf("py -3.12 -m venv 'D:\\a b\\.venv' && dir").targets, ['D:\\a b\\.venv']);
});

test('6) pip from a venv of the copy whose path has spaces is allowed', () => {
  const { copy, dir, root } = mkCopy({ linked: [] });
  try {
    const v = realVenv(dir, 'my venv');
    assert.equal(sw.depsRule(copy, `"${v}/bin/pip" install x`, { cwd: dir }), null);
  } finally {
    cleanup(dir, root);
  }
});
