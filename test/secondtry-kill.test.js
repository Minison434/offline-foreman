// the process of the second attempt is killed (SIGKILL) while it runs, while it chooses and at every point of
// the carry. After recoverApplies the project is wholly attempt 1 or wholly attempt 2, and a change of the owner stays.
// The child is this same file, started with SECOND_KILL.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { runWithSecondTry } = require('../src/main/secondtry');
const { recoverApplies } = require('../src/main/swarmcopy');
const swarmwork = require('../src/main/swarmwork');

const START = { 'a.txt': 'a0\n', 'b.txt': 'b0\n', 'old.txt': 'old0\n', 'own.txt': 'own0\n' };
// attempt 1 rewrites a.txt and makes one.txt; attempt 2 rewrites b.txt, drops old.txt and makes two/new.txt
const ONE = { 'a.txt': 'a1\n', 'b.txt': 'b0\n', 'old.txt': 'old0\n', 'own.txt': 'own0\n', 'one.txt': '1\n' };
const TWO = { 'a.txt': 'a0\n', 'b.txt': 'b2\n', 'own.txt': 'own0\n', 'two/new.txt': '2\n' };

async function child(point, top) {
  const dir = path.join(top, 'project');
  const settings = {
    ...defaults(), workspaceFolder: dir, allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false,
    agentDeleteTool: true, allowWorkspaceCommand: true, workspaceTestCommand: 'node --test',
  };
  const die = () => process.kill(process.pid, 'SIGKILL');
  let tests = 0;
  const ws = createWorkspace({
    getSettings: () => settings,
    // attempt 2 is green, so it wins
    deps: { confirmEdit: async () => true, runCommand: async (cmd, cwd) => { tests += 1; if (point === 'choose' && tests === 2) die(); return { ok: fs.existsSync(path.join(cwd, 'two')), output: '' }; } },
    checkpointDir: path.join(top, 'checkpoints'),
  });
  let n = 0;
  const runAttempt = async (att, emit) => {
    n += 1;
    Object.assign(att.out, { edits: [], actions: [], stop: n === 1 ? 'steps' : 'report' });
    const use = async (name, args) => {
      const r = await ws.execute(name, args);
      assert.strictEqual(r.ok, true, r.result);
      att.out.edits.push({ id: r.edit.id, path: r.edit.path });
    };
    if (n === 1) {
      await use('ws_write', { path: 'a.txt', content: 'a1\n', overwrite: true });
      await use('ws_write', { path: 'one.txt', content: '1\n' });
    } else {
      await use('ws_write', { path: 'b.txt', content: 'b2\n', overwrite: true });
      await use('ws_delete', { path: 'old.txt' });
      await use('ws_write', { path: 'two/new.txt', content: '2\n' });
      if (point === 'second') die();
    }
    emit({ type: 'done', content: 'r', edits: [] });
  };
  const [kind, at] = point.split(':');
  const onBeforeWrite = (rel, k) => {
    if (kind === 'write' && k === Number(at)) die();
    if (kind === 'last') {
      // after the last file: the next rename onto the journal is the one that says 'done'
      const rename = fs.renameSync;
      if (k === 0) fs.renameSync = (from, to) => { if (String(to).endsWith('journal.json')) die(); return rename(from, to); };
    }
  };
  const emit = (e) => { if (point === 'carried' && e.phase === 'chosen') die(); return e; };
  await runWithSecondTry({ runAttempt, workspace: ws, emit, dataDir: path.join(top, 'data'), onBeforeWrite });
}

function filesOf(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

/** Runs the child up to [point]; it must die there. */
function killedAt(point, useGit) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'second-kill-')));
  const dir = path.join(top, 'project');
  fs.mkdirSync(dir);
  for (const [rel, text] of Object.entries(START)) fs.writeFileSync(path.join(dir, rel), text);
  if (useGit) {
    for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'start']]) execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' });
  }
  const env = { ...process.env, SECOND_KILL: point, SECOND_TOP: top };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [__filename], { env, timeout: 90000, encoding: 'utf8' });
  // Windows has no signals: the killed process ends with a non-zero code
  if (process.platform === 'win32') assert.ok(r.signal === null && r.status !== 0, `${point}: ${r.status} ${r.stdout}${r.stderr}`);
  else assert.strictEqual(r.signal, 'SIGKILL', `${point}: ${r.status} ${r.stdout}${r.stderr}`);
  return { dir, data: path.join(top, 'data') };
}

if (process.env.SECOND_KILL) {
  child(process.env.SECOND_KILL, process.env.SECOND_TOP).catch((e) => { console.error(e); process.exit(1); });
} else {
  // 3 files are carried: b.txt, two/new.txt, old.txt (deletions last)
  const points = [['second', ONE], ['choose', ONE], ['write:0', ONE], ['write:1', ONE], ['write:2', ONE], ['last', ONE], ['carried', TWO]];
  for (const useGit of [false, true]) {
    for (const [point, whole] of points) {
      test(`${useGit ? 'git' : 'no git'}: killed at ${point}`, async () => {
        const { dir, data } = killedAt(point, useGit);
        await recoverApplies({ dataDir: data });
        assert.deepStrictEqual(filesOf(dir), whole);
      });
    }
  }

  test('killed in the carry, then the owner works: recovery leaves those files, the startup of the hub says it', async () => {
    const { dir, data } = killedAt('write:2', false);
    fs.writeFileSync(path.join(dir, 'b.txt'), 'OWNER\n'); // already carried
    fs.writeFileSync(path.join(dir, 'own.txt'), 'OWNER\n'); // not of the agent
    const lines = await swarmwork.startup(data);
    assert.deepStrictEqual(filesOf(dir), { ...ONE, 'b.txt': 'OWNER\n', 'own.txt': 'OWNER\n' });
    assert.strictEqual(lines.length, 1, lines.join('\n'));
    assert.ok(lines[0].includes(dir) && lines[0].includes('b.txt'), lines[0]);
    console.log(`startup says: ${lines[0]}`);
  });
}
