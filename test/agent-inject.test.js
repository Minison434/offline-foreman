const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const task = (goal) => ({ title: 'T', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });
const call = (name, args = {}) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const MARK = '[Пользователь дописал во время работы]: x';
const countIn = (msgs, text) => msgs.filter((m) => m.content === text).length;

function engineWith(script, seen, events, onStep = () => {}) {
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => false, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async () => ({ ok: true, result: 'ok' }),
  };
  let i = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ainj-')),
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      seen.push(req.messages);
      const step = i++;
      onStep(step, eng);
      return script[Math.min(step, script.length - 1)];
    },
  });
  return eng;
}

test('a line added before the run reaches the agent at step 1', async () => {
  const seen = [];
  const eng = engineWith([{ content: 'Done.' }], seen, []);
  assert.deepStrictEqual(eng.inject('x'), { ok: true });
  await eng.run(task('Where is it?'), () => {});
  assert.strictEqual(countIn(seen[0], MARK), 1);
});

test('a line added during a step reaches the next step once', async () => {
  const seen = [];
  const events = [];
  const eng = engineWith([call('ws_read', { path: 'a.js' }), call('ws_read', { path: 'a.js' }), { content: 'Done.' }], seen, events, (step, e) => {
    if (step === 0) e.inject('x');
  });
  await eng.run(task('Where is it?'), (ev) => events.push(ev));
  assert.ok(seen.length >= 3);
  assert.strictEqual(countIn(seen[0], MARK), 0);
  assert.strictEqual(countIn(seen[1], MARK), 1);
  assert.strictEqual(countIn(seen[2], MARK), 1);
  assert.strictEqual(events.filter((e) => e.type === 'inject').length, 1);
});

test('an empty line is ignored', async () => {
  const seen = [];
  const eng = engineWith([{ content: 'Done.' }], seen, []);
  assert.deepStrictEqual(eng.inject('   '), { ok: false });
  assert.deepStrictEqual(eng.inject(undefined), { ok: false });
  await eng.run(task('Where is it?'), () => {});
  assert.ok(seen.every((m) => m.every((x) => !String(x.content).includes('дописал'))));
});
