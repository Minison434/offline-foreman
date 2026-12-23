'use strict';
// The swarm copy links its dependency folders to the mirror in the hub data folder (src/main/swarmmirror.js), never to
// the owner's folders. Made-up projects, all under fs.mkdtempSync(os.tmpdir()).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sc = require('../src/main/swarmcopy');
const sm = require('../src/main/swarmmirror');
const swarmwork = require('../src/main/swarmwork');
const { createEngine } = require('../src/main/engine');
const { createWorkspace, AGENT_SYSTEM } = require('../src/main/workspace');
const { BRIEF_SYSTEM } = require('../src/main/brief');
const { CHECKER_SYSTEM } = require('../src/main/checker');
const { defaults } = require('../src/main/settings');

const made = [];
function mk(name = 'smw') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  made.push(d);
  return d;
}
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const put = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};
const read = (p) => fs.readFileSync(p, 'utf8');
const LINK = process.platform === 'win32' ? 'junction' : 'dir';

// names, kinds, bytes, link targets and mtimes; links are not followed
function snap(dir, prefix = '', out = []) {
  for (const n of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) out.push(`L ${prefix}${n} ${fs.readlinkSync(p)}`);
    else if (st.isDirectory()) {
      out.push(`D ${prefix}${n}`);
      snap(p, `${prefix}${n}/`, out);
    } else out.push(`F ${prefix}${n} ${st.mtimeMs} ${fs.readFileSync(p).toString('base64')}`);
  }
  return out;
}

function project() {
  const root = mk('proj');
  const data = mk('data');
  put(path.join(root, 'index.js'), 'i\n');
  put(path.join(root, 'node_modules/lib/index.js'), 'module.exports = 41;\n');
  put(path.join(root, 'node_modules/lib/other.js'), 'other\n');
  return { root, data };
}

const SCRIPT = `const fs = require('fs');
fs.writeFileSync('node_modules/lib/index.js', 'CHANGED');
fs.writeFileSync('node_modules/new.js', 'NEW');
fs.rmSync('node_modules/lib/other.js');
`;

const depsDir = (p) => path.join(p.data, 'deps');
const mirrorOf = (p, rel = 'node_modules') => path.join(sm.mirrorRoot(p.data, p.root), 't', rel);
const linkOf = (dir, rel = 'node_modules') => fs.readlinkSync(path.join(dir, rel));
const inside = (base, p) => !path.relative(base, p).startsWith('..') && !path.isAbsolute(path.relative(base, p));
const open = async (p, extra = {}) => {
  const r = await swarmwork.openWork({ dataDir: p.data, realRoot: p.root, ...extra });
  assert.equal(r.ok, true, r.message);
  return r.work;
};
const noSpace = { statfs: async () => ({ bavail: 0, bsize: 4096 }) };

test('a script writes and deletes through copy/node_modules: the real folder is byte for byte unchanged', async () => {
  const p = project();
  const before = snap(p.root);
  const work = await open(p);
  assert.equal(linkOf(work.dir), mirrorOf(p));
  assert.equal(fs.realpathSync(path.join(sm.mirrorRoot(p.data, p.root), 'cur')), fs.realpathSync(work.dir));
  const r = spawnSync(process.execPath, ['-e', SCRIPT], { cwd: work.dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(snap(p.root), before);
  // the next copy gets a repaired mirror
  const second = await open(p);
  assert.equal(read(path.join(second.dir, 'node_modules/lib/index.js')), 'module.exports = 41;\n');
  assert.equal(fs.existsSync(path.join(second.dir, 'node_modules/new.js')), false);
});

test('git project: the mirror link is excluded from the snapshot; mirror time is not in the copy limit', async () => {
  const p = project();
  put(path.join(p.root, '.gitignore'), '*.log\n');
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: p.root });
  git('init', '-q');
  git('add', 'index.js', '.gitignore');
  git('commit', '-qm', 'x');
  const slow = async () => {
    await new Promise((r) => setTimeout(r, 13000));
    return { bavail: 1e9, bsize: 4096 };
  };
  const r = await sc.openCopy({ root: p.root, dataDir: p.data, maxMs: 12000, mirror: { statfs: slow } });
  assert.equal(r.ok, true, r.message);
  assert.equal(linkOf(r.copy.dir), mirrorOf(p));
  const st = spawnSync('git', ['status', '--porcelain'], { cwd: r.copy.dir, encoding: 'utf8' });
  assert.equal(st.stdout, '');
});

