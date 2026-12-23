const test = require('node:test');
const assert = require('node:assert');
const { createGate, compareScore } = require('../src/main/gate');

const GREEN = async () => ({ ran: true, ok: true, tail: '' });

/** Fake createAcceptance: requirements R1..Rn; `failing` = [{id, output}] returned by runAll; retired ones are skipped. */
function fakeAccept(ids = []) {
  const reqs = ids.map((id) => ({ id, quote: `quote ${id}`, code: `assert(${id})`, status: 'active', strikes: 0, reason: null }));
  const find = (id) => reqs.find((r) => r.id === id);
  const acc = {
    failing: [],
    runAll: async () => {
      const active = reqs.filter((r) => r.status === 'active');
      const failed = acc.failing
        .filter((f) => active.some((r) => r.id === f.id))
        .map((f) => ({ id: f.id, quote: find(f.id).quote, output: f.output == null ? 'boom' : f.output }));
      return { total: active.length, pass: active.length - failed.length, failed, retired: [] };
    },
    strike(id) {
      const r = find(id);
      if (!r) return 0;
      r.strikes += 1;
      return r.strikes;
    },
    retire(id, reason) {
      const r = find(id);
      if (!r) return;
      r.status = 'retired';
      r.reason = reason;
    },
    list: () => reqs.map((r) => ({ id: r.id, quote: r.quote, status: r.status, strikes: r.strikes, reason: r.reason })),
    script: (id) => (find(id) ? find(id).code : ''),
  };
  return acc;
}

/** Default dependencies: everything green, no limits, no behaviour check, nothing else. */
function deps(over = {}) {
  const calls = { hide: 0, restore: 0, arbiter: [], events: [] };
  const base = {
    s: {},
    task: { goal: 'add a feature' },
    accept: null,
    limitsOf: () => [],
    metricsOf: () => null,
    runVisible: GREEN,
    ownTests: () => [],
    hideFiles: async (paths) => {
      calls.hide += 1;
      return async () => {
        calls.restore += 1;
        return paths;
      };
    },
    behaviourDiffs: async () => [],
    arbiter: async (args) => {
      calls.arbiter.push(args);
      return { verdict: 'code_wrong', reason: 'code is wrong' };
    },
    emit: (e) => calls.events.push(e),
  };
  return { opts: { ...base, ...over }, calls };
}

test('green project and empty acceptance: accepted', async () => {
  const { opts } = deps({ accept: fakeAccept(['R1']) });
  const gate = createGate(opts);
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, true);
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(r.evaluation.ok, true);
  assert.deepStrictEqual(gate.lastEvaluation(), r.evaluation);
});

test('red project tests: returned with the tail of the output', async () => {
  const tail = 'x'.repeat(700) + 'TAILEND';
  const { opts } = deps({ runVisible: async () => ({ ran: true, ok: false, tail }) });
  const gate = createGate(opts);
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, false);
  assert.ok(r.text.includes('- project tests: FAILED\n  '));
  assert.ok(r.text.includes('TAILEND'));
  assert.ok(!r.text.includes('x'.repeat(601)));
  assert.strictEqual(gate.rounds(), 1);
});

test('red only with own test files: own file blamed, hideFiles and restore called', async () => {
  let hidden = false;
  const { opts, calls } = deps({
    runVisible: async () => ({ ran: true, ok: hidden, tail: 'red' }),
    ownTests: () => ['tests/own.test.js'],
    hideFiles: async (paths) => {
      calls.hide += 1;
      hidden = true;
      return async () => {
        calls.restore += 1;
        hidden = false;
        return []; // every file is back: nothing left hidden
      };
    },
  });
  const gate = createGate(opts);
  const ev = await gate.evaluate('report');
  assert.strictEqual(calls.hide, 1);
  assert.strictEqual(calls.restore, 1);
  assert.strictEqual(ev.visible.ok, true);
  assert.deepStrictEqual(ev.visible.ownBlamed, ['tests/own.test.js']);
  assert.strictEqual(ev.ok, false);
  const own = calls.events.find((e) => e.type === 'own-test');
  assert.deepStrictEqual(own, { type: 'own-test', paths: ['tests/own.test.js'], action: 'blamed' });
  const lines = gate.evaluationText(ev);
  assert.ok(lines.includes("- your own test file fails while the project's tests pass without it: tests/own.test.js. Fix it by the task text or delete it."));
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, false);
  assert.ok(r.text.includes('your own test file fails'));
});

