'use strict';
// The guard of a swarm card: no overwrite, delete or move of a project file without a saved copy, and no more
// than 10 deleted files per card, unless the owner says yes. Unit tests use the real snapshot in temp folders; the end-to-end
// tests use the real engine with a fake model (as in swarm-engine.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSnapshot } = require('../src/main/swarmdeps');
const { createGuard } = require('../src/main/swarmguard');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { BRIEF_SYSTEM } = require('../src/main/brief');
const { CHECKER_SYSTEM } = require('../src/main/checker');
const { defaults } = require('../src/main/settings');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text, 'utf8');
};
const BIG = 'a'.repeat(1024).concat('\n').repeat(450); // about 450 KB: above the 400 KB copy limit
const run = (command, cwd) => (cwd === undefined ? { command } : { command, cwd });

// A project folder with a few files; the snapshot is taken before any call, as at the start of a card.
function project() {
  const root = tmp('guard-proj-');
  put(root, 'src/small.js', 'const a = 1;\n');
  put(root, 'src/big.js', BIG);
  put(root, 'docs/a.md', 'a\n');
  put(root, 'docs/b.md', 'b\n');
  put(root, 'docs/c.md', 'c\n');
  put(root, 'docs/d.md', 'd\n');
  put(root, 'docs/e.md', 'e\n');
  put(root, 'docs/f.md', 'f\n');
  put(root, 'docs/g.md', 'g\n');
  put(root, 'docs/h.md', 'h\n');
  put(root, 'docs/i.md', 'i\n');
  put(root, 'docs/j.md', 'j\n');
  put(root, 'docs/k.md', 'k\n');
  put(root, 'docs/sub/x.md', 'x\n');
  put(root, 'docs/sub/big2.md', BIG);
  put(root, 'node_modules/lib/index.js', 'module.exports = 1;\n');
  put(root, '.localhub/rules.md', '# Project rules\n');
  return root;
}

test('snapshot copies plain sources by content, not by extension (.py .rs .java .kt .go)', () => {
  const root = tmp('guard-src-');
  try {
    const files = { 'a.py': 'print(1)\n', 'b.rs': 'fn main() {}\n', 'c.java': 'class C {}\n', 'd.kt': 'fun f() = 1\n', 'e.go': 'package main\n' };
    for (const [rel, text] of Object.entries(files)) put(root, rel, text);
    const snap = createSnapshot(root);
    try {
      for (const [rel, text] of Object.entries(files)) assert.equal(snap.read(rel), text, rel);
    } finally {
      snap.release();
    }
  } finally {
    cleanup(root);
  }
});

test('rule 1: ws_write and ws_edit on an existing file with no saved copy are refused; a new file and a copied file are not', () => {
  const root = project();
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    assert.deepEqual(g.check('ws_write', { path: 'src/big.js', content: 'x', overwrite: true }), { path: 'src/big.js', why: 'has no saved copy' });
    assert.deepEqual(g.check('ws_edit', { path: 'src/big.js', old_text: 'a', new_text: 'b' }), { path: 'src/big.js', why: 'has no saved copy' });
    assert.deepEqual(g.refused(), ['src/big.js']);
    assert.equal(g.check('ws_write', { path: 'src/new.js', content: 'x' }), null, 'a new file is not refused');
    assert.equal(g.check('ws_edit', { path: 'src/small.js', old_text: 'a', new_text: 'b' }), null, 'a file with a copy is not refused');
    assert.equal(g.check('ws_write', { path: 'node_modules/lib/index.js', content: 'x', overwrite: true }).path, 'node_modules/lib/index.js', 'a skipped folder has no copy');
    assert.equal(g.check('ws_write', { path: 'src/big.js', content: 'x' }) !== null, true);
    const allowed = createGuard({ root, snap, allow: ['src/big.js'] });
    assert.equal(allowed.check('ws_write', { path: 'src/big.js', content: 'x', overwrite: true }), null, 'an allowed path runs');
    assert.deepEqual(allowed.refused(), []);
  } finally {
    snap.release();
    cleanup(root);
  }
});

