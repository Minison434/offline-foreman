const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaults } = require('../src/main/settings');
const { createEngine } = require('../src/main/engine');
const { workerReq, makeWorkerChat } = require('../src/main/workerchat');

const S = { workerReasoningBudget: 4096, maxAnswerTokens: 8000 };
const REQ = { model: 'llama:coder', messages: [{ role: 'user', content: 'x' }], think: true, options: {} };
const CODE = '```js\ncode\n```';

test('workerReq: thinking on and budget 4096 adds reasoningBudget and raises num_predict', () => {
  const r = workerReq(REQ, S);
  assert.strictEqual(r.reasoningBudget, 4096);
  assert.strictEqual(r.options.num_predict, 8000 + 4096);
  assert.strictEqual(REQ.reasoningBudget, undefined, 'req is not mutated');
  assert.strictEqual(REQ.options.num_predict, undefined);
});

test('workerReq: think false leaves the request as it is', () => {
  const req = { ...REQ, think: false };
  assert.strictEqual(workerReq(req, S), req);
});

test('workerReq: budget 0 leaves the request as it is', () => {
  assert.strictEqual(workerReq(REQ, { ...S, workerReasoningBudget: 0 }), REQ);
});

test('makeWorkerChat: empty answer cut at the limit is repeated once with thinking off, emits think-fallback', async () => {
  const calls = [];
  const events = [];
  const chat = async (req) => {
    calls.push(req);
    return calls.length === 1 ? { content: '', stats: { doneReason: 'length' } } : { content: CODE };
  };
  const workerChat = makeWorkerChat({ chat, emit: (e) => events.push(e), getLang: () => 'javascript' });
  const r = await workerChat(REQ, S, { onToken: () => {} });
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].think, false);
  assert.strictEqual(calls[1].reasoningBudget, 0);
  assert.strictEqual(calls[1].options.num_predict, undefined);
  assert.deepStrictEqual(events, [{ type: 'think-fallback' }]);
  assert.deepStrictEqual(r, { content: CODE });
});

test('makeWorkerChat: a normal answer with code is one call', async () => {
  const calls = [];
  const workerChat = makeWorkerChat({ chat: async (req) => (calls.push(req), { content: CODE, stats: { doneReason: 'stop' } }), emit: () => {}, getLang: () => 'javascript' });
  await workerChat(REQ, S);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].reasoningBudget, 4096);
});

test('makeWorkerChat: with think false an empty answer is one call', async () => {
  const calls = [];
  const workerChat = makeWorkerChat({ chat: async (req) => (calls.push(req), { content: '' }), emit: () => {}, getLang: () => 'javascript' });
  await workerChat({ ...REQ, think: false }, S);
  assert.strictEqual(calls.length, 1);
});

test('makeWorkerChat: errors of chat are thrown as they are', async () => {
  const err = new Error('boom');
  const workerChat = makeWorkerChat({ chat: async () => { throw err; }, emit: () => {}, getLang: () => 'javascript' });
  await assert.rejects(workerChat(REQ, S), (e) => e === err);
});

// ---- engine level (as in edge-engine.test.js) ----

const TASK = {
  title: 'add', role: 'coder', goal: 'add two numbers', inputs: [], constraints: [], acceptance: ['add(1,2) is 3'],
  output_format: 'code', language: 'javascript', tests: "const s=require('./solution');require('assert').strictEqual(s.add(1,2),3);", skill: '', reply_language: '', source: '',
};
const answer = (body) => ['MATRIX:', '- add(1,2) -> 3', '', '```javascript', body, '```'].join('\n');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wchat-'));

test('engine: a worker call with thinking gets reasoningBudget; candidate event has the new fields; a thrown candidate sets error', async () => {
  const seen = [];
  const events = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, coderCandidates: 2, edgeTests: false, workerThinking: true }),
    dataDir: tmp(),
    runTests: async () => ({ ok: true, output: '' }),
    chat: async (req, _s, opts) => {
      if (req.format) return { content: JSON.stringify({ verdict: 'ok', issues: [], tests: [] }) };
      seen.push({ think: req.think, reasoningBudget: req.reasoningBudget });
      const n = seen.length;
      if (n === 1) throw new Error('candidate exploded');
      const a = answer('exports.add = (a, b) => a + b;');
      opts?.onToken?.({ content: a, thinking: '' });
      return { content: a, thinking: 'hmm', stats: { doneReason: 'stop', evalTokens: 42 } };
    },
  });
  await eng.run(TASK, (e) => events.push(e));
  assert.ok(seen.some((x) => x.think === true && x.reasoningBudget === 4096), 'a worker call carries reasoningBudget 4096');
  const cands = events.filter((e) => e.type === 'candidate');
  assert.ok(cands.length >= 2);
  for (const c of cands) {
    for (const k of ['doneReason', 'evalTokens', 'thinkingChars', 'error']) assert.ok(k in c, `candidate has ${k}`);
  }
  assert.strictEqual(typeof cands[0].error, 'string');
  assert.ok(cands[0].error.length > 0);
  assert.strictEqual(cands[1].error, null);
  assert.strictEqual(cands[1].doneReason, 'stop');
  assert.strictEqual(cands[1].evalTokens, 42);
  assert.strictEqual(cands[1].thinkingChars, 3);
});
