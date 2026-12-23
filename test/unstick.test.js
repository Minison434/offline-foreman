// (unstick): a model that sends the same call again and again gets a hub break on the second repeat.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnstick, pruneRepeats, quiet, keyOf } = require('../src/main/unstick');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const C = (name, args = {}) => ({ name, args });
const OK = (result) => ({ ok: true, result });
const REFUSED = { ok: true, result: 'Not run: this exact call gave the same answer at steps 1 and 2 and no file was changed since.' };

test('the key is the same for the same call written another way, and differs for another call', () => {
  assert.strictEqual(keyOf([C('ws_read', { path: 'a.txt', max: 5 })]), keyOf([C('ws_read', { max: 5, path: 'a.txt' })]));
  assert.strictEqual(keyOf([C('ws_run', { command: 'npm   test' })]), keyOf([C('ws_run', { command: 'npm test' })]));
  assert.notStrictEqual(keyOf([C('ws_read', { path: 'a.txt' })]), keyOf([C('ws_read', { path: 'b.txt' })]));
});

test('quiet drops durations like repeatguard does', () => {
  assert.strictEqual(quiet('pass 3 in 120 ms'), quiet('pass 3 in 98 ms'));
  assert.notStrictEqual(quiet('pass 3'), quiet('pass 4'));
});

test('the second repeat of the same answer is stuck; level 2 at the third step; levels 2 and 3 give a temperature', () => {
  const u = createUnstick();
  const step = [C('ws_read', { path: 'a.txt' })];
  assert.strictEqual(u.turn(step, [OK('text of a.txt')]).stuck, false);
  assert.strictEqual(u.turn(step, [OK('text of a.txt')]).stuck, true);
  assert.strictEqual(u.next(), null, 'level 1 changes nothing');
  assert.strictEqual(u.turn(step, [REFUSED]).level, 2);
  const two = u.next();
  assert.strictEqual(two.level, 2);
  assert.strictEqual(two.temperature, 0.7);
  assert.strictEqual(two.think, false);
  assert.match(two.message, /text of a\.txt/);
  assert.match(two.message, /must be different/);
  assert.strictEqual(u.turn(step, [REFUSED]).level, 3);
  const three = u.next();
  assert.strictEqual(three.temperature, 1.0);
  assert.strictEqual(three.think, true);
});

test('a refusal does not count as the answer in the message: the last real answer is named', () => {
  const u = createUnstick();
  const step = [C('ws_read', { path: 'a.txt' })];
  u.turn(step, [OK('the real text')]);
  u.turn(step, [REFUSED]);
  u.turn(step, [REFUSED]);
  assert.match(u.next().message, /the real text/);
});

test('a step with news resets the level; an edit is never stuck; a long answer is cut to 600 signs', () => {
  const u = createUnstick();
  const step = [C('ws_read', { path: 'a.txt' })];
  u.turn(step, [OK('x')]);
  u.turn(step, [OK('x')]);
  u.turn(step, [OK('x')]);
  assert.ok(u.next());
  assert.strictEqual(u.turn([C('ws_read', { path: 'b.txt' })], [OK('new')]).level, 0);
  assert.strictEqual(u.next(), null);
  const e = createUnstick();
  const edit = [C('ws_write', { path: 'p.html', content: 'y' })];
  e.turn(edit, [{ ok: true, result: 'wrote', edit: { path: 'p.html' } }]);
  assert.strictEqual(e.turn(edit, [{ ok: true, result: 'wrote', edit: { path: 'p.html' } }]).stuck, false);
  const long = createUnstick();
  long.turn(step, [OK('z'.repeat(2000))]);
  long.turn(step, [OK('z'.repeat(2000))]);
  long.turn(step, [REFUSED]);
  assert.ok(long.next().message.length < 800);
});

test('wait commands are not counted: a sleep or a poll that repeats is not stuck', () => {
  const u = createUnstick();
  const poll = [C('ws_run', { command: 'sleep 5 && cat out.log' })];
  for (let i = 0; i < 5; i += 1) u.turn(poll, [OK('same')]);
  assert.strictEqual(u.next(), null);
});

test('the open plan item is named when given; reset clears the level', () => {
  const u = createUnstick();
  const step = [C('ws_read', { path: 'a.txt' })];
  u.turn(step, [OK('x')]);
  u.turn(step, [REFUSED]);
  u.turn(step, [REFUSED]);
  assert.match(u.next({ openItem: 'add the test' }).message, /add the test/);
  u.reset();
  assert.strictEqual(u.next(), null);
});

test('pruneRepeats keeps the first pair of the run, drops the others, leaves one unstick message and no split pairs', () => {
  const call = (path) => ({ function: { name: 'ws_read', arguments: { path } } });
  const pair = (path, answer) => [
    { role: 'assistant', content: '', tool_calls: [call(path)] },
    { role: 'tool', tool_name: 'ws_read', content: answer },
  ];
  const before = [{ role: 'user', content: 'task' }, ...pair('b.txt', 'b'), ...pair('a.txt', 'real'), ...pair('a.txt', 'Not run: 1'), ...pair('a.txt', 'Not run: 2')];
  const key = keyOf([C('ws_read', { path: 'a.txt' })]);
  const once = pruneRepeats(before, key, 'Unstick (hub): one');
  const label = (m) => (m.role === 'tool' ? m.content : m.tool_calls ? m.tool_calls[0].function.arguments.path : m.content);
  assert.deepStrictEqual(once.map(label), ['task', 'b.txt', 'b', 'a.txt', 'real', 'Unstick (hub): one']);
  const twice = pruneRepeats([...before, ...pair('a.txt', 'Not run: 3')], key, 'Unstick (hub): two');
  assert.strictEqual(twice.filter((m) => typeof m.content === 'string' && m.content.startsWith('Unstick (hub):')).length, 1);
  assert.strictEqual(twice.filter((m) => m.tool_calls).length, 2, 'the repeats are cut, the first call of the run stays with its answer');
  assert.strictEqual(twice.filter((m) => m.role === 'tool' && m.content === 'real').length, 1);
  for (let i = 0; i < twice.length; i += 1) {
    if (twice[i].tool_calls) assert.strictEqual(twice[i + 1].role, 'tool', 'each assistant call is followed by its answer');
  }
  assert.strictEqual(pruneRepeats(once, key, 'Unstick (hub): one').length, once.length, 'running it again changes nothing');
});

