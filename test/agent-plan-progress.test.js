const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPlan, applyPlanCall } = require('../src/main/agentplan');
const { progressMark } = require('../src/main/longrun');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

// marks: the first successful check of a matrix row and the first done of a plan item count as progress, once per number and text

const ROWS12 = Array.from({ length: 12 }, (_, i) => `input ${i + 1} -> expected ${i + 1}`);
const ITEMS3 = ['read the code', 'write the fix', 'run the tests'];

function withMatrix(n = 12) {
  const p = createPlan();
  p.set(ITEMS3);
  p.setMatrix(ROWS12.slice(0, n));
  return p;
}

test('marks: different matrix rows checked once each grow the count', () => {
  const p = withMatrix();
  assert.strictEqual(p.marks(), 0);
  p.check(1, 'test a');
  p.check(2, 'test b');
  p.check(3, 'test c');
  assert.strictEqual(p.marks(), 3);
});

test('marks: a repeated check of the same row does not count', () => {
  const p = withMatrix();
  p.check(4, 'first');
  p.check(4, 'again');
  p.check(4, 'and again');
  assert.strictEqual(p.marks(), 1);
});

test('marks: a failed check does not count', () => {
  const p = withMatrix();
  p.check(99, 'no such row');
  p.check(1, '');
  assert.strictEqual(p.marks(), 0);
});

test('marks: done of a plan item counts once; back to pending and done again do not count', () => {
  const p = withMatrix();
  p.update(1, 'done');
  assert.strictEqual(p.marks(), 1);
  p.update(1, 'pending');
  p.update(1, 'done');
  assert.strictEqual(p.marks(), 1);
  p.update(2, 'in_progress');
  assert.strictEqual(p.marks(), 1, 'in_progress is not a mark');
  p.update(2, 'done');
  assert.strictEqual(p.marks(), 2);
});

test('marks: a plan item that is done on a later update is not a matrix mark and vice versa', () => {
  const p = withMatrix();
  p.check(1, 'x');
  p.update(1, 'done');
  assert.strictEqual(p.marks(), 2, 'matrix row 1 and plan item 1 are separate');
});

test('marks: rewriting the matrix and checking the same numbers again does not count', () => {
  const p = withMatrix();
  p.check(1, 'a');
  p.check(2, 'b');
  assert.strictEqual(p.marks(), 2);
  p.setMatrix(ROWS12.map((r) => `${r} changed`));
  p.check(1, 'a');
  p.check(2, 'b');
  assert.strictEqual(p.marks(), 2);
});

test('marks: the same text under another number does not count', () => {
  const p = createPlan();
  p.set(ITEMS3);
  p.setMatrix(['null -> returns null', 'empty -> returns empty', 'bad -> throws']);
  p.check(1, 'a');
  p.setMatrix(['empty -> returns empty', 'null -> returns null', 'bad -> throws']);
  p.check(2, 'b'); // row 2 now says "null -> returns null", counted under number 1: no new mark
  assert.strictEqual(p.marks(), 1, 'the same text is not a new mark');
  p.check(3, 'c'); // "bad -> throws" is a new text under a new number: counts
  assert.strictEqual(p.marks(), 2);
});

test('marks: text is compared trimmed, lowercase, with spaces collapsed', () => {
  const p = createPlan();
  p.set(ITEMS3);
  p.setMatrix(['Null   ->  returns null', 'x -> y']);
  p.check(1, 'a');
  p.setMatrix(['x -> y', '  null -> RETURNS NULL ']);
  p.check(2, 'b'); // number 2 is new, its text was counted under number 1: no mark
  assert.strictEqual(p.marks(), 1);
});

test('marks: set() with items already done takes their numbers and texts without counting', () => {
  const p = createPlan();
  p.set([{ text: 'read the code', status: 'done' }, 'write the fix', 'run the tests']);
  assert.strictEqual(p.marks(), 0);
  p.update(1, 'pending');
  p.update(1, 'done');
  assert.strictEqual(p.marks(), 0, 'number 1 was seen in set()');
  p.update(2, 'done');
  assert.strictEqual(p.marks(), 1);
});

test('marks: set() with a done item whose text is later done under another number does not count', () => {
  const p = createPlan();
  p.set([{ text: 'Run the tests', status: 'done' }, 'write the fix', 'other']);
  p.update(3, 'done');
  assert.strictEqual(p.marks(), 1, 'number 3 is new and its text is new');
  p.set(['write the fix', 'run   the tests', 'other']);
  p.update(2, 'done');
  assert.strictEqual(p.marks(), 1, 'text "run the tests" was seen under number 1');
});

