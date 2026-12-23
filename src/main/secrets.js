// Looks for things that must never be sent to a model or written to a log.
const PATTERNS = [
  { type: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { type: 'AWS key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { type: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { type: 'API key (sk-)', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { type: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { type: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  { type: 'Stripe-style key', re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { type: 'password or token assignment', re: /\b(?:password|passwd|pwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/gi },
];

/** Returns [{type, index}] for every secret-looking piece of [text]. */
function findSecrets(text) {
  const found = [];
  for (const { type, re } of PATTERNS) {
    for (const m of text.matchAll(re)) found.push({ type, index: m.index });
  }
  return found;
}

/** Replaces secret-looking pieces with [hidden]. */
function redact(text) {
  let out = text;
  for (const { re } of PATTERNS) out = out.replace(re, '[hidden]');
  return out;
}

module.exports = { findSecrets, redact };