test('rule 2: rm of a folder, of a pattern, and of a file with no copy is refused; rm of a small file is not', () => {
  const root = project();
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    assert.deepEqual(g.check('ws_run', run('rm -r docs/sub')), { path: 'docs/sub', why: 'is a folder' });
    assert.deepEqual(g.check('ws_run', run('rmdir docs/sub')), { path: 'docs/sub', why: 'is a folder' });
    assert.deepEqual(g.check('ws_run', run('del docs/*.md')), { path: 'docs/*.md', why: 'is a pattern (* or ?), its files are not known' });
    assert.deepEqual(g.check('ws_run', run('rm src/big.js')), { path: 'src/big.js', why: 'has no saved copy' });
    assert.equal(g.check('ws_run', run('rm src/small.js')), null, 'a file with a copy may be removed');
    assert.equal(g.check('ws_run', run('ls docs')), null, 'a command that is not a delete is not this rule');
    assert.deepEqual(g.refused(), ['docs/sub', 'docs/*.md', 'src/big.js']);
  } finally {
    snap.release();
    cleanup(root);
  }
});

test('rule 2: the cwd of the command is taken into account; a path outside the project is not decided here', () => {
  const root = project();
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    assert.deepEqual(g.check('ws_run', run('rm big2.md', 'docs/sub')), { path: 'docs/sub/big2.md', why: 'has no saved copy' });
    assert.equal(g.check('ws_run', run('rm x.md', 'docs/sub')), null);
    assert.equal(g.check('ws_run', run('rm ' + path.join(os.tmpdir(), 'outside-guard-test.txt'))), null, 'outside the project: not decided by the guard');
  } finally {
    snap.release();
    cleanup(root);
  }
});

test('rule 2: more than 10 deleted or moved files in one card are refused as a whole; allowed ones are not counted', () => {
  const root = project();
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    const eleven = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].map((x) => `docs/${x}.md`);
    const r = g.check('ws_run', run(`rm ${eleven.join(' ')}`));
    assert.equal(r.why, 'would take the card past 10 deleted or moved files');
    assert.deepEqual(g.refused(), eleven, 'all eleven are named for the question');

    const c2 = createGuard({ root, snap });
    assert.equal(c2.check('ws_run', run(`rm ${eleven.slice(0, 6).join(' ')}`)), null, 'six files');
    assert.equal(c2.check('ws_run', run(`mv ${eleven.slice(6, 10).join(' ')} docs/sub`)), null, 'four more: ten in all');
    assert.equal(c2.check('ws_run', run('rm docs/k.md')).why, 'would take the card past 10 deleted or moved files', 'the eleventh is refused');

    const c3 = createGuard({ root, snap, allow: eleven });
    assert.equal(c3.check('ws_run', run(`rm ${eleven.join(' ')}`)), null, 'allowed files do not count');
  } finally {
    snap.release();
    cleanup(root);
  }
});

test('rule 2: git clean, reset --hard, restore and checkout -- are always refused until allowed; git rm of a small file is not', () => {
  const root = project();
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    for (const c of ['git clean -fd', 'git reset --hard', 'git restore .', 'git checkout -- docs/a.md']) {
      assert.equal(g.check('ws_run', run(c)).path, c, c);
    }
    assert.equal(createGuard({ root, snap, allow: ['git clean -fd'] }).check('ws_run', run('git clean -fd')), null);
    assert.equal(g.check('ws_run', run('git reset --soft HEAD~1')), null, 'a soft reset is not this rule');
    assert.equal(g.check('ws_run', run('git rm docs/a.md')), null);
    assert.equal(g.check('ws_run', run('git rm src/big.js')).path, 'src/big.js');
  } finally {
    snap.release();
    cleanup(root);
  }
});

test('rule 3: ws_remember on an existing rules file is refused; read tools and ws_task are not', () => {
  const root = project();
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    assert.equal(g.check('ws_remember', { text: 'fact' }).path, '.localhub/rules.md');
    for (const name of ['ws_read', 'ws_search', 'ws_find', 'ws_tree', 'ws_task', 'ws_test', 'ws_metrics']) {
      assert.equal(g.check(name, { path: 'src/big.js' }), null, name);
    }
    assert.equal(g.frozen('src/big.js'), true);
    assert.equal(g.frozen('src/small.js'), false);
  } finally {
    snap.release();
    cleanup(root);
  }
});

// ---- end-to-end through the engine -------------------------------------------------------------------------

const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');
const briefOne = () => JSON.stringify({
  kind: 'fix', goal: 'Заметки', size: 'normal',
  items: [{ n: 1, text: 'заметка 1: docs/item-1.md', quote: 'Сделай заметку 1 в docs/item-1.md', check: { type: 'judge', value: 'docs/item-1.md' }, after: 0 }],
  do_not_touch: [], notes: [], assumptions: [], unclear: [],
});

