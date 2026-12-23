const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseDraft, parseJudge, needed, learnAbility, createLearnedStore } = require('../src/main/learned');

const draft = (over = {}) => JSON.stringify({ name: 'Task List', description: 'Turn notes into tasks.', role: 'general', instructions: 'List the tasks.', checks: [{ prompt: 'a', expect: 'x' }, { prompt: 'b', expect: 'y' }, { prompt: 'c', expect: 'z' }], ...over });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));

test('a draft is cleaned, made unique and needs at least two checks', () => {
  assert.strictEqual(parseDraft(draft()).name, 'task-list');
  assert.strictEqual(parseDraft(draft(), ['task-list']).name, 'task-list-2');
  assert.strictEqual(parseDraft(draft({ checks: [{ prompt: 'a', expect: 'x' }] })), null);
  assert.strictEqual(parseDraft('nonsense'), null);
  assert.strictEqual(parseDraft(draft({ instructions: '' })), null);
});

test('the judge and the pass threshold', () => {
  assert.deepStrictEqual(parseJudge('{"pass":true,"why":"ok"}'), { pass: true, why: 'ok' });
  assert.strictEqual(parseJudge('bad').pass, false);
  assert.deepStrictEqual([needed(2), needed(3), needed(4)], [2, 3, 3]);
});

test('a skill that passes its checks is saved and recorded; one that fails is saved nowhere', async () => {
  const dir = tmp();
  const store = createLearnedStore(path.join(dir, 'learned.json'));
  const saved = [];
  const run = (verdicts) => {
    let j = 0;
    return learnAbility({
      description: 'tasks from notes',
      store,
      saveSkill: (name, text) => { saved.push([name, text]); return { ok: true }; },
      ask: async (kind) => (kind === 'draft' ? draft() : kind === 'work' ? 'an answer' : JSON.stringify({ pass: verdicts[j++], why: 'because' })),
    });
  };
  const bad = await run([true, false, true]);
  assert.deepStrictEqual([bad.ok, bad.error, bad.passed, bad.total], [false, 'checks', 2, 3]);
  assert.strictEqual(saved.length, 0);
  assert.strictEqual(store.list().length, 0);
  const good = await run([true, true, true]);
  assert.deepStrictEqual([good.ok, good.name, good.passed], [true, 'task-list', 3]);
  assert.ok(saved[0][1].startsWith('---' + String.fromCharCode(10) + 'name: task-list'));
  assert.strictEqual(store.list()[0].total, 3);
});

test('an existing skill is tested on sample requests and gets advice when some fail', async () => {
  const { verifySkill } = require('../src/main/learned');
  const calls = [];
  const ask = async (kind, req) => {
    calls.push(kind);
    if (kind === 'draft' && req.format.properties.checks) return JSON.stringify({ checks: [{ prompt: 'a', expect: 'x' }, { prompt: 'b', expect: 'y' }, { prompt: 'c', expect: 'z' }] });
    if (kind === 'draft') return JSON.stringify({ advice: 'add an example of the output' });
    if (kind === 'work') return 'an answer';
    return JSON.stringify({ pass: calls.filter((c) => c === 'judge').length !== 2, why: 'missed the example' });
  };
  const r = await verifySkill({ skill: { name: 's', description: 'd', body: 'Do the thing carefully.' }, ask });
  assert.deepStrictEqual([r.passed, r.total], [2, 3]);
  assert.strictEqual(r.advice, 'add an example of the output');
  assert.strictEqual(r.results.filter((x) => !x.pass).length, 1);
  const none = await verifySkill({ skill: { name: 's', description: 'd', body: 'x' }, ask: async () => 'junk' });
  assert.strictEqual(none.error, 'checks');
});
