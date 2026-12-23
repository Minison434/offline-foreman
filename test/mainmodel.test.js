// The Strata main model: its roles, short name, process list parsing and the info the Models tab shows.
const test = require('node:test');
const assert = require('node:assert');
const { strataRoot, rolesOf, displayName, parseProcs, mainModelInfo } = require('../src/main/mainmodel');
const { defaults } = require('../src/main/settings');

const settings = (extra = {}) => ({ ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080/v1', ...extra });

test('the root is the server address without /v1; empty or remote gives null', () => {
  assert.strictEqual(strataRoot(settings()), 'http://127.0.0.1:8080');
  assert.strictEqual(strataRoot(settings({ llamaServerUrl: '' })), null);
  assert.strictEqual(strataRoot(settings({ llamaServerUrl: 'http://example.com:8080/v1' })), null);
});

test('roles are the settings keys that hold this llama: model, in key order', () => {
  const s = settings({ agentModel: 'llama:qwen4', coderModel: 'llama:qwen4', managerModel: 'qwen3.8:27b', generalModel: 'qwen3.8:27b' });
  assert.deepStrictEqual(rolesOf(s, 'qwen4'), ['agent', 'coder']);
  assert.deepStrictEqual(rolesOf(settings({ agentModel: 'llama:qwen4', managerModel: 'llama:qwen4', coderModel: 'llama:qwen4', generalModel: 'llama:qwen4', operatorModel: 'llama:qwen4', decisionModel: 'llama:qwen4', visionModel: 'llama:qwen4', reviewerModel: 'llama:qwen4', agentFallbackModel: 'llama:qwen4' }), 'qwen4').length, 9);
  assert.deepStrictEqual(rolesOf(s, 'other'), []);
});

test('the short name takes the part before the first dash', () => {
  assert.strictEqual(displayName('qwen4-35b-a3b-ud-q4_k_xl'), 'Qwen4 (Strata)');
  assert.strictEqual(displayName(''), 'Strata');
});

test('nvidia-smi process rows are parsed; a row with [N/A] memory is skipped', () => {
  const csv = '1234, llama-server.exe, 20480\n5678, chrome.exe, [N/A]\n\n';
  assert.deepStrictEqual(parseProcs(csv), [
    { pid: 1234, name: 'llama-server.exe', usedMb: 20480 },
  ]);
  assert.deepStrictEqual(parseProcs(''), []);
});

test('info from a loaded server: loaded, context, name from /v1/models, roles and vram from processes', async () => {
  const s = settings({ agentModel: 'llama:qwen4-35b-a3b-ud-q4_k_xl', managerModel: 'qwen3.8:27b', coderModel: 'qwen3.8:27b', generalModel: 'qwen3.8:27b', operatorModel: 'qwen3.8:27b', decisionModel: 'qwen3.8:27b', visionModel: 'qwen3.8:27b', reviewerModel: 'qwen3.8:27b', agentFallbackModel: 'qwen3.8:27b' });
  const get = async (url) => {
    if (url.endsWith('/health')) return { status: 'ok', loaded: true, max_context: 131072 };
    if (url.endsWith('/v1/models')) return { data: [{ id: 'qwen4-35b-a3b-ud-q4_k_xl' }] };
    throw new Error('unexpected ' + url);
  };
  const procs = async () => [{ pid: 1, name: 'llama-server.exe', usedMb: 20480 }, { pid: 2, name: 'chrome.exe', usedMb: 900 }];
  const m = await mainModelInfo(s, { get, procs });
  assert.strictEqual(m.loaded, true);
  assert.strictEqual(m.ctx, 131072);
  assert.strictEqual(m.name, 'qwen4-35b-a3b-ud-q4_k_xl');
  assert.strictEqual(m.id, 'llama:qwen4-35b-a3b-ud-q4_k_xl');
  assert.strictEqual(m.display, 'Qwen4 (Strata)');
  assert.deepStrictEqual(m.roles, ['agent']);
  assert.strictEqual(m.vramGb, 20);
  assert.strictEqual(m.canStart, Boolean(s.strataLaunchCmd));
  assert.strictEqual(m.canStop, Boolean(s.strataStopCmd));
});

test('a server that throws is not loaded, with no context', async () => {
  const get = async () => { throw new Error('ECONNREFUSED'); };
  const m = await mainModelInfo(settings({ agentModel: 'llama:qwen4-a' }), { get, procs: async () => [] });
  assert.strictEqual(m.loaded, false);
  assert.strictEqual(m.ctx, null);
  assert.strictEqual(m.name, 'qwen4-a');
});

test('an empty llamaServerUrl gives null', async () => {
  let called = false;
  const get = async () => { called = true; return {}; };
  assert.strictEqual(await mainModelInfo(settings({ llamaServerUrl: '' }), { get }), null);
  assert.strictEqual(called, false);
});

test('without processes the vram comes from health', async () => {
  const get = async (url) => (url.endsWith('/health') ? { status: 'ok', loaded: true, vram_gb: 6.5 } : { data: [] });
  const m = await mainModelInfo(settings({ agentModel: 'llama:qwen4' }), { get, procs: async () => [] });
  assert.strictEqual(m.vramGb, 6.5);
  const mb = await mainModelInfo(settings({ agentModel: 'llama:qwen4' }), { get: async (url) => (url.endsWith('/health') ? { status: 'ok', loaded: true, vram_mb: 2048 } : { data: [] }), procs: async () => [] });
  assert.strictEqual(mb.vramGb, 2);
  assert.strictEqual(m.name, 'qwen4');
});

test('chrome.exe is ignored when counting the vram', async () => {
  const get = async (url) => (url.endsWith('/health') ? { status: 'ok', loaded: true, vram_gb: 3 } : { data: [] });
  const procs = async () => [{ pid: 9, name: 'chrome.exe', usedMb: 4096 }];
  const m = await mainModelInfo(settings({ agentModel: 'llama:qwen4' }), { get, procs });
  assert.strictEqual(m.vramGb, 3);
});
