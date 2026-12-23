'use strict';
// The filter for the commands the swarm checks run with nobody asked (checkAllowed), and its use by runUnasked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const runcmd = require('../src/main/runcmd');
const { createWorkspace } = require('../src/main/workspace');

const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `swarm-checks-${label}-`));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const argvOf = (line) => runcmd.parseCommand(line).argv;

test('checkAllowed: read-only git subcommands pass; others and flags before the subcommand do not', () => {
  for (const l of ['git status', 'git diff', 'git log --oneline -5', 'git show HEAD', 'git diff --no-ext-diff', 'git log --name-only']) {
    assert.equal(runcmd.checkAllowed(argvOf(l)), true, l);
  }
  for (const l of ['git commit -m x', 'git add .', 'git checkout -b x', 'git branch', 'git stash list', 'git -C . status', 'git -c core.pager=x log', 'git', 'git fetch', 'git reset --hard']) {
    assert.equal(runcmd.checkAllowed(argvOf(l)), false, l);
  }
});

test('checkAllowed: git options that write or start programs are refused, also by their prefixes', () => {
  for (const l of [
    'git log --output=x.txt', 'git diff --output x', 'git show -o x', 'git diff --ext-diff', 'git diff --textconv', 'git log --exec=x',
    'git log --out=x', 'git log --out x', 'git diff --ext', 'git show --textc', 'git log --exec', 'git log --e',
  ]) {
    assert.equal(runcmd.checkAllowed(argvOf(l)), false, l);
  }
});

test('checkAllowed: npm test and npm run test|lint|typecheck|check with no arguments after them', () => {
  assert.equal(runcmd.checkAllowed(argvOf('npm test')), true);
  for (const l of ['npm run test', 'npm run lint', 'npm run typecheck', 'npm run check']) assert.equal(runcmd.checkAllowed(argvOf(l)), true, l);
  for (const l of ['npm test -- --fix', 'npm test --watch', 'npm run test --fix', 'npm run lint -- --write', 'npm run build', 'npm install', 'npm run', 'npm ci', 'npm run testing']) {
    assert.equal(runcmd.checkAllowed(argvOf(l)), false, l);
  }
});

test('checkAllowed: pytest, ls, dir and cargo check|test; cargo --fix and other cargo commands are refused', () => {
  for (const l of ['pytest', 'pytest -q tests', 'ls', 'ls -la src', 'dir', 'cargo check', 'cargo test parse_args']) assert.equal(runcmd.checkAllowed(argvOf(l)), true, l);
  for (const l of ['cargo check --fix', 'cargo test --fix', 'cargo fix', 'cargo build', 'cargo run', 'cargo install x']) assert.equal(runcmd.checkAllowed(argvOf(l)), false, l);
});

test('checkAllowed: pytest writes nothing: --basetemp, --junitxml, -p and other options are refused; paths and a.py::name pass', () => {
  for (const l of ['pytest -q -v -x tests', 'pytest tests/a.py::test_one', 'pytest -q tests/a.py']) assert.equal(runcmd.checkAllowed(argvOf(l)), true, l);
  for (const l of ['pytest --basetemp=src', 'pytest --basetemp src', 'pytest --junitxml=r.xml', 'pytest --junitxml r.xml', 'pytest -p x', 'pytest -qq', 'pytest --cache-clear', 'pytest a.py::t[x=1]', 'pytest k=v']) {
    assert.equal(runcmd.checkAllowed(argvOf(l)), false, l);
  }
});

test('checkAllowed: cargo check|test take no option after the subcommand; only a test name', () => {
  for (const l of ['cargo test parse_args', 'cargo check']) assert.equal(runcmd.checkAllowed(argvOf(l)), true, l);
  for (const l of ['cargo test --lib', 'cargo check --all-targets', 'cargo test -- --nocapture', 'cargo check --config x', 'cargo test --target-dir=x', 'cargo test --manifest-path x']) {
    assert.equal(runcmd.checkAllowed(argvOf(l)), false, l);
  }
});

test('checkAllowed: rg with --pre, --hostname-bin (or their =...) is refused; plain rg passes', () => {
  assert.equal(runcmd.checkAllowed(argvOf('rg foo src')), true);
  assert.equal(runcmd.checkAllowed(argvOf('rg --pre cat foo')), false);
  assert.equal(runcmd.checkAllowed(argvOf('rg --pre=cat foo')), false);
  assert.equal(runcmd.checkAllowed(argvOf('rg --hostname-bin x foo')), false);
  assert.equal(runcmd.checkAllowed(argvOf('rg --hostname-bin=x foo')), false);
});

test('checkAllowed: node and python run only a test file (by name); other files, flags and other programs are refused', () => {
  assert.equal(runcmd.checkAllowed(argvOf('node test/a.test.js')), true);
  assert.equal(runcmd.checkAllowed(argvOf('node src/calc.spec.js')), true);
  assert.equal(runcmd.checkAllowed(argvOf('python test_x.py')), true);
  assert.equal(runcmd.checkAllowed(argvOf('node src/app.js')), false);
  assert.equal(runcmd.checkAllowed(argvOf('node -e "1"')), false);
  assert.equal(runcmd.checkAllowed(argvOf('python -m pytest')), false);
  for (const l of ['node test/a.test.js extra.js', 'node test/a.test.js --flag', 'python test_x.py -q', 'python3 test_x.py x', 'py test_x.py x']) {
    assert.equal(runcmd.checkAllowed(argvOf(l)), false, l);
  }
  assert.equal(runcmd.checkAllowed(argvOf('curl http://x')), false);
  assert.equal(runcmd.checkAllowed(argvOf('rm -rf x')), false);
  assert.equal(runcmd.checkAllowed([]), false);
  assert.equal(runcmd.checkAllowed(null), false);
});

test('runUnasked without a folder: a denied command does not run and asks nobody; a test file and a read-only command run', async () => {
  const root = tmp('gate');
  try {
    fs.writeFileSync(path.join(root, 'ok.test.js'), "require('fs').writeFileSync('ran.txt', 'x');\n");
    fs.writeFileSync(path.join(root, 'app.js'), "require('fs').writeFileSync('app-ran.txt', 'x');\n");
    const confirms = { n: 0 };
    const S = { workspaceFolder: root, allowFileRead: true, allowShell: true, wsRunAllowlist: '', wsRunTimeoutSec: 60 };
    const ws = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => { confirms.n += 1; return true; } } });
    for (const l of ['git commit -m x', 'npm run build', 'node app.js', 'cargo check --fix', 'rg --pre cat x', 'node -e "1"']) {
      const r = await ws.runUnasked(l);
      assert.equal(r.ran, false, l);
      assert.equal(r.denied, true, l);
    }
    assert.equal(fs.existsSync(path.join(root, 'app-ran.txt')), false);
    assert.equal(confirms.n, 0);
    const t = await ws.runUnasked('node ok.test.js');
    assert.equal(t.ok, true, t.output);
    assert.equal(fs.existsSync(path.join(root, 'ran.txt')), true);
    const s = await ws.runUnasked('git status');
    assert.notEqual(s.ran, false, s.output);
    assert.equal(confirms.n, 0);
  } finally {
    cleanup(root);
  }
});
