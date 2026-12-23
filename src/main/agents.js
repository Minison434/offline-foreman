const { execFile } = require('child_process');
const { assertUrlAllowed } = require('./policy');
const { defaults } = require('./settings');
const { ctxFor } = require('./ctxfor');
const { isLlamaModel } = require('./llamacpp');

const BASE = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body, settings, fetchFn, timeoutMs) {
  assertUrlAllowed(BASE, settings);
  const res = await fetchFn(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** True when [model] is in memory now (Ollama /api/ps). */
async function isLoaded(model, settings = defaults(), fetchFn = fetch) {
  if (isLlamaModel(model)) return false; // llama.cpp models are not in Ollama
  try {
    assertUrlAllowed(BASE, settings);
    const res = await fetchFn(`${BASE}/api/ps`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    const data = await res.json();
    return (data.models || []).some((m) => m.name === model || m.name.startsWith(`${model}:`));
  } catch {
    return false;
  }
}

/**
 * Pre-start: load [model] into memory with the context size the hub uses and keep it there,
 * so the first real request does not wait for loading. Returns {ok, ms} or {ok:false, error}.
 */
async function warm(model, settings = defaults(), { fetchFn = fetch } = {}) {
  const t0 = Date.now();
  if (isLlamaModel(model)) return { ok: true, ms: 0 }; // llama.cpp server loads its own model
  const ctx = ctxFor(model, settings); // llama: models have their own window
  try {
    await post('/api/generate', {
      model,
      prompt: '',
      stream: false,
      keep_alive: settings.keepAlive,
      options: { num_ctx: settings.adaptiveContext ? Math.min(settings.minContextTokens, ctx) : ctx },
    }, settings, fetchFn, 5 * 60000);
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/** Gentle stop: ask Ollama to drop [model] from memory. */
async function unload(model, settings = defaults(), { fetchFn = fetch } = {}) {
  if (isLlamaModel(model)) return { ok: true }; // nothing to drop from Ollama
  try {
    await post('/api/generate', { model, prompt: '', stream: false, keep_alive: 0 }, settings, fetchFn, 15000);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/** Path of the model file (blob) from `ollama show`, used to find its runner process. */
async function blobPath(model, settings = defaults(), fetchFn = fetch) {
  if (isLlamaModel(model)) return null;
  try {
    const info = await post('/api/show', { model }, settings, fetchFn, 5000);
    const m = /^FROM\s+(.+)$/m.exec(info.modelfile || '');
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/** Ends the llama-server runner process that holds [blob]. Returns how many were ended. */
function killRunnerByBlob(blob) {
  return new Promise((resolve) => {
    if (!blob || /['"`$;|&]/.test(blob)) return resolve(0);
    const ps = `$n=0; Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" | Where-Object { $_.CommandLine -like '*${blob}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $n++ }; $n`;
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 10000, windowsHide: true }, (err, out) => {
      resolve(err ? 0 : Number(String(out).trim()) || 0);
    });
  });
}

/**
 * Instant stop of one model:
 *  1. cancel the requests the hub has running on it ([abortRequests]),
 *  2. ask Ollama to unload it,
 *  3. if it is still in memory after [graceMs] and settings.hardKill is on, end its runner process.
 * Returns {ok, method: 'unload' | 'hard' | 'not-loaded', loaded}.
 */
async function kill(model, settings = defaults(), deps = {}) {
  const { fetchFn = fetch, abortRequests, graceMs = 1500, stopRunner = killRunnerByBlob, wait = sleep } = deps;
  if (!(await isLoaded(model, settings, fetchFn))) return { ok: true, method: 'not-loaded', loaded: false };
  const blob = settings.hardKill ? await blobPath(model, settings, fetchFn) : null;
  abortRequests?.(model);
  await unload(model, settings, { fetchFn });
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!(await isLoaded(model, settings, fetchFn))) return { ok: true, method: 'unload', loaded: false };
    await wait(150);
  }
  if (!settings.hardKill) return { ok: false, method: 'unload', loaded: true, error: 'still loaded; hard kill is off' };
  const ended = await stopRunner(blob);
  // Ollama keeps listing a model whose runner died until it gets another request for it
  await unload(model, settings, { fetchFn });
  await wait(300);
  const loaded = await isLoaded(model, settings, fetchFn);
  return { ok: !loaded, method: 'hard', ended, loaded };
}

module.exports = { isLoaded, warm, unload, kill, blobPath, killRunnerByBlob };
