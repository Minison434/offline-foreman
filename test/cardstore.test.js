const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCardStore, cardsDir } = require('../src/main/cardstore');
const card = require('../src/main/card');

const mk = (id, fields = {}) => ({ id, parent: 'p1', goal: 'g', status: 'new', round: 1, createdAt: '2026-12-22T10:00:00.000Z', ...fields });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-'));
  return { root, dir: path.join(root, 'cards'), done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('save and load round trip; load of a missing card is null', () => {
  const t = setup();
  try {
    const s = createCardStore(t.dir);
    const c = mk('c1abc-test');
    s.save(c);
    assert.deepEqual(s.load('c1abc-test'), c);
    assert.equal(s.load('c-missing-x'), null);
    assert.deepEqual(fs.readdirSync(t.dir), ['c1abc-test.json'], 'no temp file left behind');
  } finally {
    t.done();
  }
});

test('save: bad id throws, load and remove refuse bad ids', () => {
  const t = setup();
  try {
    const s = createCardStore(t.dir);
    assert.throws(() => s.save(mk('../x')));
    assert.throws(() => s.save(mk('ab')));
    assert.throws(() => s.save({}));
    assert.equal(s.load('../x'), null);
    assert.equal(s.load('../../etc/passwd'), null);
    assert.equal(s.remove('../x'), false);
    assert.equal(fs.existsSync(t.dir), false);
  } finally {
    t.done();
  }
});

test('load: broken JSON file gives null and list skips it', () => {
  const t = setup();
  try {
    const s = createCardStore(t.dir);
    s.save(mk('good-card1'));
    fs.writeFileSync(path.join(t.dir, 'bad-card1.json'), '{"id": "bad-card1", "goal": ');
    assert.equal(s.load('bad-card1'), null);
    assert.deepEqual(s.list().map((r) => r.id), ['good-card1']);
  } finally {
    t.done();
  }
});

test('list: short rows, newest first; byParent: full cards, oldest first', () => {
  const t = setup();
  try {
    const s = createCardStore(t.dir);
    s.save(mk('old-card1', { createdAt: '2026-12-20T00:00:00.000Z', parent: 'p1' }));
    s.save(mk('new-card1', { createdAt: '2026-12-22T00:00:00.000Z', parent: 'p1' }));
    s.save(mk('other-c1', { createdAt: '2026-12-21T00:00:00.000Z', parent: 'p2' }));
    const rows = s.list();
    assert.deepEqual(rows.map((r) => r.id), ['new-card1', 'other-c1', 'old-card1']);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['createdAt', 'goal', 'id', 'parent', 'round', 'status']);
    const mine = s.byParent('p1');
    assert.deepEqual(mine.map((c) => c.id), ['old-card1', 'new-card1']);
    assert.equal(mine[0].parent, 'p1');
    assert.equal(createCardStore(path.join(t.root, 'none')).list().length, 0);
  } finally {
    t.done();
  }
});

test('remove deletes the file; second remove is harmless', () => {
  const t = setup();
  try {
    const s = createCardStore(t.dir);
    s.save(mk('del-card1'));
    assert.equal(s.remove('del-card1'), true);
    assert.equal(s.load('del-card1'), null);
    assert.equal(s.remove('del-card1'), false);
  } finally {
    t.done();
  }
});

test('stored card keeps its fields through save and load', () => {
  const t = setup();
  try {
    const s = createCardStore(t.dir);
    const c = card.createCard({ owner_words: 'Слова.', goal: 'Цель.', items: [{ text: 't', quote: 'Слова', check: { type: 'file', value: 'a.txt' } }] }, { now: new Date('2026-12-22T00:00:00Z'), rand: () => 0.2 });
    s.save(c);
    assert.deepEqual(s.load(c.id), JSON.parse(JSON.stringify(c)));
  } finally {
    t.done();
  }
});

test('cardsDir: project folder from the memory name rule, otherwise throw', () => {
  assert.equal(cardsDir('/data', 'shop-1'), path.join('/data', 'projects', 'shop-1', 'cards'));
  for (const bad of ['../x', 'Bad Name', '', 'a/b', 'A']) assert.throws(() => cardsDir('/data', bad), /bad project name/);
  assert.throws(() => cardsDir('/data', undefined));
});
