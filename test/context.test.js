const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { estimateTokens, pickContext, nextContext, wasTruncated } = require('../src/main/context');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { chatStream } = require('../src/main/ollama');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-'));
const task = { title: 't', role: 'general', goal: 'g', inputs: [], constraints: [], acceptance: [], output_format: 'x', language: 'none', tests: '', skill: '', reply_language: '' };

test('estimate over-counts rather than under-counts, Cyrillic costs more', () => {
  const en = estimateTokens([{ role: 'user', content: 'a'.repeat(3200) }]);
  const ru = estimateTokens([{ role: 'user', content: 'я'.repeat(3200) }]);
  assert.ok(en >= 1000 && ru > en);
});

test('pickContext chooses the smallest window that fits, honours floor and maximum', () => {
  assert.deepStrictEqual(pickContext(3000, 50000, 8192), { ok: true, ctx: 8192 });
  assert.deepStrictEqual(pickContext(9000, 50000, 8192), { ok: true, ctx: 16384 });
  assert.deepStrictEqual(pickContext(40000, 50000, 8192), { ok: true, ctx: 50000 }); // the maximum itself is a size
  assert.strictEqual(pickContext(60000, 50000, 8192).ok, false);
  assert.deepStrictEqual(pickContext(500, 4096, 8192), { ok: true, ctx: 4096 }); // floor never above the maximum
  assert.strictEqual(nextContext(8192, 50000, 8192), 16384);
  assert.strictEqual(nextContext(50000, 50000, 8192), null);
});

test('a window that was too small is recognised from the run statistics', () => {
  assert.strictEqual(wasTruncated({ promptTokens: 8190, evalTokens: 50, doneReason: 'stop' }, 8192, 2000), true); // prompt filled the window
  assert.strictEqual(wasTruncated({ promptTokens: 900, evalTokens: 300, doneReason: 'length' }, 8192, 2000), true); // ran out before its own cap
  assert.strictEqual(wasTruncated({ promptTokens: 900, evalTokens: 2000, doneReason: 'length' }, 8192, 2000), false); // hit its own cap: not a context problem
  assert.strictEqual(wasTruncated({ promptTokens: 900, evalTokens: 300, doneReason: 'stop' }, 8192, 2000), false);
  assert.strictEqual(wasTruncated(undefined, 8192, 2000), false);
});

function engineWith(settings, replies) {
  const seen = [];
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, reviewEnabled: false, allowTestRun: false, contextTokens: 50000, generalModel: 'gemma4:12b', ...settings }),
    dataDir: tmp(),
    chat: async (req, _s, opts) => {
      seen.push(req.options.num_ctx);
      const r = replies[Math.min(seen.length - 1, replies.length - 1)];
      return typeof r === 'function' ? r(req) : r;
    },
  });
  return { eng, seen, events };
}

test('engine: a small request gets the floor window, a long one a bigger window', async () => {
  const a = engineWith({}, [{ content: 'ok' }]);
  await a.eng.run(task, () => {});
  assert.strictEqual(a.seen[0], 8192);
  const b = engineWith({}, [{ content: 'ok' }]);
  await b.eng.run({ ...task, inputs: Array(20).fill('x'.repeat(2000)) }, (e) => b.events.push(e));
  assert.ok(b.seen[0] > 8192 && b.seen[0] <= 50000, `window ${b.seen[0]}`);
});

test('engine: the window never shrinks while the app runs, so no needless reload', async () => {
  // reviewerModel pinned to the executor's model: otherwise the critic call (another model) gets its own window entry in seen.
  const { eng, seen } = engineWith({ reviewerModel: 'gemma4:12b' }, [{ content: 'ok' }]);
  await eng.run({ ...task, inputs: Array(20).fill('x'.repeat(2000)) }, () => {});
  await eng.run(task, () => {});
  assert.ok(seen[1] >= seen[0]);
});

test('engine: a request that cannot fit the largest window is refused, not cut', async () => {
  const { eng } = engineWith({ contextTokens: 8192, maxFixAttempts: 1 }, [{ content: 'ok' }]);
  const events = [];
  await eng.run({ ...task, inputs: Array(30).fill('x'.repeat(2000)) }, (e) => events.push(e));
  assert.strictEqual(events.at(-1).type, 'error');
  assert.match(events.at(-1).message, /needs about \d+ tokens of context/);
});

test('engine: when the model says the window was too small the request is repeated with a bigger one', async () => {
  const events = [];
  const replies = [{ content: 'cut', stats: { promptTokens: 8190, evalTokens: 5, doneReason: 'stop' } }, { content: 'whole answer', stats: { promptTokens: 8190, evalTokens: 50, doneReason: 'stop' } }];
  const { eng, seen } = engineWith({ contextTokens: 50000 }, [(req) => replies[0], (req) => ({ content: 'whole answer', stats: { promptTokens: 700, evalTokens: 50, doneReason: 'stop' } })]);
  await eng.run(task, (e) => events.push(e));
  assert.deepStrictEqual(seen.slice(0, 2), [8192, 16384]);
  assert.ok(events.some((e) => e.type === 'restart'));
  assert.strictEqual(events.at(-1).content, 'whole answer');
});

test('engine: adaptive off always uses the largest window', async () => {
  const { eng, seen } = engineWith({ adaptiveContext: false, contextTokens: 24000 }, [{ content: 'ok' }]);
  await eng.run(task, () => {});
  assert.strictEqual(seen[0], 24000);
});

test('chatStream returns the run statistics from the final chunk', async () => {
  const enc = new TextEncoder();
  const lines = [{ message: { content: 'Hi' } }, { done: true, done_reason: 'stop', prompt_eval_count: 12, eval_count: 3, message: { content: '' } }].map((o) => JSON.stringify(o) + '\n').join('');
  const fetchFn = async () => ({ ok: true, status: 200, text: async () => '', body: new ReadableStream({ start(c) { c.enqueue(enc.encode(lines)); c.close(); } }) });
  const out = await chatStream({ model: 'm', messages: [] }, defaults(), { fetchFn });
  assert.deepStrictEqual(out.stats, { promptTokens: 12, evalTokens: 3, doneReason: 'stop' });
});