test('no space: no folder in the copy, never a link to the real one, the reason is kept and said once', async () => {
  const p = project();
  const before = snap(p.root);
  const work = await open(p, { mirror: noSpace });
  assert.equal(fs.existsSync(path.join(work.dir, 'node_modules')), false);
  assert.deepEqual(work.copy.linked, []);
  assert.deepEqual(work.copy.missing.filter((m) => m.path === 'node_modules'), [{ path: 'node_modules', reason: 'deps_space' }]);
  const lines = work.depsLines('Russian');
  assert.match(lines.join('\n'), /не подключил.*node_modules.*мест/);
  assert.deepEqual(work.depsLines('Russian'), []);
  assert.equal(work.guardCopy.deps('npm install x', { cwd: work.dir }), null);
  assert.equal(work.guardCopy.deps(`python -m venv "${path.join(p.root, 'node_modules')}"`, { cwd: work.dir }).noAsk, true);
  assert.deepEqual(snap(p.root), before);
});

test('the stop signal and a failing robocopy give deps_time and deps_failed', async () => {
  const p = project();
  const ac = new AbortController();
  ac.abort();
  const a = await sc.openCopy({ root: p.root, dataDir: p.data, signal: ac.signal });
  assert.equal(a.ok, true, a.message);
  assert.equal(a.copy.missing.find((m) => m.path === 'node_modules').reason, 'deps_time');
  assert.equal(fs.existsSync(path.join(a.copy.dir, 'node_modules')), false);
  const b = await sc.openCopy({ root: p.root, dataDir: p.data, mirror: { platform: 'win32', spawnRobocopy: async () => ({ code: 16 }) } });
  assert.equal(b.copy.missing.find((m) => m.path === 'node_modules').reason, 'deps_failed');
  assert.equal(fs.existsSync(path.join(b.copy.dir, 'node_modules')), false);
});

test('robocopy writes only inside <data>/deps and never mirrors or purges', async () => {
  const p = project();
  put(path.join(p.root, 'vendor/v.txt'), 'v');
  const calls = [];
  const r = await sc.openCopy({ root: p.root, dataDir: p.data, mirror: { platform: 'win32', spawnRobocopy: async (args) => { calls.push(args); return { code: 1 }; } } });
  assert.equal(r.ok, true, r.message);
  assert.equal(calls.length, 2);
  for (const args of calls) {
    assert.ok(inside(depsDir(p), args[1]) && args[1] !== depsDir(p), args[1]);
    assert.ok(!args.some((x) => /^\/(MIR|PURGE|MOVE|MOV)$/i.test(x)), args.join(' '));
  }
});

test('closeCopy and cleanupCopies do not go through the link', async () => {
  const p = project();
  const before = snap(p.root);
  const a = await sc.openCopy({ root: p.root, dataDir: p.data });
  const mirror = snap(mirrorOf(p));
  assert.equal(sc.closeCopy(a.copy).ok, true);
  const b = await sc.openCopy({ root: p.root, dataDir: p.data });
  sc.closeCopy({ ...b.copy, linked: b.copy.linked.slice(), slot: b.copy.slot });
  const c = await sc.openCopy({ root: p.root, dataDir: p.data });
  const markFile = path.join(c.copy.slot, '.hub-swarmcopy.json');
  fs.writeFileSync(markFile, JSON.stringify({ ...JSON.parse(read(markFile)), pid: 999999999, createdAt: 1 }));
  // a copy of another process: not in the live set of this one
  const id = 'hsc-999999999-0123abcd';
  const slot = path.join(p.data, 'w', id);
  fs.mkdirSync(path.join(slot, 't'), { recursive: true });
  fs.symlinkSync(mirrorOf(p), path.join(slot, 't', 'node_modules'), LINK);
  fs.writeFileSync(path.join(slot, '.hub-swarmcopy.json'), JSON.stringify({ id, pid: 999999999, root: p.root, createdAt: 1, linked: ['node_modules'], git: null }));
  assert.equal(sc.cleanupCopies({ dataDir: p.data, maxAgeMs: 0 }).removed, 1);
  assert.deepEqual(snap(mirrorOf(p)), mirror);
  assert.deepEqual(snap(p.root), before);
});

