// ctxFor stays synchronous: an explicit llamaContextTokens wins, else the window the llama.cpp server reported (primeCtx).
const test = require('node:test');
const assert = require('node:assert');
const { ctxFor, primeCtx, _resetCtxCache } = require('../src/main/ctxfor');
const { defaults, normalize } = require('../src/main/settings');

const base = { ...defaults(), contextTokens: 4096, llamaServerUrl: 'http://127.0.0.1:18080/v1' };
const propsAt = (n) => async (url) => {
  if (url.endsWith('/props')) return { default_generation_settings: { n_ctx: n } };
  throw new Error('fetch failed');
};

test('an explicit llamaContextTokens overrides the server, even after priming', async () => {
  _resetCtxCache();
  const s = { ...base, llamaContextTokens: 65536 };
  await primeCtx('llama:cx-a', s, { get: propsAt(32768) });
  assert.strictEqual(ctxFor('llama:cx-a', s), 65536);
});

test('without the setting: before priming 32768, after priming the server value', async () => {
  _resetCtxCache();
  const s = { ...base, llamaContextTokens: null };
  assert.strictEqual(ctxFor('llama:cx-b', s), 32768);
  await primeCtx('llama:cx-b', s, { get: propsAt(16384) });
  assert.strictEqual(ctxFor('llama:cx-b', s), 16384);
});

test('priming that fails keeps the fallback and throws nothing', async () => {
  _resetCtxCache();
  const s = { ...base, llamaContextTokens: null };
  await primeCtx('llama:cx-c', s, { get: async () => { throw new Error('down'); } });
  assert.strictEqual(ctxFor('llama:cx-c', s), 32768);
});

test('a non-llama model: primeCtx does nothing, ctxFor gives contextTokens', async () => {
  _resetCtxCache();
  const s = { ...base, llamaContextTokens: null };
  let asked = false;
  await primeCtx('qwen3:8b', s, { get: async () => { asked = true; return {}; } });
  assert.strictEqual(asked, false);
  assert.strictEqual(ctxFor('qwen3:8b', s), 4096);
});

test('settings: llamaContextTokens defaults to empty; a file that holds the old 131072 is read as not set once', () => {
  assert.strictEqual(defaults().llamaContextTokens, null);
  const old = normalize({ llamaContextTokens: 131072 });
  assert.strictEqual(old.values.llamaContextTokens, 131072); // normalize itself keeps numbers; load() does the one-time move
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { load, save } = require('../src/main/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxmig-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ llamaContextTokens: 131072 }));
  assert.strictEqual(load(file).values.llamaContextTokens, null);
  // after a save the marker is written: an explicit 131072 chosen later is kept
  save(file, { ...load(file).values, llamaContextTokens: 131072 });
  assert.strictEqual(load(file).values.llamaContextTokens, 131072);
  fs.rmSync(dir, { recursive: true, force: true });
});
