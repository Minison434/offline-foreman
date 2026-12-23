// The context window (num_ctx) of a model: llama: models take llamaContextTokens when it is set, else the window the
// llama.cpp server reports (primeCtx fills serverCtx); Ollama models the shared one.
// Kept apart from engine.js so that agents.js can use it without a require cycle (ctxlimit.js is loaded lazily in primeCtx).
const { isLlamaModel } = require('./llamacpp');

const FALLBACK_LLAMA_CTX = 32768; // used until the server has said its window
const serverCtx = new Map(); // llama model -> n_ctx of its server

/** The context window of [model] in settings [s]. */
function ctxFor(model, s) {
  if (!isLlamaModel(model)) return s.contextTokens;
  if (typeof s.llamaContextTokens === 'number' && s.llamaContextTokens > 0) return s.llamaContextTokens;
  return serverCtx.get(model) || FALLBACK_LLAMA_CTX;
}

/**
 * Asks the llama.cpp server of [model] for its real window and keeps it for ctxFor, unless the setting is a number.
 * Errors are swallowed: without an answer the fallback window stays.
 */
async function primeCtx(model, s, deps = {}) {
  if (!isLlamaModel(model)) return;
  if (typeof s.llamaContextTokens === 'number' && s.llamaContextTokens > 0) return;
  try {
    const { serverRuntimeCtx } = require('./ctxlimit');
    const n = await serverRuntimeCtx(model, s, deps);
    if (n) serverCtx.set(model, n);
  } catch {
    // no answer: the window stays as it was
  }
}

function _resetCtxCache() {
  serverCtx.clear();
}

module.exports = { ctxFor, primeCtx, _resetCtxCache, FALLBACK_LLAMA_CTX };
