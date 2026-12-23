const test = require('node:test');
const assert = require('node:assert');
const { planCallBlocked } = require('../src/main/agentplan');
const { defaults, SCHEMA } = require('../src/main/settings');

test('a plan call below the limit is allowed', () => {
  assert.strictEqual(planCallBlocked({ items: ['a'] }, 0, 3), false);
  assert.strictEqual(planCallBlocked({ update: 1, status: 'done' }, 2, 3), false);
});

test('a plan call at or above the limit is refused when it has no check', () => {
  assert.strictEqual(planCallBlocked({ items: ['a'] }, 3, 3), true);
  assert.strictEqual(planCallBlocked({ update: 1, status: 'done' }, 5, 3), true);
});

test('a matrix check is never refused', () => {
  assert.strictEqual(planCallBlocked({ check: 2, how: 'test x' }, 3, 3), false);
  assert.strictEqual(planCallBlocked({ check: 2, how: 'test x' }, 50, 1), false);
});

test('the agentPlanMaxConsecutive setting exists with default 3 and range 1..50', () => {
  const def = SCHEMA.find((x) => x.key === 'agentPlanMaxConsecutive');
  assert.ok(def, 'setting is declared');
  assert.strictEqual(def.group, 'Models');
  assert.strictEqual(def.min, 1);
  assert.strictEqual(def.max, 50);
  assert.strictEqual(defaults().agentPlanMaxConsecutive, 3);
});