// The fake model: the brief gives one item, the checker passes docs/item-1.md, the project agent makes the calls of
// agentCalls() (one list per run; a run starts with no tool results), the manager and the scout answer nothing useful.
function fakeModel(agentCalls) {
  const log = { agent: 0 };
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) return { content: briefOne() };
    if (sys === CHECKER_SYSTEM) {
      return { content: JSON.stringify({ items: [{ n: 1, status: 'pass', file: 'docs/item-1.md', line: 0, quote: 'note for docs/item-1.md', output: '', missing: false, note: '' }], broken: [] }) };
    }
    if (sys.startsWith(AGENT_SYSTEM)) {
      log.agent += 1;
      const done = req.messages.filter((m) => m.role === 'tool').length;
      const calls = agentCalls();
      if (done < calls.length) return { content: '', toolCalls: [{ function: calls[done] }] };
      return { content: 'report: done' };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  return { chat, log };
}

function makeEngine({ chat, settings = {}, root }) {
  const dataDir = tmp('guard-data-');
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, allowShell: true, swarmEnabled: true, ...settings,
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  const eng = createEngine({ workspace, getSettings: () => S, dataDir, chat, swarmInPlace: true });
  return { eng, dataDir, S };
}

const TEXT = msgOf(['Сделай заметку 1 в docs/item-1.md']);
const noteCall = { name: 'ws_write', arguments: { path: 'docs/item-1.md', content: 'note for docs/item-1.md\n' } };

test('e2e: ws_write over a big file is not run; the reply names the file and asks for a yes; after "да" it runs', async () => {
  const root = project();
  const big = path.join(root, 'src/big.js');
  const bigBefore = fs.readFileSync(big, 'utf8');
  const bigCall = { name: 'ws_write', arguments: { path: 'src/big.js', content: 'NEW\n', overwrite: true } };
  const { chat } = fakeModel(() => [noteCall, bigCall]);
  const { eng, dataDir } = makeEngine({ chat, root });
  try {
    const r1 = await eng.send(TEXT);
    assert.equal(r1.swarm.status, 'waiting', r1.reply);
    assert.equal(fs.readFileSync(big, 'utf8'), bigBefore, 'the big file is not changed');
    assert.ok(r1.reply.includes('src/big.js'), r1.reply);
    assert.ok(r1.reply.includes('нужно ваше да'), r1.reply);
    await eng.send('да');
    assert.equal(fs.readFileSync(big, 'utf8'), 'NEW\n', 'after the yes the file is written');
  } finally {
    cleanup(root, dataDir);
  }
});

test('e2e: rm of a folder and rm of 11 files are not run; each card asks for a yes', async () => {
  const root = project();
  const rmFolder = { name: 'ws_run', arguments: { command: 'rm -r docs/sub' } };
  const eleven = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].map((x) => `docs/${x}.md`);
  const rmMany = { name: 'ws_run', arguments: { command: `rm ${eleven.join(' ')}` } };
  for (const [call, check] of [[rmFolder, () => fs.existsSync(path.join(root, 'docs/sub/x.md'))], [rmMany, () => eleven.every((p) => fs.existsSync(path.join(root, p)))]]) {
    const { chat } = fakeModel(() => [noteCall, call]);
    const { eng, dataDir } = makeEngine({ chat, root });
    try {
      const r = await eng.send(TEXT);
      assert.equal(r.swarm.status, 'waiting', r.reply);
      assert.equal(check(), true, 'nothing was deleted');
    } finally {
      cleanup(dataDir);
    }
  }
  cleanup(root);
});

test('e2e: with the swarm off, an ordinary task overwrites a big file as before', async () => {
  const root = project();
  const big = path.join(root, 'src/big.js');
  const call = { name: 'ws_write', arguments: { path: 'src/big.js', content: 'NEW\n', overwrite: true } };
  const { chat } = fakeModel(() => [call]);
  const { eng, dataDir } = makeEngine({ chat, root, settings: { swarmEnabled: false } });
  try {
    const task = { title: 'Overwrite', role: 'agent', goal: 'Replace the file.', inputs: ['none'], constraints: ['none'], acceptance: ['file replaced'], output_format: 'text', language: 'none' };
    await eng.run(task, () => {});
    assert.equal(fs.readFileSync(big, 'utf8'), 'NEW\n');
  } finally {
    cleanup(root, dataDir);
  }
});

