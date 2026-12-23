'use strict';
// The lines that list cards before «перенеси N»: deletions are named, a stopped card
// is called stopped. Real copies.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sw = require('../src/main/swarmwork');

async function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmline-'));
  const root = path.join(base, 'P');
  const data = path.join(base, 'D');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(data);
  for (const [k, v] of Object.entries({ 'a.js': 'old\n', 'docs/old.md': 'doc\n', 'Case.js': 'case\n', 'b.js': 'old\n' })) fs.writeFileSync(path.join(root, k), v);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { work } = await sw.openWork({ dataDir: data, realRoot: fs.realpathSync(root) });
  fs.writeFileSync(path.join(work.dir, 'a.js'), 'new\n');
  fs.unlinkSync(path.join(work.dir, 'docs/old.md'));
  fs.renameSync(path.join(work.dir, 'Case.js'), path.join(work.dir, 'case.js'));
  fs.writeFileSync(path.join(work.dir, 'b.js'), 'new\n');
  return { work, root };
}

const card = (id, files, extra = {}) => ({
  id, title: `Заголовок ${id}`, status: 'blocked', reason: 'unverified', items: [], result: { files_changed: files }, roll: { files: {} }, ...extra,
});
const list = async (work, cards) => work.setRequest(await work.listCards(cards), 'p', 'partial');

test('(7) a deleted file is named as deleted in every list of cards; a case rename is not a deletion', async (t) => {
  const { work } = await setup(t);
  await list(work, [card('c1', ['b.js']), card('c2', ['a.js', 'docs/old.md', 'Case.js', 'case.js'])]);
  const want = /2\) Заголовок c2 \[не проверено\]: a\.js, [^\n]*case\.js[^\n]*, удалит: docs\/old\.md/;
  for (const lines of [await work.report('Russian', { list: true }), await work.leftLines('Russian'), await work.carry({ all: false, ns: [1] }, 'Russian')]) {
    const text = lines.join('\n');
    assert.match(text, want);
    assert.equal(/удалит: [^\n;]*Case\.js/.test(text), false, text);
  }
});

test('(7) a card that only deletes, and the other languages', async (t) => {
  const { work } = await setup(t);
  await list(work, [card('c1', ['docs/old.md'])]);
  assert.match((await work.leftLines('Russian')).join('\n'), /\[не проверено\]: удалит: docs\/old\.md/);
  assert.match((await work.leftLines('Ukrainian')).join('\n'), /\[не перевірено\]: видалить: docs\/old\.md/);
  assert.match((await work.leftLines('English')).join('\n'), /\[not verified\]: deletes: docs\/old\.md/);
});

test('(7) a card the owner stopped is «остановлено» and goes only by number', async (t) => {
  const { work, root } = await setup(t);
  await list(work, [card('c1', ['a.js'], { status: 'running', reason: '' }), card('c2', ['b.js'], { status: 'returned', reason: '' })]);
  const lines = (await work.report('Russian', { list: true })).join('\n');
  assert.match(lines, /1\) Заголовок c1 \[остановлено\]: a\.js/);
  assert.match(lines, /2\) Заголовок c2 \[остановлено\]: b\.js/);
  assert.equal(await work.hasCarryable(), false);
  assert.match((await work.carry({ all: true, ns: [] }, 'Russian')).join('\n'), /только по номеру: 1, 2/);
  assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'old\n');
  await work.carry({ all: false, ns: [1] }, 'Russian');
  assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'new\n');
});