test('marks: a refused call does not count and the total never exceeds the number of rows plus items', () => {
  const p = createPlan();
  p.update(1, 'done'); // no plan yet
  assert.strictEqual(p.marks(), 0);
  p.set(ITEMS3);
  p.setMatrix(ROWS12);
  for (let round = 0; round < 5; round += 1) {
    for (let i = 1; i <= 12; i += 1) p.check(i, `round ${round}`);
    for (let i = 1; i <= 3; i += 1) p.update(i, 'done');
    p.setMatrix(ROWS12.map((r, k) => `${r} v${round}-${k}`));
    p.set(ITEMS3.map((t) => `${t} v${round}`));
  }
  assert.ok(p.marks() <= 12 + 8, `marks ${p.marks()} is bounded`);
  assert.strictEqual(p.marks(), 12 + 3);
});

test('applyPlanCall: check counts through the plan, the ws_plan result is unchanged', () => {
  const p = createPlan();
  applyPlanCall(p, { items: ITEMS3, matrix: ROWS12.slice(0, 2) });
  const r = applyPlanCall(p, { check: 1, how: 'test' });
  assert.deepStrictEqual(r, { ok: true, result: 'matrix row 1 checked' });
  assert.strictEqual(p.marks(), 1);
});

test('progressMark: without marks the string is as before; with marks it gets a tail', () => {
  assert.strictEqual(progressMark({ edits: 1, read: 2, test: 'x', notes: 3 }), '1|2|x|3');
  assert.strictEqual(progressMark({ edits: 1, read: 2, test: 'x', notes: 3, marks: 0 }), '1|2|x|3');
  assert.strictEqual(progressMark({ marks: 2 }), '0|0||0|2');
  assert.notStrictEqual(progressMark({ marks: 1 }), progressMark({ marks: 2 }));
});

// --- the engine: the reflect nudge after ten steps without progress ---

const CHECK_RESULT_OK = { ok: true, result: 'ok' };

function setup(replies) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-prog-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = 1;\n');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-prog-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const cfg = { ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: false, traceTurns: false, agentMaxSteps: 60 };
  const ws = {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => true,
    tools: () => [{ type: 'function', function: { name: 'ws_read', description: 'read', parameters: { type: 'object', properties: {} } } }],
    lint: () => [],
    sandbox: () => sandbox,
    hideFiles: () => async () => {},
    readText: () => '',
    run: async () => CHECK_RESULT_OK,
  };
  let n = 0;
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => cfg,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'plan-prog-eng-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ requirements: [], verdict: 'code_wrong', reason: '' }) };
      const r = replies[Math.min(n, replies.length - 1)];
      n += 1;
      return { content: r.content ?? '', toolCalls: r.toolCalls || [] };
    },
  });
  return { eng, events, emit: (e) => events.push(e) };
}

const WS_PLAN = (args) => ({ type: 'function', function: { name: 'ws_plan', arguments: args } });
const nudges = (events) => events.filter((e) => e.type === 'nudge' && e.kind === 'reflect').length;
const TASK = { title: 'Fix sum', role: 'agent', goal: 'Fix src/a.js so that it exports 2.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };

test('engine: twelve ws_plan checks of different matrix rows make no reflect nudge', async () => {
  const replies = [{ toolCalls: [WS_PLAN({ items: ITEMS3, matrix: ROWS12 })] }];
  for (let i = 1; i <= 12; i += 1) replies.push({ toolCalls: [WS_PLAN({ check: i, how: `test ${i}` })] });
  replies.push({ content: 'Done.' });
  const { eng, events, emit } = setup(replies);
  await eng.run(TASK, emit);
  assert.strictEqual(nudges(events), 0);
});

test('engine: twelve repeated checks of one row still make a reflect nudge', async () => {
  const replies = [{ toolCalls: [WS_PLAN({ items: ITEMS3, matrix: ROWS12 })] }];
  for (let i = 1; i <= 12; i += 1) replies.push({ toolCalls: [WS_PLAN({ check: 1, how: `test ${i}` })] });
  replies.push({ content: 'Done.' });
  const { eng, events, emit } = setup(replies);
  await eng.run(TASK, emit);
  assert.ok(nudges(events) >= 1, 'reflect nudge');
});

test('engine: rewriting the plan and the matrix while checking the same rows makes a reflect nudge', async () => {
  const replies = [{ toolCalls: [WS_PLAN({ items: ITEMS3, matrix: ROWS12 })] }, { toolCalls: [WS_PLAN({ check: 1, how: 'first' })] }];
  for (let i = 0; i < 6; i += 1) {
    replies.push({ toolCalls: [WS_PLAN({ items: ITEMS3, matrix: ROWS12 })] });
    replies.push({ toolCalls: [WS_PLAN({ check: 1, how: `again ${i}` })] });
  }
  replies.push({ content: 'Done.' });
  const { eng, events, emit } = setup(replies);
  await eng.run(TASK, emit);
  assert.ok(nudges(events) >= 1, 'reflect nudge');
});
