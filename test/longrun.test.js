const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { shrinkOld, cutIndex, compactWith, tooLong, notesBlock, progressMark, testMark } = require('../src/main/longrun');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lr-'));
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });

test('old tool results are shortened, a cut never splits a tool call from its result', () => {
  const m = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
  for (let i = 0; i < 12; i++) m.push({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'ws_read', arguments: {} } }] }, { role: 'tool', content: 'x'.repeat(1000) });
  const s = shrinkOld(m, 8, 100);
  assert.ok(s[3].content.length < 200 && s[3].content.includes('обрезано'));
  assert.strictEqual(s.at(-1).content.length, 1000, 'the newest results stay whole');
  for (let keep = 2; keep < 12; keep++) {
    const cut = cutIndex(m, keep);
    assert.notStrictEqual(m[cut].role, 'tool', `keep ${keep}`);
  }
  const c = compactWith(m, 'SUMMARY', 6);
  assert.deepStrictEqual([c[0].role, c[1].role], ['system', 'user']);
  assert.match(c[2].content, /Progress so far[\s\S]*SUMMARY/);
  assert.ok(c.length < m.length);
});

test('a long old result keeps its head and tail with the count of cut characters', () => {
  const big = 'A'.repeat(3000) + 'B'.repeat(2000); // 5000 characters
  const m = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'tool', content: big }];
  for (let i = 0; i < 8; i++) m.push({ role: 'assistant', content: 'x' }, { role: 'tool', content: 'z'.repeat(5000) });
  const s = shrinkOld(m);
  const c = s[2].content;
  assert.ok(c.startsWith('A'.repeat(900)) && !c.includes('A'.repeat(901)), 'head is about 60% of 1500');
  assert.ok(c.endsWith('B'.repeat(600)) && !c.includes('B'.repeat(601)), 'tail is about 40% of 1500');
  assert.ok(c.includes('\n…обрезано 3500 симв.…\n'), 'the mark says how many characters were cut');
  assert.ok(c.length <= 1500 + 60);
  assert.strictEqual(s[2].role, 'tool');
  assert.strictEqual(shrinkOld([{ role: 'tool', content: 'short' }], 0, 1500)[0].content, 'short');
});

test('the newest 8 messages stay whole; shrinking is idempotent and the shrunk prefix is stable in batches', () => {
  const m = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
  for (let i = 0; i < 40; i++) m.push({ role: 'assistant', content: 'x' }, { role: 'tool', content: `r${i}-` + 'q'.repeat(3000) });
  const once = shrinkOld(m);
  assert.strictEqual(once.at(-1).content.length, m.at(-1).content.length, 'the newest result is whole');
  assert.deepStrictEqual(shrinkOld(once), once, 'a second pass changes nothing');
  // while the length grows from 26 to 31 messages the same results are cut, and their text does not change
  const shrunkIdx = (arr) => arr.map((x, i) => (x.content !== m[i].content ? i : -1)).filter((i) => i >= 0);
  const base = shrunkIdx(shrinkOld(m.slice(0, 26)));
  assert.ok(base.length > 0);
  for (let L = 27; L <= 31; L++) {
    const part = m.slice(0, L);
    const sh = shrinkOld(part);
    assert.deepStrictEqual(shrunkIdx(sh), base, `same cut set at length ${L}`);
    for (const i of base) assert.strictEqual(sh[i].content, shrinkOld(m.slice(0, 26))[i].content, `index ${i} unchanged at ${L}`);
  }
});

test('the emergency call uses batch 1: every old result is cut at once', () => {
  const m = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
  for (let i = 0; i < 4; i++) m.push({ role: 'assistant', content: 'x' }, { role: 'tool', content: 'w'.repeat(3000) });
  const s = shrinkOld(m, 2, 600, 1);
  assert.ok(s[3].content.length <= 660 && s[3].content.includes('обрезано'));
  assert.ok(s[5].content.length <= 660 && s[5].content.includes('обрезано'));
  assert.strictEqual(s.at(-1).content.length, 3000);
});

test('notes block keeps the newest lines; marks change with progress', () => {
  assert.strictEqual(notesBlock([]), '');
  const long = Array.from({ length: 200 }, (_, i) => `note number ${i}`);
  const b = notesBlock(long, 500);
  assert.match(b, /note number 199/);
  assert.doesNotMatch(b, /note number 1\b/);
  assert.notStrictEqual(progressMark({ edits: 1 }), progressMark({ edits: 2 }));
  assert.ok(tooLong([{ role: 'user', content: 'x'.repeat(10000) }], 2048));
});

function agent(script, settings = {}, runResult = () => ({ ok: true, result: 'ok' })) {
  const reqs = [];
  const ws = { enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], run: async (name, args) => runResult(name, args) };
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'main-model', agentFallbackModel: 'second-model', ...settings }),
    dataDir: tmp(),
    chat: async (req) => { reqs.push(req); return typeof script === 'function' ? script(req, i++) : script[Math.min(i++, script.length - 1)]; },
  });
  const events = [];
  const task = { title: 'Long', role: 'agent', goal: 'work', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
  return { run: () => eng.run(task, (e) => events.push(e)), reqs, events };
}