test('restore runs even when the second run throws', async () => {
  let hidden = false;
  const { opts, calls } = deps({
    runVisible: async () => {
      if (hidden) throw new Error('runner died');
      return { ran: true, ok: false, tail: 'red' };
    },
    ownTests: () => ['tests/own.test.js'],
    hideFiles: async () => {
      hidden = true;
      return async () => {
        calls.restore += 1;
        hidden = false;
        return [];
      };
    },
  });
  const gate = createGate(opts);
  await assert.rejects(gate.evaluate('report'), /runner died/);
  assert.strictEqual(calls.restore, 1);
});

test('five failing requirement tests: three shown and "and 2 more"', async () => {
  const acc = fakeAccept(['R1', 'R2', 'R3', 'R4', 'R5']);
  acc.failing = ['R1', 'R2', 'R3', 'R4', 'R5'].map((id) => ({ id, output: `out ${id}` }));
  const { opts } = deps({ accept: acc });
  const gate = createGate(opts);
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, false);
  const reqLines = r.text.split('\n').filter((l) => l.startsWith('- requirement '));
  assert.strictEqual(reqLines.length, 3);
  assert.strictEqual(reqLines[0], '- requirement R1 "quote R1": its test fails: out R1');
  assert.ok(r.text.includes('(and 2 more failing requirement tests)'));
  assert.ok(r.text.includes('call ws_check'));
});

test('limit broken: line with the numbers; missing file: does not exist', async () => {
  const limits = [
    { id: 'R9', quote: 'q', path: 'src/a.js', metric: 'codeLines', max: 100 },
    { id: 'R8', quote: 'q', path: 'src/b.js', metric: 'bytes', max: 10 },
  ];
  const { opts } = deps({
    limitsOf: () => limits,
    metricsOf: (p) => (p === 'src/a.js' ? { lines: 200, codeLines: 150, bytes: 1 } : null),
  });
  const gate = createGate(opts);
  const ev = await gate.evaluate('report');
  assert.strictEqual(ev.ok, false);
  const text = gate.evaluationText(ev);
  assert.ok(text.includes('- limit R9: src/a.js has 150 code lines, the task allows at most 100'));
  assert.ok(text.includes('- limit R8: src/b.js does not exist'));
});

test('second strike: arbiter called, test_wrong retires the test and it is not in the text', async () => {
  const acc = fakeAccept(['R1', 'R2']);
  acc.failing = [{ id: 'R1' }, { id: 'R2' }];
  const { opts, calls } = deps({
    accept: acc,
    arbiter: async (args) => {
      calls.arbiter.push(args);
      if (args.id === 'R1') return { verdict: 'test_wrong', reason: 'test is off' };
      return { verdict: 'code_wrong', reason: 'real bug' };
    },
  });
  const gate = createGate(opts);
  const first = await gate.beforeReport();
  assert.strictEqual(first.accept, false);
  assert.strictEqual(calls.arbiter.length, 0);

  const second = await gate.beforeReport();
  assert.strictEqual(calls.arbiter.length, 2);
  assert.deepStrictEqual(calls.arbiter[0], { id: 'R1', quote: 'quote R1', code: 'assert(R1)', output: 'boom', reason: '' });
  assert.strictEqual(second.accept, false);
  assert.ok(!second.text.includes('requirement R1'));
  assert.ok(second.text.includes('requirement R2 "quote R2"'));
  assert.strictEqual(acc.list().find((x) => x.id === 'R1').status, 'retired');
  const dispEvents = calls.events.filter((e) => e.type === 'dispute');
  assert.strictEqual(dispEvents.length, 2);
  assert.strictEqual(dispEvents[0].by, 'auto');
});

test('only failing test is retired by a second strike: report accepted', async () => {
  const acc = fakeAccept(['R1']);
  acc.failing = [{ id: 'R1' }];
  const { opts, calls } = deps({
    accept: acc,
    arbiter: async (args) => {
      calls.arbiter.push(args);
      return { verdict: 'test_wrong', reason: 'off' };
    },
  });
  const gate = createGate(opts);
  await gate.beforeReport();
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, true);
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(calls.arbiter.length, 1);
});

