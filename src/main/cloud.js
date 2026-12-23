const fs = require('fs');
const path = require('path');
const { findSecrets } = require('./secrets');

// A model of a cloud provider is addressed as "cloud:<name>" (for example cloud:gpt-4o-mini). Every other name is an Ollama model.
const PREFIX = 'cloud:';
const isCloudModel = (model) => typeof model === 'string' && model.startsWith(PREFIX);
const cloudName = (model) => String(model).slice(PREFIX.length);

// Providers the owner excluded from the hub, whatever address is typed in.
const BLOCKED_HOSTS = [/(^|\.)anthropic\.com$/i, /(^|\.)claude\.ai$/i, /(^|\.)claude\.com$/i];

// A gateway may offer models of excluded makers under other addresses: such names are neither listed nor sent to.
const BLOCKED_MODELS = /claude|anthropic/i;

/** Checks the provider address; returns the cleaned base address without a trailing slash. Throws a short reason. */
function checkBaseUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new Error('the cloud address is not a valid URL'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('the cloud address must start with https://');
  if (u.username || u.password) throw new Error('the cloud address must not contain a login');
  if (BLOCKED_HOSTS.some((re) => re.test(u.hostname))) throw new Error('this provider is not allowed in the hub');
  return u.href.replace(/\/+$/, '');
}

/**
 * Everything that is switched on before a request may leave the computer. Returns {base, key} or throws.
 * [getKey] gives the stored key (kept apart from the settings file, see keystore).
 */
function guard(settings, getKey) {
  if (!settings.cloudEnabled) throw new Error('cloud models are switched off (Protection tab: "Allow cloud models")');
  if (!settings.cloudBaseUrl) throw new Error('no cloud address is set');
  const base = checkBaseUrl(settings.cloudBaseUrl);
  const key = getKey ? getKey() : '';
  if (!key) throw new Error('no cloud API key is saved');
  return { base, key };
}

let keySource = () => '';
/** The app core tells the provider code where the key lives; the key never passes through settings or the window. */
function setKeySource(fn) { keySource = fn; }

/** The key is stored encrypted with the operating system (safeStorage); the window can set or clear it but never read it. */
function createKeystore(file, safe) {
  const available = () => Boolean(safe && safe.isEncryptionAvailable());
  return {
    has: () => fs.existsSync(file),
    get() {
      try {
        const raw = fs.readFileSync(file);
        return available() ? safe.decryptString(raw) : '';
      } catch { return ''; }
    },
    set(key) {
      const k = String(key || '').trim();
      if (!k) { try { fs.rmSync(file, { force: true }); } catch { /* nothing to remove */ } return { ok: true }; }
      if (!/^[\x21-\x7e]{8,400}$/.test(k)) return { ok: false, error: 'the key has unusual characters or the wrong length' };
      if (!available()) return { ok: false, error: 'the system cannot encrypt the key, so it is not saved' };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, safe.encryptString(k));
      return { ok: true };
    },
  };
}

/** The picture type from the first letters of its base64 text (the window sends PNG or JPEG). */
function imageMime(b64) {
  const s = String(b64);
  if (s.startsWith('/9j/')) return 'image/jpeg';
  if (s.startsWith('iVBOR')) return 'image/png';
  if (s.startsWith('R0lGOD')) return 'image/gif';
  if (s.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}
/** Ollama-style messages to OpenAI-style: images as data URLs, tool calls with ids and JSON-string arguments. */
function toOpenAi(messages) {
  const out = [];
  let pending = []; // ids of the tool calls waiting for their results
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: pending.shift() || 'call_0', content: String(m.content ?? '') });
    } else if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      pending = m.tool_calls.map((_c, i) => `call_${out.length}_${i}`);
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.tool_calls.map((c, i) => ({
          id: pending[i], type: 'function',
          function: { name: c.function?.name || '', arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments || {}) },
        })),
      });
    } else if (Array.isArray(m.images) && m.images.length) {
      out.push({ role: m.role, content: [{ type: 'text', text: String(m.content ?? '') }, ...m.images.map((b) => ({ type: 'image_url', image_url: { url: `data:${imageMime(b)};base64,${b}` } }))] });
    } else {
      out.push({ role: m.role, content: String(m.content ?? '') });
    }
  }
  return out;
}

/**
 * One streamed chat request to an OpenAI-compatible provider, with the same answer shape as ollama.chatStream:
 * {content, thinking, stats?, toolCalls?}. Secrets are looked for again in what leaves the computer.
 */
async function cloudChatStream(args, settings, deps = {}) {
  const { getKey = keySource } = deps;
  const { base, key } = guard(settings, getKey);
  if (BLOCKED_MODELS.test(cloudName(args.model))) throw new Error('this model is not allowed in the hub');
  return openAiChat({ ...args, name: cloudName(args.model), base, key, scan: Boolean(settings.secretScan), label: 'cloud' }, settings, deps);
}

