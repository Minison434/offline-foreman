// Decision model answered through the chat route (a "llama:" model). The Ollama way (ollama.systemOne) gives probabilities
// natively; a chat model is asked each question in text and answers JSON {"answer": true|false, "p": 0..1}.
// The result has the same shape as systemOne: {name: {noul: p}}, so the engine reads both the same way.
const { llamaChatStream } = require('./llamacpp');

/** Parses one answer of the model: plain JSON, or JSON inside a ``` block. Anything else throws. */
function parseAnswer(text) {
  let s = String(text || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1].trim();
  let obj;
  try {
    obj = JSON.parse(s);
  } catch {
    const m = /\{[\s\S]*\}/.exec(s);
    if (!m) throw new Error('decision model answer is not JSON');
    try { obj = JSON.parse(m[0]); } catch { throw new Error('decision model answer is not JSON'); }
  }
  if (!obj || typeof obj !== 'object' || typeof obj.answer !== 'boolean') throw new Error('decision model answer has no boolean "answer"');
  if (typeof obj.p !== 'number' || !Number.isFinite(obj.p)) throw new Error('decision model answer has no number "p"');
  return { answer: obj.answer, p: Math.min(1, Math.max(0, obj.p)) };
}

/**
 * Asks each question of [questions] ({name: {instructions, criteria}}) about [state] through the chat route.
 * Returns {name: {noul: p}}. Throws when the model does not answer or the answer does not parse.
 * [deps.chat] replaces the request in tests: (req, settings) => {content}.
 */
async function decideViaChat(model, state, questions, settings, deps = {}) {
  const chat = deps.chat || llamaChatStream;
  const out = {};
  for (const [name, q] of Object.entries(questions || {})) {
    const messages = [
      { role: 'system', content: 'You answer one yes/no question about the evidence. Reply with JSON only, no other text: {"answer": true or false, "p": a number from 0 to 1, the probability that the answer is true}.' },
      { role: 'user', content: `EVIDENCE:\n${String(state)}\n\nQUESTION: ${q.instructions}\nAnswer true when: ${q.criteria?.true || ''}\nAnswer false when: ${q.criteria?.false || ''}` },
    ];
    const res = await chat({ model, messages }, settings);
    const a = parseAnswer(res && res.content);
    out[name] = { noul: a.p };
  }
  return out;
}

module.exports = { decideViaChat, parseAnswer };