test('a note is kept and shown at every later step', async () => {
  const a = agent([call('ws_note', { text: 'the bug is in pricing.js' }), { content: 'done' }]);
  await a.run();
  const later = a.reqs.filter((r) => r.tools).at(-1);
  assert.doesNotMatch(later.messages[0].content, /WORKING NOTES/, 'the system message is not changed');
  assert.match(later.messages.at(-1).content, /YOUR WORKING NOTES[\s\S]*the bug is in pricing\.js/, 'the notes are the last message');
  assert.strictEqual(later.messages.at(-1).role, 'user');
  assert.strictEqual(later.options.num_predict, 6000);
});

test('a run that makes no progress reflects, switches to the second model, then stops with a report', async () => {
  const a = agent(() => call('ws_read', { path: 'a.js' }), { agentMaxSteps: 200 });
  await a.run();
  const models = a.reqs.filter((r) => r.tools).map((r) => r.model);
  assert.ok(models.includes('second-model'), 'the second model was used');
  assert.ok(a.reqs.some((r) => r.messages.some((m) => /no progress for ten steps/.test(String(m.content)))));
  const done = a.events.at(-1);
  assert.strictEqual(done.type, 'done');
  assert.ok(done.problems.includes('no progress'));
  assert.ok(a.reqs.filter((r) => r.tools).length < 60, 'it does not run forever');
});

test('progress keeps a run alive past the old step limit; the step budget of the settings stops it', async () => {
  let n = 0;
  const live = agent(() => (n++ < 45 ? call('ws_read', { path: `f${n}.js` }) : { content: 'finished' }), { agentMaxSteps: 100 });
  await live.run();
  assert.strictEqual(live.events.at(-1).content, 'finished');
  let m = 0;
  const capped = agent(() => call('ws_read', { path: `g${m++}.js` }), { agentMaxSteps: 12 });
  await capped.run();
  assert.match(capped.events.at(-1).content, /step budget/);
});

test('when the conversation fills the context it is condensed and the work goes on', async () => {
  const big = 'line of output\n'.repeat(600);
  let n = 0;
  const a = agent((req) => {
    if (!req.tools) return { content: 'SUMMARY: read a1..a9, nothing changed yet' }; // the condensing call
    return n++ < 14 ? call('ws_read', { path: `a${n}.js` }) : { content: 'all done' };
  }, { contextTokens: 8192 }, () => ({ ok: true, result: big }));
  await a.run();
  assert.ok(a.reqs.some((r) => !r.tools && /condense/.test(r.messages[0].content)), 'a condensing call was made');
  const after = a.reqs.filter((r) => r.tools).at(-1);
  assert.ok(after.messages.some((m) => /Progress so far[\s\S]*SUMMARY/.test(String(m.content))));
  assert.strictEqual(a.events.at(-1).content, 'all done');
});

test('testMark: the pass and fail counts, no milliseconds; empty before any run', () => {
  assert.strictEqual(testMark(null), '');
  const a = testMark({ ok: true, result: '# tests 4\n# pass 3\n# fail 1\nduration_ms 12.5' });
  const b = testMark({ ok: true, result: '# tests 4\n# pass 3\n# fail 1\nduration_ms 98.1' });
  assert.strictEqual(a, b);
  assert.strictEqual(a, 'true:3:1');
  assert.strictEqual(testMark({ ok: false, result: '5 passing\n2 failing' }), 'false:5:2');
  assert.strictEqual(testMark({ ok: false, result: 'boom' }), 'false:0:0');
  assert.notStrictEqual(testMark({ ok: true, result: '# pass 3 # fail 0' }), testMark({ ok: true, result: '# pass 4 # fail 0' }));
});

test('testMark reads the spec reporter lines (ℹ pass N / ℹ fail N), with or without ANSI colour', () => {
  const specA = 'ℹ tests 4\nℹ suites 0\nℹ pass 3\nℹ fail 1\nℹ duration_ms 12.5';
  const specB = 'ℹ tests 4\nℹ suites 0\nℹ pass 4\nℹ fail 0\nℹ duration_ms 98.1';
  assert.strictEqual(testMark({ ok: false, result: specA }), 'false:3:1');
  assert.strictEqual(testMark({ ok: true, result: specB }), 'true:4:0');
  assert.notStrictEqual(testMark({ ok: true, result: specA }), testMark({ ok: true, result: specB }));
  const coloured = '\x1b[34mℹ\x1b[39m \x1b[32mpass\x1b[39m 3\n\x1b[34mℹ\x1b[39m \x1b[31mfail\x1b[39m 1\n';
  assert.strictEqual(testMark({ ok: false, result: coloured }), 'false:3:1');
});
