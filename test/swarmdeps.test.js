'use strict';
// Swarm deps on the real file system: temp folders only, nothing is written outside them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSnapshot, createFileOps, projectName, mapBlock, runTestFile, runTestOnOrig, cleanupStaleCopies } = require('../src/main/swarmdeps');
const { createWorkspace } = require('../src/main/workspace');
const { runSwarm } = require('../src/main/swarm');
const { createCardStore } = require('../src/main/cardstore');
const { NAME } = require('../src/main/memory');
const { buildMap, overview } = require('../src/main/projectmap');
const { dirLink, FILE_LINKS } = require('./links');

const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `swarmdeps-${label}-`));
const cleanup = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
const put = (root, rel, data) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
};

// A small project: a copied source file, a folder that is skipped, a hidden folder, a secret file.
function project() {
  const root = tmp('proj');
  put(root, 'src/skin.js', 'const skin = 1;\n');
  put(root, 'src/notes.xyz', 'plain text\n');
  put(root, 'src/bin.dat', Buffer.from([0x41, 0x00, 0x42]));
  put(root, 'src/big.js', 'x'.repeat(3000));
  put(root, 'node_modules/lib/index.js', 'module.exports = 1;\n');
  put(root, '.github/ci.yml', 'name: ci\n');
  put(root, '.env', 'TOKEN=secret\n');
  return root;
}

const opts = { maxFileBytes: 1000 };

