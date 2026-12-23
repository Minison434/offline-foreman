'use strict';
// in the copy, git commands that go to a revision older than the snapshot of the request are refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openCopy, closeCopy } = require('../src/main/swarmcopy');
const { createGuard } = require('../src/main/swarmguard');
const swarmwork = require('../src/main/swarmwork');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

let root; let dataDir; let copy; let first; let second;

test.before(async () => {
  root = tmp('sh-root-');
  dataDir = tmp('sh-data-');
  git(root, 'init', '-q', '-b', 'main');
  put(root, 'f.txt', 'one\n');
  put(root, 'sub/g.txt', 'g\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'one');
  first = git(root, 'rev-parse', 'HEAD');
  git(root, 'tag', 'v1');
  put(root, 'f.txt', 'two\n');
  git(root, 'commit', '-qam', 'two');
  second = git(root, 'rev-parse', 'HEAD');
  put(root, 'f.txt', 'uncommitted\n');
  const r = await openCopy({ root, dataDir });
  assert.equal(r.ok, true, r.message);
  copy = r.copy;
});

test.after(() => {
  if (copy) closeCopy(copy);
  for (const d of [root, dataDir]) fs.rmSync(d, { recursive: true, force: true });
});

const rule = (cmd, cwd) => require('../src/main/swarmhistory').historyRule(copy, cmd, { cwd: cwd || copy.dir });

const refusedCmds = () => [
  'git reset --hard HEAD~1', 'git reset HEAD^', 'git reset --soft @~', 'git reset --mixed HEAD~1 -- f.txt', 'git reset "HEAD@{1}"',
  `git reset --hard ${second}`, `git reset --hard ${first.slice(0, 7)}`, 'git checkout HEAD~1 -- f.txt', 'git checkout HEAD~1 f.txt', 'git checkout v1',
  'git checkout -b new HEAD~1', 'git checkout --detach v1', 'git switch -d v1', 'git switch -c new HEAD^', 'git restore --source=HEAD~1 f.txt',
  'git restore --source HEAD~1 f.txt', 'git restore -s HEAD~1 f.txt', 'git restore -sv1 -- f.txt', 'git restore -WSsHEAD~1 f.txt', 'git revert HEAD', 'git revert --no-edit HEAD~1',
  `git revert ${first}`, 'git revert HEAD~2..HEAD', 'git checkout HEAD~1...HEAD', 'git reset :/two', 'git reset HEAD~1:sub -- f.txt',
  'git -C sub reset --hard HEAD~1', 'git -c core.pager=cat reset HEAD~1', 'git --no-pager checkout v1', 'git --git-dir .git --work-tree . reset HEAD~1',
  'git --git-dir=.git reset HEAD~1', 'git.exe reset HEAD~1', '/usr/bin/git reset HEAD~1', '"C:\\Program Files\\Git\\bin\\git.exe" reset HEAD~1',
  'git status && git reset --hard HEAD~1', 'git status; git checkout v1', 'git status || git reset HEAD^', 'echo x | git reset HEAD~1', 'git log\ngit reset HEAD~1',
  'git reset --hard "HEAD~1"', "bash -c 'git reset --hard HEAD~1'", 'cmd /c "git checkout v1"', 'cmd /c git reset HEAD~1', 'powershell -NoProfile -Command "git reset HEAD~1"',
];

const passCmds = () => [
  'git checkout -- f.txt', 'git reset --hard', 'git reset', 'git reset --hard HEAD', 'git reset -- f.txt', 'git restore f.txt', 'git restore --staged f.txt',
  'git restore --source=HEAD f.txt', 'git checkout -b new', 'git checkout -b v1', 'git switch -c new main', 'git checkout main', 'git checkout .',
  'git checkout -- v1', 'git restore v1', 'git show HEAD~1:f.txt', 'git diff HEAD~1', 'git log v1', 'git commit -m "git reset HEAD~1"', 'echo "git reset HEAD~1"',
  `git reset --hard ${copy.snapshot}`, 'git revert --abort', 'npm test',
  'git stash list', 'git stash show -p stash@{0}', 'git branch', 'git branch -a -v', 'git branch new', 'git branch new HEAD~1', 'git branch -d new', 'git branch --format=%(refname)', 'git branch -uorigin/fM', 'echo "git stash"',
];

test('revisions older than the snapshot are refused with an explanation', () => {
  for (const cmd of refusedCmds()) {
    const why = rule(cmd);
    assert.equal(typeof why, 'string', `refused: ${cmd}`);
    assert.match(why, /uncommitted/, cmd);
    assert.match(why, /git checkout -- /, cmd);
    assert.match(why, /git restore /, cmd);
  }
});

test('git stash, git rebase and a forced git branch are refused', () => {
  const cmds = [
    'git stash', 'git stash push', 'git stash -u', 'git stash pop', 'git stash apply', 'git stash drop', 'git stash clear', 'git stash save x',
    'git rebase', 'git rebase main', 'git rebase -i HEAD~1', 'git rebase --abort', 'git -C sub stash', 'git status && git stash', "bash -c 'git rebase v1'",
    'git branch -f main HEAD~1', 'git branch --force main v1', 'git branch --forc main v1', 'git branch -M other main', 'git branch -C other main', 'git branch -qf main v1',
  ];
  for (const cmd of cmds) {
    const why = rule(cmd);
    assert.equal(typeof why, 'string', `refused: ${cmd}`);
    assert.match(why, /uncommitted/, cmd);
    assert.match(why, /git checkout -- /, cmd);
  }
});

test('paths, the snapshot and read commands pass', () => {
  for (const cmd of passCmds()) assert.equal(rule(cmd), null, `passes: ${cmd}`);
});

test('a commit made in the copy is after the snapshot; "-" and @{-1} go by where they lead', () => {
  const dir = copy.dir;
  try {
    put(dir, 'h.txt', 'h\n');
    git(dir, 'add', 'h.txt');
    git(dir, 'commit', '-qm', 'card');
    assert.equal(rule('git reset HEAD~1'), null, 'HEAD~1 is the snapshot');
    assert.equal(rule('git revert HEAD'), null, 'the own commit can be reverted');
    assert.equal(rule(`git revert ${copy.snapshot}..HEAD`), null);
    assert.equal(typeof rule('git reset HEAD~2'), 'string');
    git(dir, 'checkout', '-q', 'v1');
    git(dir, 'checkout', '-q', 'main');
    assert.equal(typeof rule('git checkout -'), 'string');
    assert.equal(typeof rule('git switch -'), 'string');
    assert.equal(typeof rule('git checkout @{-1}'), 'string');
  } finally {
    git(dir, 'checkout', '-qf', 'main');
    git(dir, 'reset', '-q', '--hard', copy.snapshot);
  }
});

test('no snapshot (the project is not git): the rule is silent', () => {
  const { historyRule } = require('../src/main/swarmhistory');
  assert.equal(historyRule({ dir: copy.dir, snapshot: null }, 'git reset HEAD~1', { cwd: copy.dir }), null);
});

test('the guard of the copy refuses without a question, also with an allowed text', () => {
  const g = createGuard({ root: copy.dir, copy: { realRoot: copy.root, linked: [], dir: copy.dir, snapshot: copy.snapshot }, allow: ['git reset --hard HEAD~1'] });
  const r = g.check('ws_run', { command: 'git reset --hard HEAD~1' });
  assert.ok(r, 'refused');
  assert.equal(r.noAsk, true);
  assert.equal(r.path, 'git reset --hard HEAD~1');
  assert.match(r.why, /uncommitted/);
  assert.deepEqual(g.refused(), []);
  assert.equal(g.check('ws_run', { command: 'git checkout -- f.txt' }), null);
});

test('the work hands the copy folder and the snapshot to the guard', async () => {
  const realRoot = fs.realpathSync(root);
  const data = tmp('sh-data2-');
  try {
    const o = await swarmwork.openWork({ dataDir: data, realRoot });
    assert.equal(o.ok, true, o.message);
    assert.equal(o.work.guardCopy.dir, o.work.dir);
    assert.equal(o.work.guardCopy.snapshot, o.work.copy.snapshot);
    assert.ok(o.work.guardCopy.snapshot);
    closeCopy(o.work.copy);
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});