/**
 * The request and the stream reader shared by the cloud provider and the local llama.cpp server (both speak the OpenAI chat protocol).
 * [key] empty = no Authorization header (the local server). [scan] looks for secrets in what is sent.
 */
async function openAiChat({ name, base, key, scan, label, messages, format, options, tools, think, reasoningBudget, signal }, settings, { fetchFn = fetch, onToken } = {}) {
  const wire = toOpenAi(messages);
  if (scan) {
    const types = [...new Set(wire.flatMap((m) => findSecrets(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''))).map((f) => f.type))];
    if (types.length) throw new Error(`blocked: the request to the cloud contains ${types.join(', ')}`);
  }
  const body = { model: name, messages: wire, stream: true, stream_options: { include_usage: true } };
  if (options?.num_predict) body.max_tokens = options.num_predict;
  if (options?.temperature !== undefined) body.temperature = options.temperature;
  if (options?.top_p !== undefined) body.top_p = options.top_p;
  // top_k is not part of the cloud protocol: local llama.cpp only
  if (label === 'llama' && options?.top_k !== undefined) body.top_k = options.top_k;
  if (format) body.response_format = { type: 'json_schema', json_schema: { name: 'answer', schema: format } };
  if (tools && tools.length) body.tools = tools;
  // local llama.cpp only: a whole positive budget turns reasoning on with that many tokens; without it the think flag is sent as before
  const budget = label === 'llama' && Number.isInteger(reasoningBudget) && reasoningBudget > 0 ? reasoningBudget : 0;
  if (label === 'llama' && (budget || think !== undefined)) body.chat_template_kwargs = { enable_thinking: budget ? true : Boolean(think) };
  if (budget) body.reasoning_budget_tokens = budget;
  const signals = [AbortSignal.timeout(settings.requestTimeoutMin * 60000)];
  if (signal) signals.push(signal);

  const res = await fetchFn(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.any(signals),
  });
  if (!res.ok) {
    // a llama.cpp server started without --vision refuses the request with pictures in it (a 4xx answer): say so plainly
    if (label === 'llama' && res.status >= 400 && res.status < 500 && messages.some((m) => Array.isArray(m.images) && m.images.length)) {
      const err = new Error('модель без зрения: сервер запущен без --vision, картинки не поддерживаются');
      err.code = 'NO_VISION';
      throw err;
    }
    const text = (await res.text()).slice(0, 300);
    throw new Error(`${label} HTTP ${res.status}: ${key ? text.split(key).join('[hidden]') : text}`);
  }

  let content = '';
  let thinking = '';
  let stats = null;
  const calls = new Map(); // index -> {name, args}
  const handle = (line) => {
    const t = line.trim();
    if (!t.startsWith('data:')) return;
    const data = t.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const obj = JSON.parse(data);
    if (obj.error) throw new Error(String(obj.error.message || obj.error));
    if (obj.usage) stats = { ...(stats || {}), promptTokens: obj.usage.prompt_tokens, evalTokens: obj.usage.completion_tokens };
    const choice = obj.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) stats = { ...(stats || {}), doneReason: choice.finish_reason };
    const d = choice.delta || {};
    const piece = { content: d.content || '', thinking: d.reasoning_content || d.reasoning || '' };
    content += piece.content;
    thinking += piece.thinking;
    if (piece.content || piece.thinking) onToken?.(piece);
    for (const c of d.tool_calls || []) {
      const cur = calls.get(c.index ?? 0) || { name: '', args: '' };
      if (c.function?.name) cur.name += c.function.name;
      if (c.function?.arguments) cur.args += c.function.arguments;
      calls.set(c.index ?? 0, cur);
    }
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
  if (calls.size) {
    result.toolCalls = [...calls.values()].map((c) => {
      let args = {};
      try { args = c.args ? JSON.parse(c.args) : {}; } catch { args = { _raw: c.args }; }
      return { function: { name: c.name, arguments: args } };
    });
  }
  return result;
}

/** Model names the provider offers (GET /models), for the settings page. */
async function listCloudModels(settings, { fetchFn = fetch, getKey = keySource } = {}) {
  try {
    const { base, key } = guard(settings, getKey);
    const res = await fetchFn(`${base}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    return { ok: true, models: (data.data || []).map((m) => String(m.id)).filter((id) => !BLOCKED_MODELS.test(id)).sort() };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

module.exports = { PREFIX, isCloudModel, cloudName, checkBaseUrl, guard, setKeySource, createKeystore, toOpenAi, cloudChatStream, openAiChat, listCloudModels };