test('a refused call with a word like status in it is stuck; a hub remark after the run does not lose the message', () => {
  const u = createUnstick();
  const c = [C('ws_run', { command: 'node -e "count(status)"' })];
  for (let i = 0; i < 3; i += 1) u.turn(c, [{ ok: true, result: 'Not run: this exact call gave the same answer' }]);
  assert.strictEqual(u.next().level, 2);
  const h = [{ role: 'user', content: 'task' }, { role: 'user', content: 'remark' }];
  assert.deepStrictEqual(pruneRepeats(h, 'k', 'Unstick (hub): one').map((m) => m.content), ['task', 'remark', 'Unstick (hub): one']);
});

// --- the engine with a fake model: the same call while the temperature is low, a file when it is 0.7 or more ---

const TASK = { title: 'T', role: 'agent', goal: 'Write the page.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };

async function runStuck({ settings = {}, model }) {
  const requests = [];
  const runs = [];
  const events = [];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => true, lint: () => [], readText: () => '',
    tools: () => [],
    run: async (name, args) => {
      runs.push(name);
      if (name === 'ws_write') return { ok: true, result: `wrote ${args.path}`, edit: { path: args.path, created: true, id: 'e1', preview: '' } };
      return { ok: true, result: name === 'ws_read' ? `text of ${args.path}` : 'ok' };
    },
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: 'llama:main', agentFallbackModel: 'llama:main', llamaContextTokens: 131072, agentAudit: false, agentGate: false, agentMaxSteps: 20, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'unstick-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      if (!req.tools) return { content: 'Report: the page is written.' };
      requests.push({ messages: JSON.parse(JSON.stringify(req.messages)), temperature: req.options.temperature });
      return model(requests.length - 1, req.options.temperature, runs);
    },
  });
  await eng.run(TASK, (e) => events.push(e));
  return { requests, runs, events };
}

const toolCall = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });

test('engine: a stuck model gets the break, writes its file, and at most three repeats of the read happen', async () => {
  const r = await runStuck({
    model: (k, temp, runs) => {
      if (runs.includes('ws_write')) return { content: 'done' };
      return temp >= 0.7 ? toolCall('ws_write', { path: 'page.html', content: 'x' }) : toolCall('ws_read', { path: 'a.txt' });
    },
  });
  assert.ok(r.runs.includes('ws_write'), 'the file is written');
  assert.ok(r.runs.filter((x) => x === 'ws_read').length <= 3, `repeats: ${r.runs.filter((x) => x === 'ws_read').length}`);
  assert.ok(r.events.some((e) => e.type === 'unstick' && e.level === 2), 'an unstick event at level 2');
  assert.ok(r.requests.some((q) => q.temperature === 0.7), 'a request at temperature 0.7');
  assert.ok(r.requests.filter((q) => q.temperature === 0.1).length >= 1, 'the other requests keep 0.1');
  const last = r.requests[r.requests.length - 1].messages;
  const calls = last.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
  for (let i = 0; i < last.length; i += 1) {
    if (last[i].role === 'assistant' && last[i].tool_calls) {
      let n = 0;
      while (last[i + 1 + n] && last[i + 1 + n].role === 'tool') n += 1;
      assert.strictEqual(n, last[i].tool_calls.length, 'each assistant call has its answers');
    }
  }
  assert.ok(calls.length >= 1);
  assert.strictEqual(last.filter((m) => m.role === 'user' && String(m.content).startsWith('Unstick (hub):')).length <= 1, true, 'one unstick message at most');
});

test('engine: with agentUnstick false the old behaviour stays: no break, the temperature never rises', async () => {
  const r = await runStuck({
    settings: { agentUnstick: false },
    model: (k, temp) => (temp >= 0.7 ? toolCall('ws_write', { path: 'page.html', content: 'x' }) : toolCall('ws_read', { path: 'a.txt' })),
  });
  assert.ok(!r.requests.some((q) => q.temperature === 0.7));
  assert.ok(!r.events.some((e) => e.type === 'unstick'));
  assert.ok(!r.runs.includes('ws_write'));
});

test('engine: different calls are not touched; a sleep that repeats is not touched', async () => {
  let n = 0;
  const r = await runStuck({
    model: (k, temp, runs) => {
      if (runs.length >= 4) return { content: 'done' };
      n += 1;
      return toolCall('ws_read', { path: `f${n}.txt` });
    },
  });
  assert.ok(!r.events.some((e) => e.type === 'unstick'));
  assert.ok(r.requests.every((q) => q.temperature === 0.1));
  const s = await runStuck({
    model: (k, temp, runs) => (runs.length >= 4 ? { content: 'done' } : toolCall('ws_run', { command: 'sleep 3 && cat out.log' })),
  });
  assert.ok(!s.events.some((e) => e.type === 'unstick'));
});
