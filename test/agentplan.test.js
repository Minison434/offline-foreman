const test = require('node:test');
const assert = require('node:assert');
const { createPlan, PLAN_TOOL, applyPlanCall } = require('../src/main/agentplan');

test('set needs 3 to 8 items', () => {
  const p = createPlan();
  assert.deepStrictEqual(p.set(['a', 'b']), { ok: false, result: 'a plan needs 3 to 8 items' });
  assert.deepStrictEqual(p.set(['a', ' ', '', 'c']), { ok: false, result: 'a plan needs 3 to 8 items' });
  assert.deepStrictEqual(p.set(Array.from({ length: 9 }, (_, i) => `step ${i}`)), { ok: false, result: 'a plan needs 3 to 8 items' });
  assert.strictEqual(p.has(), false);
  assert.strictEqual(p.set(Array.from({ length: 8 }, (_, i) => `step ${i}`)).ok, true);
  assert.strictEqual(p.items().length, 8);
});

test('items default to pending, text is cut to 160 characters', () => {
  const p = createPlan();
  p.set(['one', { text: 'two', status: 'done' }, 'x'.repeat(200)]);
  const items = p.items();
  assert.deepStrictEqual(items.map((x) => x.status), ['pending', 'done', 'pending']);
  assert.strictEqual(items[2].text.length, 160);
});

test('only one item is in progress: the others go back to pending', () => {
  const p = createPlan();
  p.set([{ text: 'a', status: 'in_progress' }, { text: 'b', status: 'in_progress' }, 'c']);
  assert.deepStrictEqual(p.items().map((x) => x.status), ['in_progress', 'pending', 'pending']);
  p.update(3, 'in_progress');
  assert.deepStrictEqual(p.items().map((x) => x.status), ['pending', 'pending', 'in_progress']);
});

test('update sets a status, in_progress moves the previous one back', () => {
  const p = createPlan();
  p.set(['a', 'b', 'c']);
  assert.deepStrictEqual(p.update(1, 'in_progress'), { ok: true, result: 'item 1 is in_progress' });
  p.update(2, 'in_progress');
  p.update(1, 'done');
  assert.deepStrictEqual(p.items().map((x) => x.status), ['done', 'in_progress', 'pending']);
  assert.strictEqual(p.allDone(), false);
  p.update(2, 'done');
  p.update(3, 'done');
  assert.strictEqual(p.allDone(), true);
});

test('update errors', () => {
  const empty = createPlan();
  assert.strictEqual(empty.update(1, 'done').ok, false);
  const p = createPlan();
  p.set(['a', 'b', 'c']);
  assert.strictEqual(p.update(0, 'done').ok, false);
  assert.strictEqual(p.update(4, 'done').ok, false);
  assert.strictEqual(p.update(1, 'blocked').ok, false);
  assert.deepStrictEqual(p.items().map((x) => x.status), ['pending', 'pending', 'pending']);
});

test('items() is a copy', () => {
  const p = createPlan();
  p.set(['a', 'b', 'c']);
  p.items()[0].status = 'done';
  assert.strictEqual(p.items()[0].status, 'pending');
});

test('block() is short text, or empty without a plan', () => {
  const p = createPlan();
  assert.strictEqual(p.block(), '');
  p.set(['read the code', 'change it', 'run tests']);
  p.update(1, 'done');
  p.update(2, 'in_progress');
  assert.strictEqual(p.block(), 'Plan:\n1. [done] read the code\n2. [in_progress] change it\n3. [pending] run tests');
});

test('toJSON gives the items', () => {
  const p = createPlan();
  p.set(['a', 'b', 'c']);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p)), [{ text: 'a', status: 'pending' }, { text: 'b', status: 'pending' }, { text: 'c', status: 'pending' }]);
});

test('PLAN_TOOL has the ws_plan shape', () => {
  assert.strictEqual(PLAN_TOOL.type, 'function');
  assert.strictEqual(PLAN_TOOL.function.name, 'ws_plan');
  const props = PLAN_TOOL.function.parameters.properties;
  assert.strictEqual(props.items.type, 'array');
  assert.strictEqual(props.update.type, 'array');
  assert.deepStrictEqual(props.status.enum, ['pending', 'in_progress', 'done']);
});

