const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaults } = require('../src/main/settings');
const { findSecrets, redact } = require('../src/main/secrets');
const { acquire } = require('../src/main/lock');
const { validateTask, parseManagerReply, workerMessages } = require('../src/main/manager');
const { createEngine } = require('../src/main/engine');
const { chatStream } = require('../src/main/ollama');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));

const goodTask = {
  title: 'Parse dates',
  role: 'coder',
  goal: 'Write a function that parses 24.10.2026.',
  inputs: ['format dd.mm.yyyy'],
  constraints: ['Dart'],
  acceptance: ['returns DateTime'],
  output_format: 'code block',
  language: 'none',
  tests: '',
  skill: '',
  reply_language: '',
  source: '',
  subtasks: [],
  analysis: false,
};

test('secrets are found and hidden', () => {
  const text = 'key sk-abcdefghijklmnopqrstuvwxyz1234 and password: hunter22x, AKIAABCDEFGHIJKLMNOP';
  assert.deepStrictEqual(findSecrets(text).map((f) => f.type).sort(), ['AWS key', 'API key (sk-)', 'password or token assignment'].sort());
  assert.ok(!redact(text).includes('hunter22x'));
  assert.deepStrictEqual(findSecrets('Hello, the recipe needs 200 g of flour'), []);
});

test('lock: one at a time, stale lock is taken over', async () => {
  const file = path.join(tmp(), 'gpu.lock');
  const order = [];
  const releaseA = await acquire(file, { purpose: 'a' });
  const second = acquire(file, { purpose: 'b', pollMs: 20 }).then((rel) => {
    order.push('b');
    rel();
  });
  await new Promise((r) => setTimeout(r, 80));
  order.push('a-release');
  releaseA();
  await second;
  assert.deepStrictEqual(order, ['a-release', 'b']);
  // a lock of a dead process is taken over
  fs.writeFileSync(file, JSON.stringify({ token: 'x', pid: 99999999, since: Date.now(), ttlMin: 30 }));
  const rel = await acquire(file, { timeoutMs: 500, pollMs: 20 });
  rel();
  assert.ok(!fs.existsSync(file));
});

test('lock: waiting is cancelled and times out', async () => {
  const file = path.join(tmp(), 'gpu.lock');
  const rel = await acquire(file);
  await assert.rejects(acquire(file, { timeoutMs: 100, pollMs: 20 }), /timed out/);
  const ac = new AbortController();
  const p = acquire(file, { pollMs: 20, signal: ac.signal });
  ac.abort();
  await assert.rejects(p, /cancelled/);
  rel();
});

test('task validation and manager reply parsing', () => {
  assert.deepStrictEqual(validateTask(goodTask), goodTask);
  assert.strictEqual(validateTask({ ...goodTask, role: 'hacker' }), null);
  assert.strictEqual(validateTask({ ...goodTask, goal: '' }), null);
  assert.strictEqual(validateTask(null), null);

  const ok = parseManagerReply(JSON.stringify({ reply: 'ok', ready: true, task: goodTask }));
  assert.strictEqual(ok.ready, true);
  const notReady = parseManagerReply(JSON.stringify({ reply: 'which format?', ready: false, task: goodTask }));
  assert.deepStrictEqual(notReady, { reply: 'which format?', ready: false, task: null, more: false, suggestions: [], steps: [] });
  const broken = parseManagerReply('just words');
  assert.deepStrictEqual(broken, { reply: 'just words', ready: false, task: null, more: false, suggestions: [], steps: [] });
  const badTask = parseManagerReply(JSON.stringify({ reply: 'r', ready: true, task: { title: 'x' } }));
  assert.strictEqual(badTask.ready, false);
});

test('worker messages carry the whole task', () => {
  const m = workerMessages(goodTask);
  assert.strictEqual(m[0].role, 'system');
  assert.match(m[1].content, /GOAL: Write a function/);
  assert.match(m[1].content, /- Dart/);
  assert.match(m[1].content, /ACCEPTANCE CRITERIA/);
});

test('engine: a secret is blocked before it reaches a model', async () => {
  let called = false;
  const eng = createEngine({ getSettings: () => defaults(), dataDir: tmp(), chat: async () => { called = true; } });
  const r = await eng.send('my key sk-abcdefghijklmnopqrstuvwxyz1234');
  assert.strictEqual(r.blocked, true);
  assert.strictEqual(called, false);
});

test('engine: warn mode needs confirmation, then sends', async () => {
  const s = { ...defaults(), secretAction: 'warn' };
  const eng = createEngine({
    getSettings: () => s,
    dataDir: tmp(),
    chat: async () => ({ content: JSON.stringify({ reply: 'ok', ready: false, task: goodTask }) }),
  });
  const text = 'password: hunter22x';
  assert.deepStrictEqual((await eng.send(text)).blocked, false);
  assert.strictEqual((await eng.send(text, { force: true })).reply, 'ok');
});

