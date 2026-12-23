// Addresses of OpenAI-compatible cloud providers the owner may pick from. This is the only source file allowed to name remote hosts
// (test/local-only.test.js), so the rest of the app stays provably local. The owner can also type any other https address.
const PROVIDERS = [
  { id: 'openrouter', name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', prefix: /^sk-or-/ },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', prefix: /^sk-(?!or-)/ },
  { id: 'gemini', name: 'Google Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', prefix: /^AIza/ },
  { id: 'groq', name: 'Groq', base: 'https://api.groq.com/openai/v1', prefix: /^gsk_/ },
  { id: 'xai', name: 'xAI', base: 'https://api.x.ai/v1', prefix: /^xai-/ },
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', prefix: null },
  { id: 'mistral', name: 'Mistral', base: 'https://api.mistral.ai/v1', prefix: null },
  { id: 'yeta', name: 'Yeta', base: 'https://platform.yeta.ai/v1', prefix: null },
  { id: 'together', name: 'Together AI', base: 'https://api.together.xyz/v1', prefix: null },
];

/** The provider a key most likely belongs to, judging by how it starts; null when it cannot be told. */
function detectProvider(key) {
  const k = String(key || '').trim();
  return PROVIDERS.find((p) => p.prefix && p.prefix.test(k)) || null;
}

const byId = (id) => PROVIDERS.find((p) => p.id === id) || null;

module.exports = { PROVIDERS, detectProvider, byId };