test('applyPlanCall: items create the plan, update + status change an item', () => {
  const p = createPlan();
  assert.deepStrictEqual(applyPlanCall(p, { items: ['a', 'b', 'c', 'd', 'e'] }), { ok: true, result: 'plan saved (5 items)' });
  assert.deepStrictEqual(applyPlanCall(p, { update: 2, status: 'in_progress' }), { ok: true, result: 'item 2 is in_progress' });
  assert.strictEqual(p.items()[1].status, 'in_progress');
  assert.strictEqual(applyPlanCall(p, { items: ['x'] }).ok, false);
  assert.strictEqual(applyPlanCall(p, {}).ok, false);
  assert.strictEqual(applyPlanCall(p, { update: 9, status: 'done' }).ok, false);
});

const MATRIX3 = ['null -> returns null', 'empty list -> returns empty list', 'wrong type -> error'];

test('setMatrix needs 1 to 12 rows, blank rows are skipped, a row is cut to 200 characters', () => {
  const p = createPlan();
  assert.deepStrictEqual(p.setMatrix([]), { ok: false, result: 'a matrix needs 1 to 12 rows' });
  assert.deepStrictEqual(p.setMatrix(['', ' ']), { ok: false, result: 'a matrix needs 1 to 12 rows' });
  assert.deepStrictEqual(p.setMatrix(Array.from({ length: 13 }, (_, i) => `row ${i}`)), { ok: false, result: 'a matrix needs 1 to 12 rows' });
  assert.deepStrictEqual(p.setMatrix('nope'), { ok: false, result: 'a matrix needs 1 to 12 rows' });
  assert.strictEqual(p.hasMatrix(), false);
  assert.strictEqual(p.setMatrix(Array.from({ length: 12 }, (_, i) => `row ${i}`)).ok, true);
  assert.strictEqual(p.matrix().length, 12);
  assert.strictEqual(p.setMatrix([{ text: 'x'.repeat(250) }, ' ']).ok, true);
  assert.strictEqual(p.matrix()[0].text.length, 200);
  assert.deepStrictEqual(p.matrix()[0], { text: 'x'.repeat(200), checked: false, how: '' });
});

test('matrix() is a copy', () => {
  const p = createPlan();
  p.setMatrix(MATRIX3);
  p.matrix()[0].checked = true;
  assert.strictEqual(p.unchecked().length, 3);
});

test('check marks a row with how; bad index, missing matrix or empty how are refused', () => {
  const p = createPlan();
  assert.strictEqual(p.check(1, 'test').ok, false);
  p.setMatrix(MATRIX3);
  assert.strictEqual(p.check(0, 'test').ok, false);
  assert.strictEqual(p.check(4, 'test').ok, false);
  assert.strictEqual(p.check(1.5, 'test').ok, false);
  assert.strictEqual(p.check(1, '  ').ok, false);
  assert.strictEqual(p.check(1).ok, false);
  assert.deepStrictEqual(p.check(2, 'unit test: empty list'), { ok: true, result: 'matrix row 2 checked' });
  assert.deepStrictEqual(p.matrix()[1], { text: 'empty list -> returns empty list', checked: true, how: 'unit test: empty list' });
});

test('unchecked lists the rows that are not checked yet, with their numbers', () => {
  const p = createPlan();
  p.setMatrix(MATRIX3);
  p.check(1, 'test a');
  p.check(3, 'test c');
  assert.deepStrictEqual(p.unchecked(), [{ i: 2, text: 'empty list -> returns empty list' }]);
  p.check(2, 'test b');
  assert.deepStrictEqual(p.unchecked(), []);
});

test('block() shows the matrix after the plan, with the checked rows and their how', () => {
  const p = createPlan();
  p.set(['read the code', 'change it', 'run tests']);
  p.setMatrix(['null -> null', 'empty -> []']);
  p.check(1, 'test null');
  assert.strictEqual(p.block(), 'Plan:\n1. [pending] read the code\n2. [pending] change it\n3. [pending] run tests\n\nInput/error matrix:\n1. [x] null -> null — test null\n2. [ ] empty -> []');
});

