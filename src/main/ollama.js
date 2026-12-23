const { assertUrlAllowed } = require('./policy');
const { defaults } = require('./settings');
const { isCloudModel, cloudChatStream } = require('./cloud');
const { isLlamaModel, llamaChatStream, llamaBase } = require('./llamacpp');

const BASE = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';

/**
 * Ids of the models on the local llama.cpp server (Strata, OpenAI API: GET <base>/models), cloud:* names left out.
 * Throws when the address is not set or not local, or when the server does not answer ok.
 */
async function llamaModelIds(settings = defaults(), fetchFn = fetch) {
  const base = llamaBase(settings.llamaServerUrl);
  const res = await fetchFn(`${base}/models`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return (data.data || []).map((m) => m.id).filter((id) => typeof id === 'string' && !id.startsWith('cloud:'));
}

/**
 * Installed models, or {ok:false,error} when Ollama is not reachable or not allowed.
 * When Ollama is down and llamaServerUrl is set, the models of the local llama.cpp server are listed as {ok:true, models:[], strata:[ids]}.
 */
async function listModels(settings = defaults(), fetchFn = fetch) {
  let ollamaErr;
  try {
    assertUrlAllowed(BASE, settings);
    const res = await fetchFn(`${BASE}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const models = (data.models || []).map((m) => ({
      name: m.name,
      sizeGb: Math.round((m.size / 1e9) * 10) / 10,
      params: m.details?.parameter_size || '',
      capabilities: m.capabilities || [],
    }));
    return { ok: true, models };
  } catch (e) {
    ollamaErr = { ok: false, error: String(e.message || e) };
  }
  if (settings.llamaServerUrl) {
    try {
      const strata = await llamaModelIds(settings, fetchFn);
      return { ok: true, models: [], strata };
    } catch {
      /* no local server answer: the Ollama error stands */
    }
  }
  return ollamaErr;
}

/** Models loaded in memory right now (Ollama /api/ps). */
async function loadedModels(settings = defaults(), fetchFn = fetch) {
  try {
    assertUrlAllowed(BASE, settings);
    const res = await fetchFn(`${BASE}/api/ps`);
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models || []).map((m) => ({
      name: m.name,
      sizeGb: Math.round((m.size / 1e9) * 10) / 10,
      vramGb: Math.round(((m.size_vram || 0) / 1e9) * 10) / 10,
    }));
  } catch {
    return [];
  }
}

/**
 * One streamed chat request. [format] may be a JSON schema (structured output).
 * Calls onToken({content, thinking}) for every piece; returns the whole {content, thinking}.
 */
async function chatStream({ model, messages, format, think, reasoningBudget, options, keepAlive, tools, signal, checker }, settings = defaults(), { fetchFn = fetch, onToken } = {}) {
  // "cloud:<name>" goes to the cloud provider the owner set up (off by default); every other name is an Ollama model
  if (isCloudModel(model)) return cloudChatStream({ model, messages, format, options, tools, signal }, settings, { fetchFn, onToken });
  // "llama:<name>" goes to the llama.cpp server on this computer (setting llamaServerUrl, empty = off)
  if (isLlamaModel(model)) return llamaChatStream({ model, messages, format, think, reasoningBudget, options, tools, signal, checker }, settings, { fetchFn, onToken });
  assertUrlAllowed(BASE, settings);
  const body = { model, messages, stream: true };
  if (format) body.format = format;
  if (think !== undefined) body.think = think;
  if (options) body.options = options;
  if (keepAlive !== undefined) body.keep_alive = keepAlive;
  if (tools && tools.length) body.tools = tools;
  const signals = [AbortSignal.timeout(settings.requestTimeoutMin * 60000)];
  if (signal) signals.push(signal);

  const res = await fetchFn(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any(signals),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    // Ollama answers 404 both for a model that was never installed and for one whose files were deleted from disk
    if (res.status === 404 && /not found/i.test(body)) throw new Error(`Ollama cannot use the model "${model}": it is not installed, or its files are missing on disk (the Models list can still show it). Install it again with: ollama pull ${model}`);
    // the runner dies with a CUDA error when the card is full (a game, another program, a second model): say so instead of a bare 500
    if (res.status >= 500 && /CUDA error|llama-server process has terminated|out of memory/i.test(body)) throw new Error(`The model server stopped, most likely because the graphics card is full (a game, a browser, another program or another model holds the memory). Close them and try again. HTTP ${res.status}: ${body}`);
    throw new Error(`HTTP ${res.status}: ${body}`);
  }

  let content = '';
  let thinking = '';
  let stats = null;
  const toolCalls = [];
  const handle = (line) => {
    if (!line.trim()) return;
    const obj = JSON.parse(line);
    if (obj.error) throw new Error(obj.error);
    if (obj.done && (obj.prompt_eval_count !== undefined || obj.eval_count !== undefined || obj.done_reason !== undefined)) {
      stats = { promptTokens: obj.prompt_eval_count, evalTokens: obj.eval_count, doneReason: obj.done_reason };
    }
    if (Array.isArray(obj.message?.tool_calls)) toolCalls.push(...obj.message.tool_calls);
    const piece = { content: obj.message?.content || '', thinking: obj.message?.thinking || '' };
    content += piece.content;
    thinking += piece.thinking;
    if (piece.content || piece.thinking) onToken?.(piece);
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  handle(buffer);
  const result = stats ? { content, thinking, stats } : { content, thinking };
  if (toolCalls.length) result.toolCalls = toolCalls;
  return result;
}

/**
 * One vector per text from an embedding model. By default it runs on the processor (num_gpu 0, setting embeddingsOnCpu):
 * the card is shared and nearly full of the working models, and short notes embed fast enough without it.
 * Throws when Ollama or the model is not available.
 */
async function embed(texts, model, settings = defaults(), { fetchFn = fetch, timeoutMs = 20000 } = {}) {
  assertUrlAllowed(BASE, settings);
  const body = { model, input: texts, keep_alive: '10m' };
  if (settings.embeddingsOnCpu !== false) body.options = { num_gpu: 0 };
  const res = await fetchFn(`${BASE}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`embedding HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (!Array.isArray(data.embeddings)) throw new Error('no embeddings in the answer');
  return data.embeddings;
}

/**
 * A decision model (nimble): it does not write text, it answers typed questions about a piece of evidence with probabilities.
 * [questions]: {name: {type: 'noul'|'choice'|'score', instructions, criteria}}. Returns {name: {noul|choice|score, probabilities}}.
 * Throws when Ollama or the model does not answer.
 */
async function systemOne(model, state, questions, settings = defaults(), { fetchFn = fetch, timeoutMs = 120000 } = {}) {
  assertUrlAllowed(BASE, settings);
  const res = await fetchFn(`${BASE}/v1/systemone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, state: String(state), questions }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`decision model HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (!data || typeof data.answers !== 'object') throw new Error('no answers from the decision model');
  return data.answers;
}

module.exports = { listModels, llamaModelIds, loadedModels, chatStream, embed, systemOne, BASE };