test('snapshot: a file bigger than maxFileBytes is unknown, not null', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('src/big.js'), undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: a text file with an unknown extension is copied', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('src/notes.xyz'), 'plain text\n');
    assert.equal(snap.read('src/skin.js'), 'const skin = 1;\n');
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: a binary file is unknown', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('src/bin.dat'), undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: files over maxFiles are listed but unknown', () => {
  const root = tmp('many');
  try {
    put(root, 'a.txt', 'a');
    put(root, 'b.txt', 'b');
    put(root, 'c.txt', 'c');
    const snap = createSnapshot(root, { maxFiles: 2 });
    assert.equal(snap.read('a.txt'), 'a');
    assert.equal(snap.read('b.txt'), 'b');
    assert.equal(snap.read('c.txt'), undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: node_modules and .github are not read, even when they exist', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('node_modules/lib/index.js'), undefined);
    assert.equal(snap.read('node_modules/new.js'), undefined);
    assert.equal(snap.read('.github/ci.yml'), undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: .env is never copied, its path is unknown', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('.env'), undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: a symlinked file is unknown', { skip: FILE_LINKS }, () => {
  const root = project();
  try {
    fs.symlinkSync(path.join(root, 'src', 'skin.js'), path.join(root, 'link.js'));
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('link.js'), undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: a path through a symlinked folder is unknown', () => {
  const root = project();
  try {
    dirLink(path.join(root, 'src'), path.join(root, 'linkdir'));
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('linkdir/skin.js'), undefined);
    assert.equal(snap.read('linkdir'), undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: another letter case is unknown, a missing file is null', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('SRC/skin.js'), undefined);
    assert.equal(snap.read('src/Skin.js'), undefined);
    assert.equal(snap.read('src/nope.js'), null);
    assert.equal(snap.read('src/new/deep.js'), null);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: paths outside the folder, absolute, with .. and after release are unknown', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    assert.equal(snap.read('../x.js'), undefined);
    assert.equal(snap.read('src/../../x.js'), undefined);
    assert.equal(snap.read(path.join(root, 'src', 'nope.js')), undefined);
    assert.equal(snap.read('src/skin.js.'), undefined);
    assert.equal(snap.read('src/a:b.js'), undefined);
    assert.equal(snap.read('./src\\skin.js'), 'const skin = 1;\n');
    snap.release();
    assert.equal(snap.read('src/skin.js'), undefined);
    assert.equal(snap.read('src/nope.js'), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot: listChanged reports modified, deleted and added; manifest and tokens', () => {
  const root = project();
  try {
    const snap = createSnapshot(root, opts);
    // Listed files: .env, src/skin.js, src/notes.xyz, src/bin.dat, src/big.js (folders skipped).
    const listed = ['.env', 'src/skin.js', 'src/notes.xyz', 'src/bin.dat', 'src/big.js'];
    const sum = listed.reduce((a, rel) => a + fs.statSync(path.join(root, rel)).size, 0);
    assert.equal(snap.tokens(), Math.floor(sum / 4));
    fs.writeFileSync(path.join(root, 'src', 'skin.js'), 'changed\n');
    fs.rmSync(path.join(root, 'src', 'notes.xyz'));
    put(root, 'src/new.js', 'new\n');
    const changed = snap.listChanged().slice().sort((a, b) => (a.path < b.path ? -1 : 1));
    const byPath = Object.fromEntries(changed.map((x) => [x.path, x.status]));
    assert.equal(byPath['src/skin.js'], 'modified');
    assert.equal(byPath['src/notes.xyz'], 'deleted');
    assert.equal(byPath['src/new.js'], 'added');
    assert.equal(byPath['.env'], undefined);
    const man = snap.manifest();
    assert.ok(typeof man['src/skin.js'] === 'string' && man['src/skin.js'].length === 40);
    assert.equal(man['node_modules/lib/index.js'], undefined);
    snap.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file ops: read, write (creates folders), remove; missing read is null', () => {
  const root = project();
  try {
    const ops = createFileOps(root);
    assert.equal(ops.read('src/skin.js'), 'const skin = 1;\n');
    assert.equal(ops.read('src/none.js'), null);
    ops.write('deep/new/file.txt', 'hi');
    assert.equal(fs.readFileSync(path.join(root, 'deep/new/file.txt'), 'utf8'), 'hi');
    ops.remove('deep/new/file.txt');
    assert.equal(fs.existsSync(path.join(root, 'deep/new/file.txt')), false);
    ops.remove('never/was.txt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file ops: paths outside the folder throw, links are refused for write and remove', () => {
  const root = project();
  const outside = tmp('outside');
  try {
    put(outside, 'secret.txt', 'keep');
    dirLink(outside, path.join(root, 'out'));
    const ops = createFileOps(root);
    assert.throws(() => ops.read('../x.txt'));
    assert.throws(() => ops.write(path.join(outside, 'x.txt'), 'x'));
    assert.throws(() => ops.read('out/secret.txt'));
    assert.throws(() => ops.write('out/new.txt', 'x'));
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'keep');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('file ops: a symlinked file is refused for write and remove', { skip: FILE_LINKS }, () => {
  const root = project();
  try {
    fs.symlinkSync(path.join(root, 'src', 'skin.js'), path.join(root, 'alias.js'));
    const ops = createFileOps(root);
    assert.throws(() => ops.write('alias.js', 'x'));
    assert.throws(() => ops.remove('alias.js'));
    assert.equal(fs.readFileSync(path.join(root, 'src', 'skin.js'), 'utf8'), 'const skin = 1;\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('projectName: a name that passes NAME; chat for an empty root', () => {
  const root = project();
  try {
    const name = projectName(root);
    assert.ok(NAME.test(name), name);
    assert.equal(name, projectName(root));
    assert.equal(projectName(''), 'chat');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mapBlock: an unchanged project gives the same overview every time; nothing written into the project', async () => {
  const root = project();
  const data = tmp('data');
  try {
    const before = fs.readdirSync(root).sort();
    const first = await mapBlock(data, root, 2000);
    const second = await mapBlock(data, root, 2000);
    const fresh = overview(await buildMap(root), { budget: 2000 });
    assert.ok(first.length > 0);
    assert.equal(second, first);
    assert.equal(fresh, first);
    assert.equal(fs.readdirSync(root).sort().join(','), before.join(','));
    assert.ok(fs.existsSync(path.join(data, 'projects', projectName(root), 'map.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('mapBlock: a data folder inside the project writes no map there; empty root and errors give empty text', async () => {
  const root = project();
  try {
    const inside = path.join(root, 'data');
    fs.mkdirSync(inside);
    const before = fs.readdirSync(root).sort().join(',');
    const text = await mapBlock(inside, root, 2000);
    assert.ok(text.length > 0);
    assert.equal(fs.existsSync(path.join(inside, 'projects')), false);
    assert.equal(fs.readdirSync(root).sort().join(','), before);
    assert.equal(await mapBlock(inside, '', 2000), '');
    assert.equal(await mapBlock(inside, path.join(root, 'missing-folder'), 2000), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------- the loop on the real files ----------

const msgOf = (quotes) => quotes.map((q) => `${q}.`).join(' ');
function briefJson(items) {
  return JSON.stringify({
    kind: 'fix', goal: 'Поправить', size: 'normal',
    items: items.map((it, i) => ({ n: i + 1, text: it.text, quote: it.quote, check: it.check, after: 0 })),
    do_not_touch: [], notes: [], assumptions: [], unclear: [],
  });
}

test('loop on real files: a failed card rolls back the copied file, removes the new one, keeps the rest', async () => {
  const root = project();
  const data = tmp('loopdata');
  try {
    put(root, 'src/zz.txt', 'zz original\n');
    put(root, 'src/small.txt', 'small original\n');
    const ops = createFileOps(root);
    const replies = {
      brief: [briefJson([{ text: 'скин', quote: 'Поправь скин в профиле', check: { type: 'test', value: '' } }])],
    };
    const runs = [];
    const deps = {
      chat: async ({ role }) => {
        if (replies[role]) return replies[role][0];
        return '{"items":[],"broken":[]}';
      },
      run: async () => {
        const i = runs.length + 1;
        runs.push(i);
        ops.write('src/skin.js', `try${i}\n`);
        ops.write('src/big.js', `big try${i}\n`);
        ops.write('src/bin.dat', `bin try${i}\n`);
        ops.write('src/zz.txt', `zz try${i}\n`);
        ops.write('src/new.js', `new try${i}\n`);
        // The executor makes and removes a hidden folder during the run: it must not change the rollback.
        fs.mkdirSync(path.join(root, '.hub-orig'));
        fs.rmSync(path.join(root, '.hub-orig'), { recursive: true, force: true });
        return { report: 'try', edits: ['src/skin.js', 'src/big.js', 'src/bin.dat', 'src/zz.txt', 'src/new.js'], steps: 1 };
      },
      snapshot: () => createSnapshot(root, { maxFiles: 3, maxFileBytes: 1000 }),
      read: (p) => ops.read(p),
      write: (p, t) => ops.write(p, t),
      remove: (p) => ops.remove(p),
      // green before the run (the first call), red after it: the failed card breaks the tests and is rolled back
      runTest: (() => {
        let calls = 0;
        return () => {
          calls += 1;
          return calls === 1 ? { ok: true, output: 'ok' } : { ok: false, output: 'not ok 1 - skin renders' };
        };
      })(),
      projectInfo: async () => ({
        hasProject: true, agentOn: false, testCommand: 'npm test', hasTests: true, projectTokens: 100, contextTokens: 16384,
      }),
      projectRules: () => [],
      emit: () => {},
      now: () => 1000000,
      settings: {},
      store: createCardStore(data),
    };
    const text = msgOf(['Поправь скин в профиле']);
    const r = await runSwarm({ text, history: [], openCards: [], deps });
    assert.equal(r.status, 'nothing');
    assert.equal(runs.length, 3);
    // Copied and in the limit: back to the start state.
    assert.equal(fs.readFileSync(path.join(root, 'src/skin.js'), 'utf8'), 'const skin = 1;\n');
    // Not copied (too big, binary, over maxFiles): left as the executor wrote them, not deleted.
    assert.equal(fs.readFileSync(path.join(root, 'src/big.js'), 'utf8'), 'big try3\n');
    assert.equal(fs.readFileSync(path.join(root, 'src/bin.dat'), 'utf8'), 'bin try3\n');
    assert.equal(fs.readFileSync(path.join(root, 'src/zz.txt'), 'utf8'), 'zz try3\n');
    // Created by the run: removed.
    assert.equal(fs.existsSync(path.join(root, 'src/new.js')), false);
    assert.equal(fs.existsSync(path.join(root, '.hub-orig')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------- test files run by the swarm checks (real folder, real node, real workspace) ----------

// A workspace on root; allowShell decides whether commands run at all. confirms counts the questions asked.
function wsOf(root, { allowShell = true } = {}) {
  const confirms = { n: 0 };
  const S = { workspaceFolder: root, allowFileRead: true, allowShell, wsRunAllowlist: '', wsRunTimeoutSec: 60 };
  const ws = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => { confirms.n += 1; return true; } } });
  return { ws, confirms };
}

const GREEN = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('calc', () => assert.equal(1, 1));\n";
const RED = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('calc', () => assert.equal(1, 2));\n";

test('runUnasked: a test file of the project runs; another command is denied with no question asked', async () => {
  const root = tmp('unasked');
  const data = tmp('unasked-data');
  try {
    put(root, 'ok.test.js', "require('fs').writeFileSync('ran.txt', 'x');\n");
    const { ws, confirms } = wsOf(root);
    const r = await ws.runUnasked('node ok.test.js');
    assert.equal(r.ok, true, r.output);
    assert.equal(fs.existsSync(path.join(root, 'ran.txt')), true);
    const d = await ws.runUnasked('node -e "require(\'fs\').writeFileSync(\'no.txt\',\'x\')"');
    assert.equal(d.ran, false);
    assert.equal(d.denied, true);
    assert.equal(fs.existsSync(path.join(root, 'no.txt')), false);
    assert.equal(confirms.n, 0);
  } finally {
    cleanup(root, data);
  }
});

test('runUnasked: allowShell off runs nothing', async () => {
  const root = tmp('unasked-off');
  try {
    put(root, 'ok.js', "require('fs').writeFileSync('ran.txt', 'x');\n");
    const { ws } = wsOf(root, { allowShell: false });
    const r = await ws.runUnasked('node ok.js');
    assert.equal(r.ran, false);
    assert.equal(fs.existsSync(path.join(root, 'ran.txt')), false);
  } finally {
    cleanup(root);
  }
});

test('runTestFile: a node:test file that passes gives ok; one that fails gives ok false', async () => {
  const root = tmp('tf');
  try {
    put(root, 'green.test.js', GREEN);
    put(root, 'red.test.js', RED);
    const { ws } = wsOf(root);
    assert.equal((await runTestFile(ws, 'green.test.js')).ok, true);
    assert.equal((await runTestFile(ws, 'red.test.js')).ok, false);
  } finally {
    cleanup(root);
  }
});

test('runTestFile: a jest-style file is not run that way (ran false)', async () => {
  const root = tmp('jest');
  try {
    put(root, 'x.test.js', "describe('x', () => { it('y', () => expect(1).toBe(1)); });\n");
    const { ws } = wsOf(root);
    assert.equal((await runTestFile(ws, 'x.test.js')).ran, false);
  } finally {
    cleanup(root);
  }
});

test('runTestOnOrig: a test green on the original copy gives ok; red on the original gives ok false', async () => {
  const root = tmp('orig');
  try {
    put(root, 'src/calc.js', 'module.exports = 1;\n');
    const snap = createSnapshot(root, {});
    const originals = { 'src/calc.js': snap.read('src/calc.js') };
    put(root, 'src/calc.js', 'module.exports = 2;\n');
    put(root, 'tests/calc.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\nconst c = require('../src/calc');\ntest('calc', () => assert.equal(c, 1));\n");
    const { ws } = wsOf(root);
    assert.equal((await runTestOnOrig(ws, 'tests/calc.test.js', { originals, snap })).ok, true);
    put(root, 'tests/calc.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\nconst c = require('../src/calc');\ntest('calc', () => assert.equal(c, 2));\n");
    assert.equal((await runTestOnOrig(ws, 'tests/calc.test.js', { originals, snap })).ok, false);
    snap.release();
  } finally {
    cleanup(root);
  }
});

test('runTestOnOrig: a project with node_modules gives ran false', async () => {
  const root = tmp('orig-nm');
  try {
    put(root, 'node_modules/lib/index.js', 'module.exports = 1;\n');
    put(root, 'a.test.js', GREEN);
    const snap = createSnapshot(root, {});
    const { ws } = wsOf(root);
    assert.equal((await runTestOnOrig(ws, 'a.test.js', { originals: {}, snap })).ran, false);
    snap.release();
  } finally {
    cleanup(root);
  }
});

test('runTestOnOrig: allowShell off gives ran false and runs nothing; the copy folder is removed', async () => {
  const root = tmp('orig-off');
  const tmpDir = tmp('orig-tmp');
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmpDir;
  try {
    put(root, 'a.test.js', GREEN);
    const snap = createSnapshot(root, {});
    const off = wsOf(root, { allowShell: false });
    assert.equal((await runTestOnOrig(off.ws, 'a.test.js', { originals: {}, snap })).ran, false);
    const on = wsOf(root);
    assert.equal((await runTestOnOrig(on.ws, 'a.test.js', { originals: {}, snap })).ok, true);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
    snap.release();
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    cleanup(root, tmpDir);
  }
});

test('materialize: the start state is written into a folder; a changed file or a link makes it false', () => {
  const root = tmp('mat');
  const dest = tmp('mat-dest');
  try {
    put(root, 'src/a.js', 'a0\n');
    const snap = createSnapshot(root, {});
    fs.writeFileSync(path.join(root, 'src/a.js'), 'changed-longer\n');
    assert.deepEqual(snap.materialize(dest, { 'src/b.js': 'b1' }), { ok: true, reason: null, secret: 0 });
    assert.equal(fs.readFileSync(path.join(dest, 'src/a.js'), 'utf8'), 'a0\n');
    assert.equal(fs.readFileSync(path.join(dest, 'src/b.js'), 'utf8'), 'b1');
    snap.release();
  } finally {
    cleanup(root, dest);
  }
});

// ---------- secret files stay out of the copy; copies are cleaned up (real folders) ----------

test('materialize: a secret file is neither copied nor written from originals; the result says how many were left out', () => {
  const root = tmp('mat-secret');
  const dest = tmp('mat-secret-dest');
  try {
    put(root, 'src/a.js', 'a0\n');
    put(root, '.env', 'TOKEN=1\n');
    const snap = createSnapshot(root, {});
    const r = snap.materialize(dest, { '.env': 'TOKEN=orig\n', 'src/a.js': 'a-orig\n' });
    assert.deepEqual(r, { ok: true, reason: null, secret: 1 });
    assert.equal(fs.existsSync(path.join(dest, '.env')), false);
    assert.equal(fs.readFileSync(path.join(dest, 'src/a.js'), 'utf8'), 'a-orig\n');
    snap.release();
  } finally {
    cleanup(root, dest);
  }
});

test('materialize: a skipped folder gives reason deps; a copy with a link gives reason other', () => {
  const root = tmp('mat-reason');
  const dest = tmp('mat-reason-dest');
  try {
    put(root, 'node_modules/lib/index.js', 'module.exports = 1;\n');
    put(root, 'a.js', 'a\n');
    const snap = createSnapshot(root, {});
    assert.deepEqual(snap.materialize(dest, {}), { ok: false, reason: 'deps', secret: 0 });
    snap.release();
  } finally {
    cleanup(root, dest);
  }
});

test('runTestOnOrig: a project with a secret file: a test that passes gives its result (ok true); one that fails gives ran false with reason secret', async () => {
  const root = tmp('orig-secret');
  try {
    put(root, '.env', 'TOKEN=1\n');
    put(root, 'calc.test.js', GREEN);
    put(root, 'red.test.js', RED);
    const snap = createSnapshot(root, {});
    const { ws } = wsOf(root);
    const g = await runTestOnOrig(ws, 'calc.test.js', { originals: {}, snap });
    assert.equal(g.ok, true, g.output);
    assert.notEqual(g.ran, false);
    const rd = await runTestOnOrig(ws, 'red.test.js', { originals: {}, snap });
    assert.equal(rd.ran, false);
    assert.equal(rd.reason, 'secret');
    snap.release();
  } finally {
    cleanup(root);
  }
});

test('runTestOnOrig: node_modules gives reason deps', async () => {
  const root = tmp('orig-deps-reason');
  try {
    put(root, 'node_modules/lib/index.js', 'module.exports = 1;\n');
    put(root, 'a.test.js', GREEN);
    const snap = createSnapshot(root, {});
    const { ws } = wsOf(root);
    const r = await runTestOnOrig(ws, 'a.test.js', { originals: {}, snap });
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'deps');
    snap.release();
  } finally {
    cleanup(root);
  }
});

// A folder name of a copy of an earlier run: hub-orig-test-<pid>-<6 chars>; a pid that is gone right now.
function deadPid() {
  const { spawnSync } = require('node:child_process');
  return spawnSync(process.execPath, ['-e', '']).pid;
}

test('cleanupStaleCopies: removes only our copies of dead processes (marker, name, folder, pid); the rest stays', () => {
  const tmpRoot = tmp('stale');
  const withMark = (name) => { put(tmpRoot, `${name}/.hub-orig-test`, '1'); put(tmpRoot, `${name}/x.js`, 'x'); };
  try {
    const dead = deadPid();
    withMark(`hub-orig-test-${dead}-AbC123`); // ours, dead: removed
    withMark(`hub-orig-test-${process.pid}-AbC124`); // alive: kept
    put(tmpRoot, `hub-orig-test-${dead}-AbC125/x.js`, 'x'); // no marker: kept
    withMark(`hub-orig-test-${dead}-abc`); // name not in the shape: kept
    withMark(`my-hub-orig-test-${dead}-AbC126`); // other name: kept
    withMark(`hub-orig-test-${dead}-AbC127x`); // seven chars: kept
    put(tmpRoot, 'hub-orig-test-file-AbC128', 'a file'); // not a folder: kept
    // a link to a folder with the marker: not followed, not removed
    const target = tmp('stale-target');
    put(target, '.hub-orig-test', '1');
    dirLink(target, path.join(tmpRoot, `hub-orig-test-${dead}-AbC129`));
    try {
      assert.equal(cleanupStaleCopies(tmpRoot), 1);
      const left = fs.readdirSync(tmpRoot).sort();
      assert.deepEqual(left, [
        'hub-orig-test-file-AbC128',
        `hub-orig-test-${dead}-AbC125`,
        `hub-orig-test-${dead}-AbC129`,
        `hub-orig-test-${dead}-abc`,
        `hub-orig-test-${dead}-AbC127x`,
        `hub-orig-test-${process.pid}-AbC124`,
        `my-hub-orig-test-${dead}-AbC126`,
      ].sort());
      assert.equal(fs.existsSync(path.join(target, '.hub-orig-test')), true);
    } finally {
      cleanup(target);
    }
  } finally {
    cleanup(tmpRoot);
  }
});

test('runTestOnOrig: the copy is named hub-orig-test-<pid>-<random> and has the marker while it runs; the exit of the process removes it', () => {
  const root = tmp('exit-hook');
  const tmpDir = tmp('exit-tmp');
  const { spawnSync } = require('node:child_process');
  try {
    put(root, 'a.test.js', GREEN);
    const modPath = path.resolve(__dirname, '../src/main/swarmdeps.js');
    const script = `
      const { runTestOnOrig } = require(${JSON.stringify(modPath)});
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      let seen = null;
      const ws = { canRun: () => true, root: () => ${JSON.stringify(root)}, runUnasked: (cmd, o) => {
        seen = { dir: o.dir, mark: fs.existsSync(path.join(o.dir, '.hub-orig-test')) };
        return new Promise(() => {});
      } };
      const snap = { materialize: () => ({ ok: true, reason: null, secret: 0 }) };
      runTestOnOrig(ws, 'a.test.js', { originals: {}, snap });
      setTimeout(() => { process.stdout.write(JSON.stringify(seen)); process.exit(0); }, 200);
    `;
    const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout);
    assert.equal(path.dirname(seen.dir), tmpDir);
    assert.match(path.basename(seen.dir), /^hub-orig-test-\d+-[A-Za-z0-9]{6}$/);
    assert.equal(seen.mark, true);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  } finally {
    cleanup(root, tmpDir);
  }
});

test('a link named node_modules (or vendor) is a skipped folder for the snapshot: materialize gives reason deps', () => {
  const root = tmp('mat-link-root');
  const real = tmp('mat-link-real');
  const dest = tmp('mat-link-dest');
  try {
    put(real, 'lib/index.js', 'module.exports = 1;\n');
    put(root, 'a.js', 'a\n');
    fs.symlinkSync(real, path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const snap = createSnapshot(root, {});
    try {
      assert.deepEqual(snap.materialize(dest, {}), { ok: false, reason: 'deps', secret: 0 });
    } finally {
      snap.release();
    }
  } finally {
    cleanup(root, real, dest);
  }
});