test('activate: an old link to the real project is moved to the mirror, the mirror is repaired, cur is repointed', async () => {
  const p = project();
  const before = snap(p.root);
  const work = await open(p);
  const nm = path.join(work.dir, 'node_modules');
  fs.unlinkSync(nm);
  fs.symlinkSync(path.join(p.root, 'node_modules'), nm, LINK);
  fs.writeFileSync(path.join(mirrorOf(p), 'lib/index.js'), 'spoiled');
  const other = await open(p);
  assert.equal((await work.activate()).ok, true);
  assert.equal(linkOf(work.dir), mirrorOf(p));
  assert.equal(read(path.join(nm, 'lib/index.js')), 'module.exports = 41;\n');
  assert.equal(fs.realpathSync(path.join(sm.mirrorRoot(p.data, p.root), 'cur')), fs.realpathSync(work.dir));
  assert.notEqual(other.dir, work.dir);
  assert.deepEqual(work.depsLines('Russian').filter((l) => /скопированы/.test(l)).length, 1);
  assert.deepEqual(snap(p.root), before);
});

test('activate: a failed mirror removes the old link; a later activate connects again; own folders stay', async () => {
  const p = project();
  put(path.join(p.root, 'vendor/v.txt'), 'v');
  const work = await open(p);
  work.depsLines('Russian');
  assert.equal(work.guardCopy.deps('npm install x', { cwd: work.dir }), null);
  put(path.join(work.dir, 'node_modules/mine.js'), 'mine');
  const vendor = path.join(work.dir, 'vendor');
  fs.unlinkSync(vendor);
  fs.symlinkSync(path.join(p.root, 'vendor'), vendor, LINK);
  put(path.join(p.root, 'vendor/v2.txt'), 'v2');
  assert.equal((await work.activate({ mirror: noSpace })).ok, true);
  assert.equal(fs.existsSync(vendor), false);
  assert.equal(work.guardCopy.linked.includes('vendor'), false);
  assert.match(work.depsLines('English').join('\n'), /vendor/);
  assert.equal((await work.activate()).ok, true);
  assert.equal(linkOf(work.dir, 'vendor'), mirrorOf(p, 'vendor'));
  assert.equal(work.guardCopy.linked.includes('vendor'), true);
  assert.equal(read(path.join(work.dir, 'node_modules/mine.js')), 'mine');
  assert.equal(fs.lstatSync(path.join(work.dir, 'node_modules')).isSymbolicLink(), false);
  assert.equal(read(path.join(p.root, 'vendor/v2.txt')), 'v2');
});

test('an own folder of the copy has no link back to the project or into the mirror', async () => {
  const p = project();
  put(path.join(p.root, 'packages/pkg/index.js'), 'pkg\n');
  fs.symlinkSync(path.join(p.root, 'packages/pkg'), path.join(p.root, 'node_modules/pkg'), LINK);
  fs.symlinkSync(path.join(p.root, 'node_modules/lib'), path.join(p.root, 'node_modules/alias'), LINK);
  const before = snap(p.root);
  const work = await open(p);
  assert.equal(work.guardCopy.deps('npm install x', { cwd: work.dir }), null);
  const own = fs.realpathSync(work.dir);
  for (const name of ['pkg', 'alias']) {
    const real = fs.realpathSync(path.join(work.dir, 'node_modules', name));
    assert.ok(inside(own, real), `${name} -> ${real}`);
  }
  assert.deepEqual(snap(p.root), before);
});

test('skipped links and venv launchers reach the lines', async () => {
  const p = project();
  const out = mk('outside');
  fs.symlinkSync(out, path.join(p.root, 'node_modules/ext'), LINK);
  put(path.join(p.root, '.venv/pyvenv.cfg'), 'home = /usr/bin\n');
  put(path.join(p.root, '.venv/Scripts/tool.exe'), `MZ\0\0${path.join(p.root, '.venv')}\0`);
  const work = await open(p);
  const text = work.depsLines('Russian').join('\n');
  assert.match(text, /запускалки venv не положены: 1.*python -m/);
  assert.match(text, /node_modules\/ext/);
  assert.match(text, /скопированы в папку OfflineForeman для роя: \d+ МБ/);
  assert.deepEqual(work.copy.warnings, [{ path: 'node_modules/ext', reason: 'outside_project' }]);
});

