const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cloud = require('../src/main/cloud');
const { chatStream } = require('../src/main/ollama');
const { defaults, normalize } = require('../src/main/settings');
const { createEngine, samplingOf } = require('../src/main/engine');

const sse = (...objs) => new Response(objs.map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });
const llamaOn = () => ({ ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080/v1' });
const SET = { workerTemperature: 0.4, workerTopP: 0.9, workerTopK: 40 };

// ---- settings ----

test('settings: worker defaults are 0.6/0.95/20, thinking on; agent sampling is unset by default; all clamped to their ranges', () => {
  const d = defaults();
  assert.strictEqual(d.workerThinking, true);
  assert.strictEqual(d.workerTemperature, 0.6);
  assert.strictEqual(d.workerTopP, 0.95);
  assert.strictEqual(d.workerTopK, 20);
  assert.strictEqual(d.agentTemperature, null);
  assert.strictEqual(d.agentTopP, null);
  assert.strictEqual(d.agentTopK, null);
  assert.strictEqual(normalize({ workerThinking: false }).values.workerThinking, false);
  assert.strictEqual(normalize({}).values.workerThinking, true);
  assert.strictEqual(normalize({ agentTemperature: 0.3, agentTopP: 2, agentTopK: -5 }).values.agentTopP, 1);
  assert.strictEqual(normalize({ agentTopK: -5 }).values.agentTopK, 0);
  const v = normalize({ workerTemperature: 0.7, workerTopP: 0.95, workerTopK: 40 }).values;
  assert.strictEqual(v.workerTemperature, 0.7);
  assert.strictEqual(v.workerTopP, 0.95);
  assert.strictEqual(v.workerTopK, 40);
  assert.strictEqual(normalize({ workerTemperature: 9, workerTopP: -1, workerTopK: 999 }).values.workerTopK, 200);
  assert.strictEqual(normalize({ workerTemperature: 9 }).values.workerTemperature, 2);
  assert.strictEqual(normalize({ workerTopP: -1 }).values.workerTopP, 0);
  assert.strictEqual(normalize({ workerTopK: null }).values.workerTopK, null);
  assert.strictEqual(normalize({ workerTemperature: '' }).values.workerTemperature, null);
});

// ---- samplingOf ----

test('samplingOf: worker kind by default gives 0.6/0.95/20; set values give only those keys', () => {
  assert.deepStrictEqual(samplingOf(defaults(), 'llama:m'), { temperature: 0.6, top_p: 0.95, top_k: 20 });
  assert.deepStrictEqual(samplingOf({ ...defaults(), workerTemperature: null, workerTopP: null, workerTopK: null }, 'llama:m'), {});
  assert.deepStrictEqual(samplingOf({ ...defaults(), workerTemperature: 0.4, workerTopK: null }, 'llama:m'), { temperature: 0.4, top_p: 0.95 });
  assert.deepStrictEqual(samplingOf({ ...defaults(), ...SET }, 'llama:m'), { temperature: 0.4, top_p: 0.9, top_k: 40 });
});

test('samplingOf: agent kind is {} by default and reads agent* when set', () => {
  assert.deepStrictEqual(samplingOf(defaults(), 'llama:m', 'agent'), {});
  assert.deepStrictEqual(samplingOf({ ...defaults(), agentTemperature: 0.3, agentTopP: 0.8, agentTopK: 10 }, 'llama:m', 'agent'), { temperature: 0.3, top_p: 0.8, top_k: 10 });
  assert.deepStrictEqual(samplingOf({ ...defaults(), agentTopK: 10 }, 'llama:m', 'worker'), { temperature: 0.6, top_p: 0.95, top_k: 20 });
  assert.deepStrictEqual(samplingOf({ ...defaults(), agentTemperature: 0.3 }, 'qwen3:8b', 'agent'), {});
});

test('samplingOf: ollama and cloud models always get {}', () => {
  assert.deepStrictEqual(samplingOf({ ...defaults(), ...SET }, 'qwen3:8b'), {});
  assert.deepStrictEqual(samplingOf({ ...defaults(), ...SET }, 'cloud:gpt-x'), {});
});

// ---- body of the llama request ----

test('llama request with think:true sends enable_thinking true, top_p and top_k from options', async () => {
  let body = null;
  const fetchFn = async (_u, init) => { body = JSON.parse(init.body); return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }); };
  await chatStream({ model: 'llama:m1', messages: [{ role: 'user', content: 'hi' }], think: true, options: { num_predict: 50, temperature: 0.4, top_p: 0.9, top_k: 40 } }, llamaOn(), { fetchFn });
  assert.deepStrictEqual(body.chat_template_kwargs, { enable_thinking: true });
  assert.strictEqual(body.top_p, 0.9);
  assert.strictEqual(body.top_k, 40);
  assert.strictEqual(body.temperature, 0.4);
  assert.strictEqual(body.max_tokens, 50);
});

