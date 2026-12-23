// The critic checks whether a finished task did what the person asked: not code defects (that is the reviewer), but
// fulfilment of the request as a whole. Its verdict goes to the window, the task log and the statistics.

const { parseObject } = require('./jsonanswer');

const CRITIC_SCHEMA = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    missing: { type: 'array', items: { type: 'string' } },
    fulfilled: { type: 'string', enum: ['yes', 'partly', 'no'] },
    score: { type: 'integer' },
  },
  required: ['reason', 'missing', 'fulfilled', 'score'],
};

const CRITIC_SYSTEM = `You check whether a finished task did what the person asked.
Compare the result with the person's request and with the task's goal and acceptance criteria. Judge only what is there:
- "yes": everything that was asked is done.
- "partly": some of it is done; list what is missing.
- "no": the result does not do what was asked, or there is no real result.
Facts from the checks (tests, scripts, actions) count more than how the result sounds. A result that only claims success without evidence is at most "partly".
In "reason" write the comparison in two or three sentences, "missing" lists what is not done (empty when nothing), "score" is 0 to 10.
Reply with JSON only. Write "reason" and "missing" in the language of the person's request, in plain words a person understands.`;

function criticMessages({ request, task, result, facts, language }) {
  const lines = [
    `REQUEST OF THE PERSON:\n${String(request || task.goal).slice(0, task.owner_words ? undefined : 2000)}`,
    `TASK: ${task.title}\nGOAL: ${task.goal}`,
    task.acceptance && task.acceptance.length ? `ACCEPTANCE CRITERIA:\n${task.acceptance.map((x) => `- ${x}`).join('\n')}` : '',
    facts ? `FACTS FROM THE CHECKS:\n${facts}` : 'FACTS FROM THE CHECKS: none',
    `RESULT:\n${String(result).slice(0, 6000)}`,
  ].filter(Boolean);
  return [
    { role: 'system', content: CRITIC_SYSTEM + (language ? `\nThe person writes in ${language}: write "reason" and every item of "missing" in ${language}.` : '') },
    { role: 'user', content: lines.join('\n\n') },
  ];
}

/** {fulfilled: 'yes'|'partly'|'no'|'unknown', score, reason, missing}. Never throws. */
function parseCritic(text) {
  try {
    const o = parseObject(text);
    if (!o || !['yes', 'partly', 'no'].includes(o.fulfilled)) throw new Error('bad verdict');
    return {
      fulfilled: o.fulfilled,
      score: Math.max(0, Math.min(10, Math.round(Number(o.score) || 0))),
      reason: String(o.reason || '').slice(0, 600),
      missing: Array.isArray(o.missing) ? o.missing.filter((x) => typeof x === 'string' && x.trim()).slice(0, 6).map((x) => x.slice(0, 200)) : [],
    };
  } catch {
    return { fulfilled: 'unknown', score: 0, reason: '', missing: [] };
  }
}

/** What the checks established, as plain lines for the critic. */
function factsOf(done) {
  const f = [];
  if (done.checked !== undefined) f.push(`checked by tests, a script or actions: ${done.checked ? 'yes' : 'no'}; verified: ${done.verified ? 'yes' : 'no'}`);
  if (done.attempts) f.push(`attempts: ${done.attempts}${done.delivered && done.delivered !== done.attempts ? ` (attempt ${done.delivered} delivered)` : ''}`);
  if (done.problems && done.problems.length) f.push(`open problems: ${done.problems.join('; ').slice(0, 600)}`);
  if (done.evidence) f.push(`script ${done.evidence.ok ? 'ran fine' : 'failed'}; its output starts: ${String(done.evidence.output).slice(0, 600)}`);
  if (done.actions && done.actions.length) f.push(`actions: ${done.actions.map((a) => `${a.name} ${a.ok ? 'ok' : 'failed'} (${a.result.slice(0, 100)})`).join('; ')}`);
  if (done.parts) f.push(`processed in ${done.parts} parts`);
  return f.join('\n');
}

module.exports = { CRITIC_SCHEMA, CRITIC_SYSTEM, criticMessages, parseCritic, factsOf };