test('startup removes the mirror of a deleted project', async () => {
  const p = project();
  await open(p);
  const dir = sm.mirrorRoot(p.data, p.root);
  assert.equal(fs.existsSync(dir), true);
  fs.rmSync(p.root, { recursive: true, force: true });
  // a project gone only just: kept, the count of missing days starts
  await swarmwork.startup(p.data);
  assert.equal(fs.existsSync(dir), true);
  // gone for 15 days (the grace is 14): removed at startup
  const meta = path.join(dir, 'meta.json');
  const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
  fs.writeFileSync(meta, JSON.stringify({ ...m, missingSince: Date.now() - 15 * 24 * 3600 * 1000 }));
  await swarmwork.startup(p.data);
  assert.equal(fs.existsSync(dir), false);
});

// ---- through the engine ----

function fakeModel(command) {
  const brief = JSON.stringify({
    kind: 'fix', goal: 'Заметки', size: 'normal',
    items: [{ n: 1, text: 'заметка', quote: 'Сделай заметку в docs/a.md', check: { type: 'judge', value: 'docs/a.md' }, after: 0 }],
    do_not_touch: [], notes: [], assumptions: [], unclear: [],
  });
  const outputs = [];
  const chat = async (req) => {
    const sys = String(req.messages[0].content);
    if (sys === BRIEF_SYSTEM) return { content: brief };
    if (sys === CHECKER_SYSTEM) {
      return { content: JSON.stringify({ items: [{ n: 1, status: 'pass', file: 'docs/a.md', line: 0, quote: 'note', output: '', missing: false, note: '' }], broken: [] }) };
    }
    if (sys.startsWith(AGENT_SYSTEM)) {
      const tools = req.messages.filter((m) => m.role === 'tool');
      outputs.push(...tools.map((m) => String(m.content)));
      const plan = [{ name: 'ws_run', args: { command } }, { name: 'ws_write', args: { path: 'docs/a.md', content: 'note\n' } }];
      if (tools.length < plan.length) return { content: '', toolCalls: [{ function: { name: plan[tools.length].name, arguments: plan[tools.length].args } }] };
      return { content: 'report: done' };
    }
    if (req.format) return { content: JSON.stringify({ reply: 'manager reply', ready: false, task: null, more: false, suggestions: [], steps: [] }) };
    return { content: '', toolCalls: [] };
  };
  return { chat, outputs };
}

function makeEngine(model, root, dataDir) {
  const S = {
    ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, workspaceFolder: root, allowedFolders: [root],
    allowFileRead: true, allowWorkspaceEdit: true, confirmWorkspaceEdits: false, swarmEnabled: true, allowShell: true,
  };
  const workspace = createWorkspace({ getSettings: () => S, deps: { confirmEdit: async () => true }, checkpointDir: path.join(dataDir, 'cp') });
  return createEngine({ workspace, getSettings: () => S, dataDir, chat: model.chat });
}

test('engine: the caged script reads the dependency and writes through the copy link; the reply names the copy size once', async () => {
  const p = project();
  put(path.join(p.root, 'script.js'), `if (require('lib') !== 41) process.exit(3);\n${SCRIPT}console.log('SCRIPT-DONE');\n`);
  const before = snap(path.join(p.root, 'node_modules'));
  const model = fakeModel('node script.js');
  const eng = makeEngine(model, p.root, p.data);
  const r = await eng.send('Сделай заметку в docs/a.md.');
  assert.equal(r.error, undefined, r.error);
  assert.ok(model.outputs.some((o) => o.includes('SCRIPT-DONE')), model.outputs.join('\n'));
  assert.deepEqual(snap(path.join(p.root, 'node_modules')), before);
  assert.match(r.reply, /скопированы в папку OfflineForeman для роя/, r.reply);
  const again = await eng.send('Сделай заметку в docs/a.md.');
  assert.doesNotMatch(again.reply, /скопированы в папку OfflineForeman для роя/, again.reply);
});

test('engine: a resumed saved work is relinked before the run', async () => {
  const p = project();
  const work = await open(p);
  const nm = path.join(work.dir, 'node_modules');
  fs.unlinkSync(nm);
  fs.symlinkSync(path.join(p.root, 'node_modules'), nm, LINK);
  put(path.join(work.dir, 'kept.txt'), 'keeps the copy open');
  work.setRequest([], 'parent-1', 'stopped');
  work.persist();
  const eng = makeEngine(fakeModel('node index.js'), p.root, p.data);
  await eng.swarm({ resume: 'parent-1' });
  assert.equal(linkOf(work.dir), mirrorOf(p));
});
