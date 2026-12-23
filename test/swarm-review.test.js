'use strict';
// depsChanged walks depsStamp, package-command bypasses, busy undo, delete words.
// Real folders under fs.mkdtempSync(os.tmpdir()); each test fails without its fix.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const sc = require('../src/main/swarmcopy');
const sw = require('../src/main/swarmwork');

const made = [];
function mk(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  made.push(d);
  return d;
}
after(() => {
  for (const d of made) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});
const write = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};

// ---- 1. depsChanged walks depsStamp, not copy.linked ----
test('1) depsChanged still sees a real folder after its link was dropped from linked', async () => {
  const root = mk('sr1-root');
  const data = mk('sr1-data');
  write(path.join(root, 'index.js'), 'i\n');
  write(path.join(root, 'node_modules/lib/a.js'), 'a\n');
  const r = await sc.openCopy({ root, dataDir: data });
  assert.equal(r.ok, true, r.message);
  const c = r.copy;
  assert.deepEqual(c.linked, ['node_modules']);
  assert.deepEqual(sc.depsChanged(c), []);
  // what swarmwork does on privatize/unlink: the entry leaves linked, the real folder stays
  c.linked.splice(c.linked.indexOf('node_modules'), 1);
  write(path.join(root, 'node_modules/lib/new.js'), 'n\n');
  assert.deepEqual(sc.depsChanged(c), ['node_modules']);
  assert.equal(sc.closeCopy(c).ok, true);
});

// ---- 2. package commands: the action word anywhere in the same command part ----
function refused(cmd, linked = ['node_modules']) {
  // a copy whose linked folders cannot be copied: depsRule returns a refusal line instead of null
  const copy = { linked: linked.slice(), depsStamp: {}, dir: path.join(os.tmpdir(), 'sr2-no-such-copy'), root: path.join(os.tmpdir(), 'sr2-no-such-root') };
  return sw.depsRule(copy, cmd, { cwd: copy.dir });
}

test('2a) JS install with flags or values before the action is refused', () => {
  const cmds = [
    'npm --prefix sub install',
    'npm -C sub ci',
    'npm --no-audit install x',
    'npm.cmd ci',
    'cmd /c npm  --silent i',
    'pnpm --filter a add x',
  ];
  for (const cmd of cmds) {
    const why = refused(cmd, ['node_modules']);
    assert.equal(why && why.noAsk, true, `must refuse: ${cmd}`);
  }
});

test('2a) cargo, composer, go, poetry, pipx and yarn global refusals are refusals without a question', () => {
  const copy = { linked: [], depsStamp: {}, dir: '/x', root: '/x' };
  for (const cmd of ['cargo +nightly install x', 'pipx run x', 'poetry --directory x add y', 'yarn global add x']) {
    const r = sw.depsRule(copy, cmd, { cwd: '/x' });
    assert.equal(r && r.noAsk, true, cmd);
    assert.match(r.why, /globally/, cmd);
  }
  assert.equal(refused('composer -d x install', ['vendor']).noAsk, true);
  assert.equal(refused('go -C x mod vendor', ['vendor']).noAsk, true);
  assert.equal(refused('poetry --directory x add y', ['node_modules']).noAsk, true);
});

test('2a) non-install commands stay allowed and keep their links', () => {
  const cmds = ['npm test', 'npm run build', 'yarn test', 'pip list', 'cargo build'];
  for (const cmd of cmds) {
    const copy = { linked: ['node_modules'], depsStamp: {}, dir: '/x', root: '/x' };
    assert.equal(sw.depsRule(copy, cmd, { cwd: '/x' }), null, cmd);
    assert.deepEqual(copy.linked, ['node_modules'], `links kept: ${cmd}`);
  }
});

test('2b) a nested linked folder (sub/node_modules, a/b/vendor) is recognised by its last segment', () => {
  assert.equal(refused('npm install x', ['sub/node_modules']).noAsk, true);
  assert.equal(refused('npm install x', ['sub/Node_Modules']).noAsk, true);
  assert.equal(refused('composer install', ['a/b/vendor']).noAsk, true);
  assert.equal(refused('cargo vendor', ['a/b/Vendor']).noAsk, true);
  // a folder with a different last segment is not touched
  const copy = { linked: ['sub/node_modules_x'], depsStamp: {}, dir: '/x', root: '/x' };
  assert.equal(sw.depsRule(copy, 'npm install x', { cwd: '/x' }), null);
  assert.deepEqual(copy.linked, ['sub/node_modules_x']);
});

// ---- 3. undo while the project is busy ----
test('3) undo with a live lock: busy line, last carry kept, clearLast not called', async () => {
  const realRoot = fs.realpathSync(mk('sr3-root'));
  const dataDir = mk('sr3-data');
  write(path.join(realRoot, 'a.txt'), 'a\n');
  sw.saveLast(dataDir, realRoot, ['apply-1']);
  assert.equal(sw.hasLast(dataDir, realRoot), true);
  // the lock as swarmcopy.acquireLock writes it: <dataDir>/backup/<sha1(realRoot)[0:16]>/lock, live pid
  const key = crypto.createHash('sha1').update(realRoot).digest('hex').slice(0, 16);
  write(path.join(dataDir, 'backup', key, 'lock'), JSON.stringify({ pid: process.pid, token: 'other' }));
  const lines = await sw.undoRequest({ dataDir, realRoot, lang: 'English', lockWaitMs: 0 });
  assert.deepEqual(lines, ['Undoing the carry of the swarm', 'the project is busy now, undo not done, try again']);
  assert.equal(sw.hasLast(dataDir, realRoot), true, 'last carry must stay');
  // the lock belongs to someone else: it is still there
  assert.equal(fs.existsSync(path.join(dataDir, 'backup', key, 'lock')), true);
});

test('3) busy line in ru and uk', async () => {
  const realRoot = fs.realpathSync(mk('sr3b-root'));
  const dataDir = mk('sr3b-data');
  sw.saveLast(dataDir, realRoot, ['apply-1']);
  const key = crypto.createHash('sha1').update(realRoot).digest('hex').slice(0, 16);
  write(path.join(dataDir, 'backup', key, 'lock'), JSON.stringify({ pid: process.pid, token: 'other' }));
  const ru = await sw.undoRequest({ dataDir, realRoot, lang: 'Russian', lockWaitMs: 0 });
  assert.deepEqual(ru, ['Откатываю перенос роя', 'проект сейчас занят, отмена не выполнена, повторите']);
  const uk = await sw.undoRequest({ dataDir, realRoot, lang: 'Ukrainian', lockWaitMs: 0 });
  assert.deepEqual(uk, ['Відкочую перенесення роя', 'проєкт зараз зайнятий, скасування не виконано, повторіть']);
  assert.equal(sw.hasLast(dataDir, realRoot), true);
});

// ---- 5. delete words ----
test('5) delete words match from the start of a word only', () => {
  assert.equal(sw.asksDelete('почини тестер'), false);
  assert.equal(sw.asksDelete('почини мастер и кластер'), false);
  assert.equal(sw.asksDelete('удали файл'), true);
  assert.equal(sw.asksDelete('переименуй файл'), true);
  assert.equal(sw.asksDelete('please move it'), true);
});

test('5) a negation before the delete word cancels it', () => {
  assert.equal(sw.asksDelete('не удаляй ничего, почини'), false);
  assert.equal(sw.asksDelete('не убирай это'), false);
  assert.equal(sw.asksDelete('не удалять'), false);
  assert.equal(sw.asksDelete("don't delete the file"), false);
  assert.equal(sw.asksDelete('do not remove x'), false);
});
