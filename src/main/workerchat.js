const { extractCode } = require('./checks');

/**
 * The request a worker sends. With thinking on and a reasoning budget above 0, the budget is passed on
 * (reasoningBudget) and added to the answer limit, so the reasoning does not eat the whole answer.
 * req is not changed.
 */
function workerReq(req, s) {
  const budget = s && s.workerReasoningBudget;
  if (!req.think || !Number.isInteger(budget) || budget <= 0) return req;
  const options = req.options || {};
  return { ...req, reasoningBudget: budget, options: { ...options, num_predict: (options.num_predict || s.maxAnswerTokens) + budget } };
}

/**
 * Worker chat: with thinking on, an answer without code that was cut at the limit or came back empty
 * is asked once more with thinking off (no budget, the original num_predict). The event think-fallback is emitted before the repeat.
 */
function makeWorkerChat({ chat, emit, getLang }) {
  return async function workerChat(req, s, opts) {
    const r = await chat(workerReq(req, s), s, opts);
    const noCode = !extractCode(r && r.content, getLang());
    const cut = Boolean(r && r.stats && r.stats.doneReason === 'length');
    const empty = !String((r && r.content) || '').trim();
    if (req.think && noCode && (cut || empty)) {
      emit({ type: 'think-fallback' });
      return chat({ ...req, think: false, reasoningBudget: 0 }, s, opts);
    }
    return r;
  };
}

module.exports = { workerReq, makeWorkerChat };