test('dispute limit: after agentDisputeMax calls the arbiter is not called', async () => {
  const acc = fakeAccept(['R1', 'R2']);
  const { opts, calls } = deps({ accept: acc, s: { agentDisputeMax: 1 } });
  const gate = createGate(opts);
  const a = await gate.dispute('R1', 'reason a');
  assert.deepStrictEqual(a, { verdict: 'code_wrong', reason: 'code is wrong' });
  const b = await gate.dispute('R2', 'reason b');
  assert.deepStrictEqual(b, { verdict: 'code_wrong', reason: 'dispute limit reached' });
  assert.strictEqual(calls.arbiter.length, 1);
});

test('dispute of an unknown or retired requirement: no arbiter, no count', async () => {
  const acc = fakeAccept(['R1']);
  const { opts, calls } = deps({ accept: acc, s: { agentDisputeMax: 1 } });
  const gate = createGate(opts);
  assert.deepStrictEqual(await gate.dispute('R7', ''), { verdict: 'code_wrong', reason: 'unknown or retired requirement' });
  acc.retire('R1', 'gone');
  assert.deepStrictEqual(await gate.dispute('R1', ''), { verdict: 'code_wrong', reason: 'unknown or retired requirement' });
  assert.strictEqual(calls.arbiter.length, 0);
  // the count was not used: the one allowed dispute is still there
  const acc2 = fakeAccept(['R2']);
  const { opts: o2, calls: c2 } = deps({ accept: acc2, s: { agentDisputeMax: 1 } });
  const g2 = createGate(o2);
  await g2.dispute('R7', '');
  await g2.dispute('R2', 'x');
  assert.strictEqual(c2.arbiter.length, 1);
});

test('arbiter throws or gives a bad answer: code_wrong "arbiter failed"', async () => {
  const acc = fakeAccept(['R1']);
  const thrown = deps({
    accept: acc,
    arbiter: async () => {
      throw new Error('down');
    },
  });
  assert.deepStrictEqual(await createGate(thrown.opts).dispute('R1', ''), { verdict: 'code_wrong', reason: 'arbiter failed' });
  const bad = deps({ accept: fakeAccept(['R1']), arbiter: async () => ({ verdict: 'maybe', reason: 'hm' }) });
  assert.deepStrictEqual(await createGate(bad.opts).dispute('R1', ''), { verdict: 'code_wrong', reason: 'arbiter failed' });
  assert.strictEqual(acc.list()[0].status, 'active');
});

test('rounds exhausted: report goes through with problems listed', async () => {
  const acc = fakeAccept(['R1']);
  acc.failing = [{ id: 'R1' }];
  const { opts } = deps({ accept: acc, s: { agentGateRounds: 1 } });
  const gate = createGate(opts);
  const first = await gate.beforeReport();
  assert.strictEqual(first.accept, false);
  const second = await gate.beforeReport();
  assert.strictEqual(second.accept, true);
  assert.deepStrictEqual(second.problems, ['requirement R1 test fails: "quote R1"']);
  assert.strictEqual(second.evaluation.ok, false);
});

test('final: true passes at once with problems, no round used', async () => {
  const acc = fakeAccept(['R1']);
  acc.failing = [{ id: 'R1' }];
  const { opts } = deps({ accept: acc, runVisible: async () => ({ ran: true, ok: false, tail: 'bad' }) });
  const gate = createGate(opts);
  const r = await gate.beforeReport({ final: true });
  assert.strictEqual(r.accept, true);
  assert.deepStrictEqual(r.problems, ['the project tests fail', 'requirement R1 test fails: "quote R1"']);
  assert.strictEqual(gate.rounds(), 0);
});

test('compareScore: lexicographic, > 0 when the first is better', () => {
  assert.ok(compareScore([1, 2, 0], [1, 1, 0]) > 0);
  assert.ok(compareScore([0, 5, 0], [1, 0, 0]) < 0);
  assert.ok(compareScore([1, 1, -1], [1, 1, 0]) < 0);
  assert.strictEqual(compareScore([1, 1, 0], [1, 1, 0]), 0);
});