// ---- copy mode (guard of a project copy) ----

// A copy folder (the project() layout) and a separate owner folder that stands for the real project.
// allow may be a function of the owner folder (the owner folder is made here).
function copyGuard({ allow = [], linked = ['node_modules'], deps = null } = {}) {
  const copyRoot = project();
  const owner = tmp('guard-owner-');
  const snap = createSnapshot(copyRoot);
  const copy = { realRoot: owner, linked, deps: deps || (() => null) };
  const g = createGuard({ root: copyRoot, snap, allow: typeof allow === 'function' ? allow(owner) : allow, copy });
  return { g, copyRoot, owner, done: () => { snap.release(); cleanup(copyRoot, owner); } };
}

test('copy mode: no "has no saved copy" refusal anywhere; frozen is false; a copy file with no saved copy may be removed', () => {
  const { g, done } = copyGuard();
  try {
    assert.equal(g.check('ws_write', { path: 'src/big.js' }), null);
    assert.equal(g.check('ws_edit', { path: 'src/big.js' }), null);
    assert.equal(g.check('ws_run', run('rm src/big.js')), null);
    assert.equal(g.frozen('src/big.js'), false);
    assert.equal(g.refused().length, 0);
  } finally {
    done();
  }
});

test('copy mode: a command that names the real project folder is refused, allow does not lift it', () => {
  const { g, owner, done } = copyGuard({ allow: (o) => [`cat ${o}/a.txt`] });
  try {
    const r = g.check('ws_run', run(`cat ${owner}/a.txt`));
    assert.deepEqual(r, { path: `cat ${owner}/a.txt`, why: 'points at the real project folder, work only inside the copy' });
    const r2 = g.check('ws_run', { command: 'ls', cwd: owner });
    assert.equal(r2.why, 'points at the real project folder, work only inside the copy');
  } finally {
    done();
  }
});

