const test = require('node:test');
const assert = require('node:assert');
const { SKILL_TRIGGERS, pickSkills, checklistBlock } = require('../src/main/agentboost');

const all = ['path-safety', 'refactor-preserve', 'perf', 'input-contract'].map((name) => ({ name, body: `body of ${name}` }));
const names = (list) => list.map((x) => x.name);

test('the trigger table has the four skills, each with RegExp words', () => {
  assert.deepStrictEqual(SKILL_TRIGGERS.map((x) => x.name), ['path-safety', 'refactor-preserve', 'perf', 'input-contract']);
  for (const t of SKILL_TRIGGERS) for (const w of t.words) assert.ok(w instanceof RegExp, t.name);
});

test('a task about a static path picks path-safety', () => {
  assert.ok(names(pickSkills({ text: 'Serve static files and resolve the path', skills: all })).includes('path-safety'));
  assert.deepStrictEqual(names(pickSkills({ text: 'Fix the file path join in the static folder', skills: all })), ['path-safety']);
});

test('a request to shorten the code picks refactor-preserve', () => {
  // "модуле" also hits input-contract (the word модул), so it comes second
  assert.deepStrictEqual(names(pickSkills({ text: 'сократи строк кода в этом модуле', skills: all })), ['refactor-preserve', 'input-contract']);
  assert.deepStrictEqual(names(pickSkills({ text: 'сократи строк кода', skills: all })), ['refactor-preserve']);
});

test('a slow algorithm picks perf', () => {
  assert.deepStrictEqual(names(pickSkills({ text: 'медленный алгоритм, O(n^2) на большом наборе', skills: all })), ['perf']);
});

test('input-contract is picked when nothing stronger matches, and comes after the others', () => {
  assert.deepStrictEqual(names(pickSkills({ text: 'Write a function that parses input', skills: all })), ['input-contract']);
  const mixed = names(pickSkills({ text: 'function for a slow file path', skills: all, max: 5 }));
  assert.strictEqual(mixed[mixed.length - 1], 'input-contract');
});

test('at most max skills are returned, two by default', () => {
  const picked = pickSkills({ text: 'refactor the slow file path function, memory timeout', skills: all });
  assert.strictEqual(picked.length, 2);
  assert.strictEqual(pickSkills({ text: 'refactor the slow file path function', skills: all, max: 1 }).length, 1);
  assert.deepStrictEqual(pickSkills({ text: 'refactor the slow file path', skills: all, max: 0 }), []);
});

test('disabled skills are not picked', () => {
  assert.deepStrictEqual(names(pickSkills({ text: 'Fix the file path', skills: all, disabled: ['path-safety'] })), []);
  assert.deepStrictEqual(names(pickSkills({ text: 'медленный алгоритм', skills: all, disabled: [] })), ['perf']);
});

test('only the four known skills are picked, from the list given', () => {
  assert.deepStrictEqual(pickSkills({ text: 'file path', skills: [{ name: 'code-review', body: 'x' }] }), []);
  assert.deepStrictEqual(pickSkills({ text: 'file path', skills: [] }), []);
  assert.deepStrictEqual(pickSkills({ text: 'file path', skills: null }), []);
});

test('nothing matching gives an empty list', () => {
  assert.deepStrictEqual(pickSkills({ text: 'Say hello to the team', skills: all }), []);
  assert.deepStrictEqual(pickSkills({ text: undefined, skills: all }), []);
});

test('checklistBlock: empty for nothing, otherwise the header and one section per skill, cut to perMax', () => {
  assert.strictEqual(checklistBlock([]), '');
  assert.strictEqual(checklistBlock(undefined), '');
  const block = checklistBlock([{ name: 'perf', body: 'a'.repeat(50) }, { name: 'path-safety', body: 'bcdef' }], 10);
  assert.strictEqual(block, 'Checklists for this task (check each point against your work before you report):\n### perf\n' + 'a'.repeat(10) + '\n### path-safety\nbcdef');
  assert.strictEqual(checklistBlock([{ name: 'perf', body: 'x'.repeat(2000) }]).length, 'Checklists for this task (check each point against your work before you report):\n### perf\n'.length + 900);
});