test('no test command and empty acceptance: accepted at once', async () => {
  const { opts } = deps({ runVisible: async () => ({ ran: false, ok: false, tail: '' }), accept: null });
  const gate = createGate(opts);
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, true);
  assert.strictEqual(r.evaluation.visible.ran, false);
  assert.deepStrictEqual(r.evaluation.accept, { total: 0, pass: 0, failed: [] });
});

test('behaviour diffs on a preserve task: lines in the text', async () => {
  const { opts } = deps({
    task: { goal: 'refactor the parser without changing behaviour' },
    behaviourDiffs: async () => [{ file: 'a.js', fn: 'parse', kind: 'call', args: [1, 2], old: 3, now: 4 }],
  });
  const gate = createGate(opts);
  const r = await gate.beforeReport();
  assert.strictEqual(r.accept, false);
  assert.ok(r.text.includes('- behaviour differs from the original code: parse(1, 2): was 3, now 4'));
});

test('behaviour check off when the task does not ask to keep behaviour', async () => {
  let called = 0;
  const { opts } = deps({
    behaviourDiffs: async () => {
      called += 1;
      return [{ fn: 'x', kind: 'call', args: [], old: 1, now: 2 }];
    },
  });
  const ev = await createGate(opts).evaluate('report');
  assert.strictEqual(called, 0);
  assert.deepStrictEqual(ev.behaviour, { ran: false, count: 0, diffs: [] });
});

test('behaviour call that throws: ran false, not a failure', async () => {
  const { opts } = deps({
    task: { goal: 'keep behaviour the same' },
    behaviourDiffs: async () => {
      throw new Error('nope');
    },
  });
  const ev = await createGate(opts).evaluate('report');
  assert.deepStrictEqual(ev.behaviour, { ran: false, count: 0, diffs: [] });
  assert.strictEqual(ev.ok, true);
});

test('events: gate on every evaluate; output in gate only with traceTurns', async () => {
  const acc = fakeAccept(['R1']);
  acc.failing = [{ id: 'R1', output: 'o'.repeat(500) }];
  const off = deps({ accept: acc });
  await createGate(off.opts).evaluate('report');
  const gateOff = off.calls.events.find((e) => e.type === 'gate');
  assert.strictEqual(gateOff.type, 'gate');
  assert.deepStrictEqual(gateOff.accept.failed, [{ id: 'R1', quote: 'quote R1' }]);
  assert.strictEqual(gateOff.ok, false);
  assert.deepStrictEqual(gateOff.visible, { ran: true, ok: true });
  assert.deepStrictEqual(gateOff.behaviour, { ran: false, count: 0 });

  const acc2 = fakeAccept(['R1']);
  acc2.failing = [{ id: 'R1', output: 'o'.repeat(500) }];
  const on = deps({ accept: acc2, s: { traceTurns: true } });
  await createGate(on.opts).evaluate('report');
  const gateOn = on.calls.events.find((e) => e.type === 'gate');
  assert.strictEqual(gateOn.accept.failed[0].output.length, 400);
});

test('events: dispute event with by; own-test event', async () => {
  const acc = fakeAccept(['R1']);
  const { opts, calls } = deps({ accept: acc });
  const gate = createGate(opts);
  await gate.dispute('R1', 'why', 'agent');
  const d = calls.events.find((e) => e.type === 'dispute');
  assert.deepStrictEqual(d, { type: 'dispute', id: 'R1', verdict: 'code_wrong', reason: 'code is wrong', by: 'agent' });
});

test('onEvaluate: called after each evaluation with the evaluation; a throwing hook does not break the gate', async () => {
  const seen = [];
  const gate = createGate({ s: {}, task: { goal: 'g' }, accept: null, limitsOf: () => [], metricsOf: () => null, runVisible: GREEN, ownTests: () => [], hideFiles: () => async () => {}, behaviourDiffs: async () => [], arbiter: async () => ({}), emit: () => {}, onEvaluate: (ev) => { seen.push(ev); throw new Error('hook'); } });
  const ev = await gate.evaluate('check');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0], ev);
  assert.strictEqual(gate.lastEvaluation(), ev);
});