test('copy mode: the real folder is matched with both slash styles and without case', () => {
  const { g, owner, done } = copyGuard();
  try {
    const mixed = owner.replace(/\//g, '\\').toUpperCase();
    assert.equal(g.check('ws_run', run(`type ${mixed}\\x.txt`)).why, 'points at the real project folder, work only inside the copy');
    assert.equal(g.check('ws_run', run(`type ${owner.toUpperCase()}/x.txt`)).why, 'points at the real project folder, work only inside the copy');
  } finally {
    done();
  }
});

test('copy mode: a delete, move, copy destination or tee target outside the copy is refused; allow does not lift it', () => {
  const outside = path.join(os.tmpdir(), 'guard-elsewhere', 'x.txt');
  const { g, done } = copyGuard({ allow: [`rm ${outside}`] });
  try {
    assert.equal(g.check('ws_run', run(`rm ${outside}`)).why, 'is outside the project copy');
    assert.equal(g.check('ws_run', run(`mv src/small.js ${outside}`)).why, 'is outside the project copy');
    assert.equal(g.check('ws_run', run(`cp src/small.js ${outside}`)).why, 'is outside the project copy');
    assert.equal(g.check('ws_run', run(`tee ${outside}`)).why, 'is outside the project copy');
    assert.equal(g.check('ws_run', run(`sed -i s/a/b/ ${outside}`)).why, 'is outside the project copy');
    assert.equal(g.check('ws_run', { command: 'ls', cwd: '../..' }).why, 'is outside the project copy');
    assert.equal(g.check('ws_run', run('rm docs/a.md')), null, 'a copy file is fine');
  } finally {
    done();
  }
});

test('copy mode: a target in, above or equal to a linked dependency folder is refused; allow does not lift it', () => {
  const { g, done } = copyGuard({ allow: ['rm node_modules/lib/index.js'], linked: ['node_modules/lib'] });
  try {
    const why = "is the owner's real dependency folder";
    assert.equal(g.check('ws_run', run('rm node_modules/lib/index.js')).why, why, 'inside');
    assert.equal(g.check('ws_run', run('rm node_modules/lib')).why, why, 'the folder itself');
    assert.equal(g.check('ws_run', run('rm node_modules')).why, why, 'an ancestor');
    assert.equal(g.check('ws_run', run('cp docs/a.md node_modules/lib/a.md')).why, why, 'copy destination');
    assert.equal(g.check('ws_run', run('rm docs/a.md')), null, 'an unlinked folder is fine');
  } finally {
    done();
  }
});

test('copy mode: a deps refusal is {why, noAsk} with the command as path and is not kept in refused(); deps gets the cwd', () => {
  const seen = [];
  const deps = (cmd, o) => {
    seen.push([cmd, o.cwd]);
    return cmd.includes('npm') ? { why: 'needs the owner dependencies', noAsk: true } : null;
  };
  const { g, done } = copyGuard({ allow: ['npm install'], deps });
  try {
    assert.deepEqual(g.check('ws_run', run('  npm install  ')), { path: 'npm install', why: 'needs the owner dependencies', noAsk: true });
    assert.deepEqual(g.refused(), [], 'a rule refusal is not a question for the owner');
    assert.equal(seen[0][0], 'npm install');
    assert.equal(g.check('ws_run', run('node -e 1')), null);
    assert.equal(seen[1][0], 'node -e 1');
  } finally {
    done();
  }
});

test('copy mode: git clean is refused while linked folders exist; restore, reset --hard and checkout -- are allowed', () => {
  const withLinks = copyGuard({ linked: ['node_modules'] });
  try {
    assert.equal(withLinks.g.check('ws_run', run('git clean -fd')).why, 'is a git clean while the copy has linked dependency folders');
    assert.equal(withLinks.g.check('ws_run', run('git restore docs/a.md')), null);
    assert.equal(withLinks.g.check('ws_run', run('git reset --hard')), null);
    assert.equal(withLinks.g.check('ws_run', run('git checkout -- docs/a.md')), null);
  } finally {
    withLinks.done();
  }
  const noLinks = copyGuard({ linked: [] });
  try {
    assert.equal(noLinks.g.check('ws_run', run('git clean -fd')), null);
  } finally {
    noLinks.done();
  }
});

test('copy mode: the folder and pattern refusals stay', () => {
  const { g, done } = copyGuard();
  try {
    assert.equal(g.check('ws_run', run('rm docs')).why, 'is a folder');
    assert.equal(g.check('ws_run', run('rm docs/*.md')).why, 'is a pattern (* or ?), its files are not known');
  } finally {
    done();
  }
});

test('copy mode: more than maxDeletes files in one card are still refused', () => {
  const copyRoot = project();
  const owner = tmp('guard-owner-');
  const snap = createSnapshot(copyRoot);
  try {
    const g = createGuard({ root: copyRoot, snap, maxDeletes: 2, copy: { realRoot: owner, linked: [], deps: () => null } });
    assert.equal(g.check('ws_run', run('rm docs/a.md docs/b.md')), null);
    assert.equal(g.check('ws_run', run('rm docs/c.md')).why, 'would take the card past 2 deleted or moved files');
  } finally {
    snap.release();
    cleanup(copyRoot, owner);
  }
});

test('touched: the sources and destinations of allowed commands; a refused command adds nothing', () => {
  const { g, done } = copyGuard();
  try {
    g.check('ws_run', run('rm docs/a.md'));
    g.check('ws_run', run('mv src/big.js moved.js'));
    g.check('ws_run', run('cp src/small.js docs'));
    g.check('ws_run', run('tee notes.txt'));
    g.check('ws_run', run('sed -i s/a/b/ docs/b.md'));
    g.check('ws_run', run('rm docs'));
    assert.deepEqual(g.touched(), [
      'docs/a.md', 'docs/b.md', 'docs/small.js', 'moved.js', 'notes.txt', 'src/big.js', 'src/small.js',
    ].sort());
  } finally {
    done();
  }
});

test('touched: works in plain mode too and does not change the decisions', () => {
  const root = project();
  const snap = createSnapshot(root);
  try {
    const g = createGuard({ root, snap });
    assert.equal(g.check('ws_run', run('rm docs/a.md')), null);
    assert.equal(g.check('ws_run', run('rm src/big.js')).why, 'has no saved copy');
    assert.deepEqual(g.touched(), ['docs/a.md']);
    assert.equal(g.frozen('src/big.js'), true, 'plain mode keeps frozen');
  } finally {
    snap.release();
    cleanup(root);
  }
});

test('copy mode: a copy into the copy folder itself (cp x ., mv x ./) is inside the copy, not outside it', () => {
  const { g, done } = copyGuard();
  try {
    assert.equal(g.check('ws_run', run('cp src/small.js .')), null);
    assert.equal(g.check('ws_run', run('mv src/small.js ./')), null);
    assert.equal(g.refused().length, 0);
  } finally {
    done();
  }
});
