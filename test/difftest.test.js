const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { compareVersions, extractCalls, diffPrompt, isComparable } = require('../src/main/difftest');

const OLD = `
function chunk(arr, size = 2) { const out = []; for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size)); return out; }
function groupBy(list, keyFn) { const m = new Map(); for (const x of list) { const k = keyFn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return Object.fromEntries(m); }
function twoSum(nums, target) { for (let i = 0; i < nums.length; i++) for (let j = i + 1; j < nums.length; j++) if (nums[i] + nums[j] === target) return [i, j]; return null; }
function stable(a) { return a.length; }
const LIMIT = 5;
module.exports = { chunk, groupBy, twoSum, stable, LIMIT };
`;
// shorter, faster, and wrong in three places
const NEW = `
const chunk = (arr, size) => { const out = []; for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size)); return out; };
const groupBy = (list, keyFn) => list.reduce((acc, x) => { const k = keyFn(x); (acc[k] = acc[k] || []).push(x); return acc; }, {});
const twoSum = (nums, target) => { const seen = {}; for (let i = 0; i < nums.length; i++) { const j = seen[target - nums[i]]; if (j !== undefined) return [j, i]; seen[nums[i]] = i; } return null; };
const stable = (a) => a.length;
module.exports = { chunk, groupBy, twoSum, stable, LIMIT: 5 };
`;
const TESTS = `
const { chunk, groupBy, twoSum } = require('../src/u');
test('chunk', () => { assert.deepStrictEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]); });
test('groupBy', () => { assert.deepStrictEqual(groupBy([1, 2, 3], (x) => x % 2), { 0: [2], 1: [1, 3] }); });
test('twoSum', () => { assert.deepStrictEqual(twoSum([2, 7, 11, 15], 9), [0, 1]); });
`;

function project(oldText, newText) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-')));
  fs.mkdirSync(path.join(root, 'src'));
  const file = path.join(root, 'src', 'u.js');
  fs.writeFileSync(file, newText);
  return { root, file, oldSource: oldText };
}

test('calls are read out of test sources, with nested brackets and strings', () => {
  const calls = extractCalls("a(f(1, [2, 3]), 'x,y');\nfoo.a({ k: 1 }, `t)`);\nfunction a(p, q) {}", 'a');
  assert.deepStrictEqual(calls, [['f(1, [2, 3])', "'x,y'"], ['{ k: 1 }', '`t)`']]);
});

test('the lost default, the "constructor" key and the other twoSum pair are all found', async () => {
  const p = project(OLD, NEW);
  const r = await compareVersions({ oldSource: p.oldSource, filename: p.file, root: p.root, sources: [{ path: 'test/u.test.js', text: TESTS }], budgetMs: 10000 });
  assert.strictEqual(r.ok, true, JSON.stringify(r.notes));
  const byFn = (n) => r.diffs.filter((d) => d.fn === n);
  assert.ok(byFn('chunk').some((d) => d.args.length === 1), 'chunk called with one argument');
  assert.ok(byFn('groupBy').some((d) => d.args.some((a) => /constructor/.test(a))), 'groupBy with the key "constructor"');
  assert.ok(byFn('twoSum').length >= 1, 'twoSum picks another pair');
  assert.strictEqual(byFn('stable').length, 0, 'an unchanged function gives no difference');
  assert.strictEqual(r.diffs.filter((d) => d.fn === 'LIMIT').length, 0);
  assert.ok(r.summary.chunk > 20, 'many inputs were tried');
  const text = diffPrompt(r.diffs.map((d) => ({ ...d, file: 'src/u.js' })));
  assert.match(text, /BEFORE your work/);
  assert.match(text, /src\/u\.js: chunk\(/);
  fs.rmSync(p.root, { recursive: true, force: true });
});

test('a new version that behaves the same gives no differences, and a removed export is reported', async () => {
  const same = project(OLD, OLD.replace('size = 2', 'size = 2 /* same */'));
  const a = await compareVersions({ oldSource: OLD, filename: same.file, root: same.root, sources: [{ path: 't', text: TESTS }], budgetMs: 10000 });
  assert.deepStrictEqual(a.diffs, []);
  const gone = project(OLD, OLD.replace('twoSum, stable', 'stable'));
  const b = await compareVersions({ oldSource: OLD, filename: gone.file, root: gone.root, sources: [], budgetMs: 10000 });
  assert.ok(b.diffs.some((d) => d.fn === 'twoSum' && d.kind === 'removed'));
  fs.rmSync(same.root, { recursive: true, force: true });
  fs.rmSync(gone.root, { recursive: true, force: true });
});

test('a function that is not deterministic is skipped, and a file that does not load is a note, not a failure', async () => {
  const rnd = 'module.exports = { id: () => Math.random() };';
  const p = project(rnd, 'module.exports = { id: () => Math.random() + 1 };');
  const r = await compareVersions({ oldSource: rnd, filename: p.file, root: p.root, budgetMs: 10000 });
  assert.deepStrictEqual(r.diffs, []);
  const q = project(OLD, 'this is not javascript (');
  const bad = await compareVersions({ oldSource: OLD, filename: q.file, root: q.root, budgetMs: 10000 });
  assert.deepStrictEqual(bad.diffs, []);
  assert.ok(bad.notes.some((n) => /new version cannot be loaded/.test(n)), JSON.stringify(bad.notes));
  fs.rmSync(p.root, { recursive: true, force: true });
  fs.rmSync(q.root, { recursive: true, force: true });
});

test('an input that makes the new version loop forever is a difference, one that made the old loop is skipped', async () => {
  const oldSrc = 'function a(x) { return x; }\nfunction b(x) { return x; }\nmodule.exports = { a, b };';
  const newSrc = 'function a(x) { return typeof x === "number" ? x + 1 : x; }\nfunction b(x) { for (;;) {} }\nmodule.exports = { a, b };';
  const p = project(oldSrc, newSrc);
  const t0 = Date.now();
  const r = await compareVersions({ oldSource: oldSrc, filename: p.file, root: p.root, budgetMs: 8000 });
  assert.ok(Date.now() - t0 < 20000);
  assert.ok(r.diffs.some((d) => d.fn === 'a'));
  assert.ok(r.diffs.some((d) => d.fn === 'b' && d.kind === 'now-throws' && /Timeout/.test(d.now)));
  const hang = project('module.exports = { c: (x) => { for (;;) {} } };', 'module.exports = { c: (x) => x };');
  const r2 = await compareVersions({ oldSource: 'module.exports = { c: (x) => { for (;;) {} } };', filename: hang.file, root: hang.root, budgetMs: 8000 });
  assert.deepStrictEqual(r2.diffs, []);
  fs.rmSync(hang.root, { recursive: true, force: true });
  fs.rmSync(p.root, { recursive: true, force: true });
});

test('only JavaScript files that are not tests are compared', () => {
  assert.ok(isComparable('src/utils.js') && isComparable('lib/a.cjs'));
  assert.ok(!isComparable('test/utils.test.js') && !isComparable('src/a.spec.js') && !isComparable('src/a.dart') && !isComparable('tests/helper.js'));
});