test('llama request with think:false sends enable_thinking false and no top_p/top_k when not given', async () => {
  let body = null;
  const fetchFn = async (_u, init) => { body = JSON.parse(init.body); return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }); };
  await chatStream({ model: 'llama:m1', messages: [{ role: 'user', content: 'hi' }], think: false, options: { num_predict: 50 } }, llamaOn(), { fetchFn });
  assert.deepStrictEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.ok(!('top_p' in body));
  assert.ok(!('top_k' in body));
});

test('cloud request: top_p is sent, top_k is not', async () => {
  let body = null;
  const fetchFn = async (_u, init) => { body = JSON.parse(init.body); return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }); };
  await cloud.openAiChat({ name: 'gpt-x', base: 'https://api.example.com/v1', key: 'k', scan: false, label: 'cloud', messages: [{ role: 'user', content: 'hi' }], think: true, options: { num_predict: 20, top_p: 0.8, top_k: 40 } }, { ...defaults(), requestTimeoutMin: 1 }, { fetchFn });
  assert.strictEqual(body.top_p, 0.8);
  assert.ok(!('top_k' in body));
  assert.ok(!('chat_template_kwargs' in body));
});

// ---- engine: where the override lands ----

const TASK = {
  title: 'add', role: 'coder', goal: 'add two numbers', inputs: [], constraints: [], acceptance: ['add(1,2) is 3'],
  output_format: 'code', language: 'javascript', tests: "const s=require('./solution');require('assert').strictEqual(s.add(1,2),3);", skill: '', reply_language: '', source: '',
};
const GOOD_SELF = "const assert = require('node:assert');\nconst s = require('./solution');\nassert.strictEqual(s.add(1, 2), 3);";
const answer = (body) => ['MATRIX:', '- add(1,2) -> 3', '', '```javascript', body, '```', '', '```javascript selftest', GOOD_SELF, '```'].join('\n');

async function runWith(settings) {
  const seen = { worker: [], reviewer: [] };
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, allowTestRun: true, edgeTests: false, coderCandidates: 1, ...settings }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'samp-')),
    runTests: async () => ({ ok: true, output: '' }),
    chat: async (req, _s, opts) => {
      if (req.format) {
        seen.reviewer.push(req);
        return { content: JSON.stringify({ verdict: 'ok', issues: [] }) };
      }
      seen.worker.push(req);
      opts?.onToken?.({ content: answer('exports.add = (a, b) => a + b;'), thinking: '' });
      return { content: answer('exports.add = (a, b) => a + b;'), thinking: '' };
    },
  });
  await eng.run(TASK, () => {});
  return seen;
}

test('engine: a llama coder gets the set sampling values; unset values change nothing', async () => {
  const on = await runWith({ coderModel: 'llama:coder', ...SET });
  assert.ok(on.worker.length > 0);
  for (const req of on.worker) {
    assert.strictEqual(req.options.temperature, 0.4);
    assert.strictEqual(req.options.top_p, 0.9);
    assert.strictEqual(req.options.top_k, 40);
  }
  const off = await runWith({ coderModel: 'llama:coder', workerTopP: null, workerTopK: null, workerTemperature: null });
  for (const req of off.worker) {
    assert.ok(!('top_p' in req.options));
    assert.ok(!('top_k' in req.options));
  }
});

test('engine: an Ollama coder ignores the sampling settings', async () => {
  const seen = await runWith({ coderModel: 'qwen3:8b', ...SET });
  for (const req of seen.worker) {
    assert.ok(!('top_p' in req.options));
    assert.ok(!('top_k' in req.options));
  }
});

test('engine: the reviewer never gets the sampling override', async () => {
  const seen = await runWith({ coderModel: 'llama:coder', reviewerModel: 'llama:rev', ...SET });
  assert.ok(seen.reviewer.length > 0);
  for (const req of seen.reviewer) {
    assert.ok(!('top_p' in req.options));
    assert.ok(!('top_k' in req.options));
    assert.strictEqual(req.options.temperature, 0);
  }
});

test('engine: workerThinking on passes think:true to every worker call; off passes false', async () => {
  const on = await runWith({ coderModel: 'llama:coder', workerThinking: true });
  assert.ok(on.worker.length > 0);
  assert.ok(on.worker.every((req) => req.think === true));
  const off = await runWith({ coderModel: 'llama:coder', workerThinking: false });
  assert.ok(off.worker.every((req) => req.think === false));
});
