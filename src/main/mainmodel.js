// The main model is the one served by Strata (the local llama.cpp server, setting llamaServerUrl).
// Ollama lists do not know it, so the main process reads it here: health, the model name, the context window and the graphics memory it uses.
// The http read and the process list are injectable through deps, so the tests run without a server or a graphics card.
const { llamaBase } = require('./llamacpp');

// settings key -> role id; the order is the order of the roles list
const ROLE_KEYS = [
  ['agentModel', 'agent'], ['managerModel', 'manager'], ['coderModel', 'coder'], ['generalModel', 'general'], ['operatorModel', 'operator'],
  ['decisionModel', 'decision'], ['visionModel', 'vision'], ['reviewerModel', 'reviewer'], ['agentFallbackModel', 'fallback'],
];
const PREFIX = 'llama:';

/** Address of the server without the trailing /v1; null when the address is empty or not on this computer. */
function strataRoot(settings) {
  try {
    return llamaBase(settings.llamaServerUrl).replace(/\/v1$/, '');
  } catch {
    return null;
  }
}

/** Role ids (in ROLE_KEYS order) whose settings model is this llama.cpp model. */
function rolesOf(settings, name) {
  return ROLE_KEYS.filter(([key]) => settings[key] === PREFIX + name).map(([, role]) => role);
}

/** Short name for the window: 'qwen4-35b-a3b-ud-q4_k_xl' -> 'Qwen4 (Strata)'. */
function displayName(name) {
  const head = String(name || '').split('-')[0];
  if (!head) return 'Strata';
  return head[0].toUpperCase() + head.slice(1) + ' (Strata)';
}

/** Parses `nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits` output; rows with a non-number used_memory are skipped. */
function parseProcs(csv) {
  const out = [];
  for (const raw of String(csv || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(',').map((s) => s.trim());
    const usedMb = Number(parts[parts.length - 1]);
    if (parts.length < 3 || !Number.isFinite(usedMb)) continue;
    out.push({ pid: Number(parts[0]), name: parts.slice(1, -1).join(','), usedMb });
  }
  return out;
}

/** Default http read: parsed JSON, throws when the answer is not ok. */
async function defaultGet(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const round1 = (x) => Math.round(x * 10) / 10;

/**
 * Info about the Strata main model, or null when llamaServerUrl is empty or not on this computer.
 * deps.get(url) -> parsed JSON (throws on failure); deps.procs() -> [{pid, name, usedMb}] (default: none).
 */
async function mainModelInfo(settings, deps = {}) {
  const root = strataRoot(settings);
  if (!root) return null;
  const get = deps.get || defaultGet;
  const procs = deps.procs || (async () => []);

  let health = null;
  try { health = await get(root + '/health'); } catch { health = null; }
  const h = health || {};
  const loaded = h.status === 'ok' && h.loaded === true;
  const maxCtx = Number(h.max_context);
  const ctx = maxCtx > 0 ? maxCtx : null;

  let name = typeof h.model === 'string' && h.model ? h.model : null;
  if (!name) {
    try {
      const list = await get(root + '/v1/models');
      const first = list && Array.isArray(list.data) && list.data[0];
      if (first && first.id) name = String(first.id);
    } catch { /* no list: the settings name below */ }
  }
  if (!name) {
    const found = ROLE_KEYS.map(([key]) => settings[key]).find((v) => typeof v === 'string' && v.startsWith(PREFIX));
    name = found ? found.slice(PREFIX.length) : 'strata';
  }

  let vramGb = null;
  let list = [];
  try { list = await procs(); } catch { list = []; }
  const ours = list.filter((p) => /llama|strata/i.test(p.name));
  if (ours.length) {
    vramGb = round1(ours.reduce((sum, p) => sum + p.usedMb, 0) / 1024);
  } else if (Number(h.vram_gb) > 0) {
    vramGb = round1(Number(h.vram_gb));
  } else if (Number(h.vram_mb) > 0) {
    vramGb = round1(Number(h.vram_mb) / 1024);
  }

  return {
    id: PREFIX + name,
    name,
    display: displayName(name),
    ctx,
    loaded,
    roles: rolesOf(settings, name),
    vramGb,
    canStart: Boolean(settings.strataLaunchCmd),
    canStop: Boolean(settings.strataStopCmd),
  };
}

module.exports = { strataRoot, ROLE_KEYS, rolesOf, displayName, parseProcs, mainModelInfo };