test('block() without items but with a matrix shows the matrix only', () => {
  const p = createPlan();
  p.setMatrix(['null -> null']);
  assert.strictEqual(p.block(), 'Input/error matrix:\n1. [ ] null -> null');
  assert.strictEqual(p.has(), false);
});

test('applyPlanCall with requireMatrix: items without a matrix are refused with the hint, the plan stays empty', () => {
  const p = createPlan();
  const r = applyPlanCall(p, PLAN3_NO_MATRIX(), { requireMatrix: true });
  assert.deepStrictEqual(r, { ok: false, result: 'The plan needs the input/error matrix: add "matrix": a list of inputs and edge cases with the expected behaviour for each (e.g. "null -> returns null")' });
  assert.strictEqual(p.has(), false);
});

test('applyPlanCall with requireMatrix: items with a matrix are saved; a matrix given before is enough', () => {
  const p = createPlan();
  assert.strictEqual(applyPlanCall(p, { items: ['a', 'b', 'c'], matrix: MATRIX3 }, { requireMatrix: true }).ok, true);
  assert.strictEqual(p.hasMatrix(), true);
  const q = createPlan();
  q.setMatrix(MATRIX3);
  assert.deepStrictEqual(applyPlanCall(q, { items: ['a', 'b', 'c'] }, { requireMatrix: true }), { ok: true, result: 'plan saved (3 items)' });
});

test('applyPlanCall without requireMatrix: items alone are saved', () => {
  const p = createPlan();
  assert.deepStrictEqual(applyPlanCall(p, PLAN3_NO_MATRIX(), { requireMatrix: false }), { ok: true, result: 'plan saved (3 items)' });
  assert.strictEqual(p.hasMatrix(), false);
});

test('applyPlanCall: a bad matrix next to items is refused', () => {
  const p = createPlan();
  assert.deepStrictEqual(applyPlanCall(p, { items: ['a', 'b', 'c'], matrix: [] }), { ok: false, result: 'a matrix needs 1 to 12 rows' });
});

test('applyPlanCall: matrix without items sets the matrix; check marks a row', () => {
  const p = createPlan();
  assert.deepStrictEqual(applyPlanCall(p, { matrix: MATRIX3 }, { requireMatrix: true }), { ok: true, result: 'matrix saved (3 rows)' });
  assert.strictEqual(p.has(), false);
  assert.deepStrictEqual(applyPlanCall(p, { check: 1, how: 'test null' }), { ok: true, result: 'matrix row 1 checked' });
  assert.strictEqual(p.unchecked().length, 2);
  assert.strictEqual(applyPlanCall(p, { check: 9, how: 'x' }).ok, false);
});

test('PLAN_TOOL has matrix, check and how', () => {
  const props = PLAN_TOOL.function.parameters.properties;
  assert.strictEqual(props.matrix.type, 'array');
  assert.strictEqual(props.check.type, 'array');
  assert.strictEqual(props.how.type, 'string');
  assert.match(PLAN_TOOL.function.description, /matrix/);
});

function PLAN3_NO_MATRIX() {
  return { items: ['Read the module', 'Add the function', 'Run the tests'] };
}

test('several marks in one call; a plan item named "item" is accepted', () => {
  const plan = createPlan();
  assert.ok(applyPlanCall(plan, { items: [{ item: 'a' }, { item: 'b' }, { item: 'c' }], matrix: ['x', 'y', 'z'] }).ok);
  assert.ok(applyPlanCall(plan, { check: [1, 3], how: 'node --test' }).ok);
  assert.deepStrictEqual(plan.unchecked().map((r) => r.i), [2]);
  assert.ok(applyPlanCall(plan, { update: '1, 2', status: 'done' }).ok);
  assert.deepStrictEqual(plan.items().map((i) => i.status), ['done', 'done', 'pending']);
  assert.match(applyPlanCall(plan, { check: [2, 9], how: 't' }).result, /matrix row 2 checked; no matrix row 9/);
});