test('engine: manager turn, history, long prompt, errors', async () => {
  const seen = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), maxPromptChars: 100, managerModel: 'gemma4:12b' }),
    dataDir: tmp(),
    chat: async (req) => {
      seen.push(req);
      return { content: JSON.stringify({ reply: 'done', ready: true, task: goodTask }) };
    },
  });
  const r = await eng.send('write a date parser');
  assert.strictEqual(r.ready, true);
  assert.strictEqual(seen[0].model, 'gemma4:12b');
  assert.ok(seen[0].format);
  await eng.send('and more');
  assert.strictEqual(seen[1].messages.length, 4); // system + 2 history + new
  assert.match((await eng.send('x'.repeat(101))).error, /longer than/);
  assert.match((await eng.send('  ')).error, /empty/);

  const failing = createEngine({ getSettings: () => defaults(), dataDir: tmp(), chat: async () => { throw new Error('boom'); } });
  assert.deepStrictEqual(await failing.send('hi'), { error: 'boom' });
});

test('engine: the worker for the role runs under the lock and streams', async () => {
  const events = [];
  const eng = createEngine({
    getSettings: () => defaults(),
    dataDir: tmp(),
    chat: async (req, _s, { onToken }) => {
      onToken({ content: 'he', thinking: '' });
      onToken({ content: 'llo', thinking: 'hm' });
      return { content: 'hello', thinking: 'hm', model: req.model };
    },
  });
  await eng.run(goodTask, (e) => events.push(e));
  assert.strictEqual(events.at(-1).type, 'done');
  assert.strictEqual(events.at(-1).model, defaults().coderModel);
  assert.strictEqual(events.filter((e) => e.type === 'token').length, 2);

  const bad = [];
  await eng.run({ title: 'x' }, (e) => bad.push(e));
  assert.strictEqual(bad[0].type, 'error');
});

test('chatStream reads a streamed answer and reports errors', async () => {
  const enc = new TextEncoder();
  const lines = [
    { message: { content: 'Hel', thinking: '' } },
    { message: { content: 'lo', thinking: 'x' } },
    { done: true, message: { content: '' } },
  ].map((o) => JSON.stringify(o) + '\n').join('');
  const mk = (text, ok = true, status = 200) => async () => ({
    ok,
    status,
    text: async () => text,
    body: new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(text.slice(0, 7)));
        c.enqueue(enc.encode(text.slice(7)));
        c.close();
      },
    }),
  });
  const pieces = [];
  const out = await chatStream({ model: 'm', messages: [] }, defaults(), { fetchFn: mk(lines), onToken: (p) => pieces.push(p) });
  assert.deepStrictEqual(out, { content: 'Hello', thinking: 'x' });
  assert.strictEqual(pieces.length, 2);
  await assert.rejects(chatStream({ model: 'm', messages: [] }, defaults(), { fetchFn: mk('{"error":"no model"}\n') }), /no model/);
  await assert.rejects(chatStream({ model: 'm', messages: [] }, defaults(), { fetchFn: mk('bad', false, 500) }), /HTTP 500/);
  await assert.rejects(chatStream({ model: 'm', messages: [] }, { ...defaults(), localOnly: true, allowedHosts: [] }, { fetchFn: mk('') }), /allowed hosts/);
});

test('engine reports board nodes in order for manager and worker', async () => {
  const nodes = [];
  const eng = createEngine({
    getSettings: () => defaults(),
    dataDir: tmp(),
    onNode: (n) => nodes.push(n),
    chat: async (req, _s, opts) => {
      if (req.format) return { content: JSON.stringify({ reply: 'ok', ready: true, task: goodTask }) };
      for (let i = 0; i < 10; i++) opts.onToken({ content: 'x', thinking: '' });
      return { content: 'xxxxxxxxxx', thinking: '' };
    },
  });
  await eng.send('write a parser');
  const m = nodes.filter((n) => n.id === 'manager').map((n) => n.state).filter(Boolean);
  assert.deepStrictEqual(m, ['queued', 'working', 'done']);

  await eng.run(goodTask, () => {});
  const w = nodes.filter((n) => n.id.startsWith('worker-'));
  assert.strictEqual(w[0].fresh, true);
  assert.strictEqual(w[0].parent, 'manager');
  assert.deepStrictEqual(w.map((n) => n.state).filter(Boolean), ['queued', 'working', 'done']);
  assert.strictEqual(w.at(-1).tokens, 10);
});

test('nvidia-smi output is parsed', () => {
  const { parseNvidia } = require('../src/main/sysinfo');
  assert.deepStrictEqual(parseNvidia('NVIDIA GeForce RTX 5070 Ti, 2636, 16303, 7\n'), {
    name: 'NVIDIA GeForce RTX 5070 Ti', usedMb: 2636, totalMb: 16303, utilPct: 7,
  });
  assert.strictEqual(parseNvidia(''), null);
  assert.strictEqual(parseNvidia('x, a, b, c'), null);
});
