const test = require('node:test');
const assert = require('node:assert');
const { defaults } = require('../src/main/settings');
const { warm, unload, kill, isLoaded } = require('../src/main/agents');
const { createEngine } = require('../src/main/engine');

/** Fake Ollama: records calls, [loadedRef] says what /api/ps returns. */
function fakeOllama({ unloadWorks = true } = {}) {
  const state = { loaded: new Set(), calls: [] };
  const fetchFn = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    state.calls.push({ path, body });
    const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
    if (path === '/api/ps') return json({ models: [...state.loaded].map((name) => ({ name })) });
    if (path === '/api/show') return json({ modelfile: '# x\nFROM D:\m\blobs\sha256-abc\n' });
    if (path === '/api/generate') {
      if (body.keep_alive === 0) {
        if (unloadWorks) state.loaded.delete(body.model);
      } else state.loaded.add(body.model);
      return json({ done: true });
    }
    throw new Error(`unexpected ${path}`);
  };
  return { state, fetchFn };
}

test('warm loads with the hub context size and keep-alive', async () => {
  const f = fakeOllama();
  const s = { ...defaults(), contextTokens: 4096, keepAlive: '2h' };
  const r = await warm('gemma4:12b', s, { fetchFn: f.fetchFn });
  assert.ok(r.ok);
  const call = f.state.calls.find((c) => c.path === '/api/generate');
  assert.strictEqual(call.body.keep_alive, '2h');
  assert.strictEqual(call.body.options.num_ctx, 4096);
  assert.ok(await isLoaded('gemma4:12b', s, f.fetchFn));
});

test('warm reports an unreachable server', async () => {
  const r = await warm('x', defaults(), { fetchFn: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepStrictEqual([r.ok, /ECONNREFUSED/.test(r.error)], [false, true]);
});

test('warm refuses a non-local server (policy)', async () => {
  const prev = process.env.OLLAMA_URL;
  const r = await warm('x', { ...defaults(), allowedHosts: [] }, { fetchFn: async () => ({}) });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /blocked/);
  if (prev) process.env.OLLAMA_URL = prev;
});

test('kill: polite unload works, no process is touched', async () => {
  const f = fakeOllama();
  f.state.loaded.add('m');
  let ended = 0;
  const r = await kill('m', defaults(), { fetchFn: f.fetchFn, stopRunner: async () => { ended += 1; }, wait: async () => {} });
  assert.deepStrictEqual([r.ok, r.method, ended], [true, 'unload', 0]);
});

test('kill: a stuck model gets its runner ended when hardKill is on', async () => {
  const f = fakeOllama({ unloadWorks: false });
  f.state.loaded.add('m');
  let blob = null;
  const r = await kill('m', defaults(), {
    fetchFn: f.fetchFn,
    graceMs: 20,
    wait: async () => {},
    stopRunner: async (b) => { blob = b; f.state.loaded.delete('m'); return 1; },
  });
  assert.deepStrictEqual([r.ok, r.method, blob], [true, 'hard', 'D:\m\blobs\sha256-abc']);
});

test('kill: hardKill off leaves a stuck model and says so', async () => {
  const f = fakeOllama({ unloadWorks: false });
  f.state.loaded.add('m');
  const r = await kill('m', { ...defaults(), hardKill: false }, { fetchFn: f.fetchFn, graceMs: 20, wait: async () => {}, stopRunner: async () => { throw new Error('must not run'); } });
  assert.deepStrictEqual([r.ok, r.loaded], [false, true]);
});

test('kill: a model that is not loaded is a no-op', async () => {
  const f = fakeOllama();
  const r = await kill('m', defaults(), { fetchFn: f.fetchFn });
  assert.strictEqual(r.method, 'not-loaded');
  assert.ok(!f.state.calls.some((c) => c.path === '/api/generate'));
});

test('engine: abortModel cancels the running request and reports the kill', async () => {
  const events = [];
  const chat = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const e = createEngine({ getSettings: () => ({ ...defaults(), gpuLock: false }), dataDir: require('os').tmpdir(), chat });
  const task = { title: 't', role: 'coder', goal: 'g', inputs: [], constraints: [], acceptance: [], output_format: 'code' };
  const done = e.run(task, (ev) => events.push(ev));
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(e.abortModel(defaults().coderModel), 1);
  await done;
  assert.strictEqual(events.at(-1).message, 'stopped with the Kill button');
  assert.strictEqual(e.abortModel(defaults().coderModel), 0);
});
