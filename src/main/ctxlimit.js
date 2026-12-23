// The context window that the server of a model really has (what the window shows as the limit).
// llama.cpp: GET /v1/models; Ollama: POST /api/show (model_info.*.context_length). Null when the server does not say:
// the window then shows no limit, never a made-up one. Only what is shown changes here; num_ctx for requests stays in ctxfor.js.
const { isLlamaModel, llamaBase, llamaName } = require('./llamacpp');
const { isCloudModel } = require('./cloud');
const { BASE } = require('./ollama');
const { assertUrlAllowed } = require('./policy');

const TTL_MS = 30000;
const TIMEOUT_MS = 3000;
const cache = new Map(); // key -> { at, value }

const FIELDS = ['max_context', 'context_length', 'max_model_len', 'n_ctx', 'context_window'];
const META = ['n_ctx', 'n_ctx_train'];

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

/** The first known window field of one record (or of the answer itself) that holds a positive number. */
function windowIn(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const f of FIELDS) {
    const n = num(obj[f]);
    if (n) return n;
  }
  if (obj.meta && typeof obj.meta === 'object') {
    for (const f of META) {
      const n = num(obj.meta[f]);
      if (n) return n;
    }
  }
  return num(obj.known_ctx);
}

/** The record of the model: the one with the same id, else the first one (a server with one model lists only that). */
function pickRecord(data, name) {
  const list = Array.isArray(data) ? data : [];
  return list.find((r) => r && r.id === name) || list[0] || null;
}

async function defaultGet(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function defaultPost(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * The window the llama.cpp server really runs with (n_ctx), not the training window (meta.n_ctx_train).
 * GET <root>/props (root = the address without /v1): default_generation_settings.n_ctx or n_ctx. When /props does not
 * answer, meta.n_ctx of /v1/models. Null when neither says. Answers (and nulls) are kept 30 s.
 */
async function serverRuntimeCtx(model, settings = {}, deps = {}) {
  if (typeof model !== 'string' || !isLlamaModel(model)) return null;
  const now = deps.now ? deps.now() : Date.now();
  const key = `runtime|${settings.llamaServerUrl || ''}|${model}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const get = deps.get || defaultGet;
  let value = null;
  try {
    const base = llamaBase(settings.llamaServerUrl);
    const root = base.replace(/\/v1$/, '');
    try {
      const props = await get(`${root}/props`);
      value = num(props && props.default_generation_settings && props.default_generation_settings.n_ctx) || num(props && props.n_ctx);
    } catch {
      value = null; // no /props: the fallback below
    }
    if (!value) {
      const body = await get(`${base}/models`);
      const rec = pickRecord(body && body.data, llamaName(model));
      value = num(rec && rec.meta && rec.meta.n_ctx);
    }
  } catch {
    value = null;
  }
  cache.set(key, { at: now, value });
  return value;
}

/**
 * The context window of [model] on its server, or null. [settings] gives the llama.cpp address and the Ollama policy.
 * [deps] for tests: get(url) and post(url, body) return the parsed JSON, now() the clock. Answers (and nulls) are kept 30 s.
 */
async function serverContextLimit(model, settings = {}, deps = {}) {
  if (typeof model !== 'string' || !model) return null;
  if (!isLlamaModel(model) && isCloudModel(model)) return null;
  const now = deps.now ? deps.now() : Date.now();
  const llama = isLlamaModel(model);
  const key = llama ? `llama|${settings.llamaServerUrl || ''}|${model}` : `ollama|${BASE}|${model}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  if (llama) {
    const rt = await serverRuntimeCtx(model, settings, deps);
    if (rt) return rt;
  }
  let value = null;
  try {
    if (llama) {
      const body = await (deps.get || defaultGet)(`${llamaBase(settings.llamaServerUrl)}/models`);
      value = windowIn(pickRecord(body && body.data, llamaName(model))) || windowIn(body);
    } else {
      assertUrlAllowed(BASE, settings);
      const body = await (deps.post || defaultPost)(`${BASE}/api/show`, { model });
      const info = body && body.model_info;
      const k = info && typeof info === 'object' ? Object.keys(info).find((x) => x.endsWith('.context_length')) : undefined;
      value = k ? num(info[k]) : null;
    }
  } catch {
    value = null; // the server is off or does not say: no limit is shown
  }
  cache.set(key, { at: now, value });
  return value;
}

module.exports = { serverContextLimit, serverRuntimeCtx, windowIn, pickRecord };
