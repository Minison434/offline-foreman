// A model served by a local llama.cpp server (llama-server) is addressed as "llama:<name>" (for example llama:qwen3.8-flash-next).
// The server speaks the OpenAI chat protocol; its address is the setting llamaServerUrl (empty = off) and must be on this computer.
// Every other model name stays an Ollama model, so with the setting empty nothing changes.
const { openAiChat } = require('./cloud');
const { shapeOf } = require('./jsonanswer');

const PREFIX = 'llama:';
const isLlamaModel = (model) => typeof model === 'string' && model.startsWith(PREFIX);
const llamaName = (model) => String(model).slice(PREFIX.length);

/** Cleaned base address of the local server (without a trailing slash); throws a short reason when it is empty or not on this computer. */
function llamaBase(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('the llama.cpp server address is not set (Models tab setting "llama.cpp server address")');
  let u;
  try { u = new URL(text); } catch { throw new Error('the llama.cpp server address is not a valid URL'); }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('the llama.cpp server must be on this computer (http://127.0.0.1:<port>/v1)');
  if (u.username || u.password) throw new Error('the llama.cpp server address must not contain a login');
  return u.href.replace(/\/+$/, '');
}

/**
 * With checker (the checking models: critic, reviewer, arbiter, second and strict review) the format is not sent as json_schema
 * (the server may ignore it or refuse the answer); the form is written into the system text instead. The caller's messages are not changed.
 */
function withShapeText(messages, format) {
  const line = 'Reply with JSON only. The reply is one JSON object of this form: ' + shapeOf(format);
  const list = Array.isArray(messages) ? messages : [];
  const i = list.findIndex((m) => m && m.role === 'system');
  if (i < 0) return [{ role: 'system', content: line }, ...list];
  return list.map((m, k) => (k === i ? { ...m, content: `${String(m.content ?? '')}\n${line}` } : m));
}

/** One streamed chat request to the local llama.cpp server; same answer shape as ollama.chatStream. */
function llamaChatStream({ model, messages, format, think, reasoningBudget, options, tools, signal, checker }, settings, deps = {}) {
  const base = llamaBase(settings.llamaServerUrl);
  if (checker && format) {
    return openAiChat({ name: llamaName(model), base, key: '', scan: false, label: 'llama', messages: withShapeText(messages, format), format: undefined, think, reasoningBudget, options, tools, signal }, settings, deps);
  }
  return openAiChat({ name: llamaName(model), base, key: '', scan: false, label: 'llama', messages, format, think, reasoningBudget, options, tools, signal }, settings, deps);
}

module.exports = { PREFIX, isLlamaModel, llamaName, llamaBase, llamaChatStream };
