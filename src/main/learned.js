// Learned abilities: OfflineForeman can add a new skill to itself, but only after it proves the skill works.
// Steps: a model drafts the skill and a few test prompts with the expected outcome; a worker answers every test prompt
// following the draft; a judge checks each answer against its expectation; only a draft that passes is saved as a skill
// file (skills/<name>/SKILL.md) and recorded in learned.json with the check result. A failed draft is saved nowhere.

const fs = require('fs');
const path = require('path');
const { NAME } = require('./skills');

const DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    role: { type: 'string', enum: ['coder', 'general', 'any'] },
    instructions: { type: 'string' },
    checks: {
      type: 'array',
      items: { type: 'object', properties: { prompt: { type: 'string' }, expect: { type: 'string' } }, required: ['prompt', 'expect'] },
    },
  },
  required: ['name', 'description', 'role', 'instructions', 'checks'],
};

const JUDGE_SCHEMA = {
  type: 'object',
  properties: { pass: { type: 'boolean' }, why: { type: 'string' } },
  required: ['pass', 'why'],
};

const DRAFT_SYSTEM = `You design a new skill for a local AI assistant. A skill is a set of instructions that a worker model follows when a request fits the skill.
From the person's description produce:
- "name": lowercase letters, digits and dashes, up to 40 characters.
- "description": one or two sentences saying when this skill should be used (a manager model reads it to choose).
- "role": "coder" for code work, "general" for text and analysis, "any" otherwise.
- "instructions": what the worker must do, step by step, and what the answer must look like.
- "checks": three test requests a person could really send for this skill, each with "expect", a short statement of what a correct answer must contain or do.
Reply with JSON only.`;

const JUDGE_SYSTEM = `You judge whether an answer meets an expectation.
Say pass=true only when the answer clearly does what the expectation says. "why" is one short sentence.
Reply with JSON only.`;

const draftMessages = (description, taken) => [
  { role: 'system', content: DRAFT_SYSTEM },
  { role: 'user', content: `Skill wanted: ${String(description).slice(0, 1500)}${taken.length ? `\nNames already used: ${taken.join(', ')}` : ''}` },
];

const judgeMessages = (check, answer) => [
  { role: 'system', content: JUDGE_SYSTEM },
  { role: 'user', content: `REQUEST:\n${check.prompt}\n\nEXPECTATION:\n${check.expect}\n\nANSWER:\n${String(answer).slice(0, 6000)}` },
];

/** A draft that can be used, or null. The name is made unique against [taken]. */
function parseDraft(text, taken = []) {
  try {
    const o = JSON.parse(text);
    let name = String(o.name || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    const description = String(o.description || '').trim().slice(0, 400);
    const instructions = String(o.instructions || '').trim().slice(0, 7000);
    const checks = (Array.isArray(o.checks) ? o.checks : [])
      .filter((c) => c && typeof c.prompt === 'string' && c.prompt.trim() && typeof c.expect === 'string' && c.expect.trim())
      .slice(0, 4)
      .map((c) => ({ prompt: c.prompt.trim().slice(0, 1500), expect: c.expect.trim().slice(0, 500) }));
    if (!NAME.test(name) || !description || !instructions || checks.length < 2) return null;
    const base = name;
    for (let i = 2; taken.includes(name); i++) name = `${base.slice(0, 36)}-${i}`;
    return { name, description, role: ['coder', 'general', 'any'].includes(o.role) ? o.role : 'any', instructions, checks };
  } catch {
    return null;
  }
}

function parseJudge(text) {
  try {
    const o = JSON.parse(text);
    return { pass: o.pass === true, why: String(o.why || '').slice(0, 200) };
  } catch {
    return { pass: false, why: 'the judge answer could not be read' };
  }
}

/** How many of [total] checks must pass: all, but one miss is allowed from four checks up. */
const needed = (total) => (total >= 4 ? total - 1 : total);

const skillText = (d) => `---\nname: ${d.name}\ndescription: ${d.description.replace(/\r?\n/g, ' ')}\nrole: ${d.role}\n---\n${d.instructions}\n`;

/** File with the records of verified abilities. */
function createLearnedStore(file) {
  const read = () => {
    try {
      const a = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  };
  return {
    list: () => read(),
    add(rec) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify([...read().filter((r) => r.name !== rec.name), rec], null, 2) + '\n');
    },
    remove(name) {
      fs.writeFileSync(file, JSON.stringify(read().filter((r) => r.name !== name), null, 2) + '\n');
    },
  };
}

/**
 * Drafts, tests and (when the tests pass) saves a skill.
 * [ask(kind, request)] returns the model's text for kind 'draft' | 'work' | 'judge'; [saveSkill(name, text)] returns {ok}.
 * Returns {ok, name, passed, total, results} or {ok:false, error, passed, total, results}.
 */
async function learnAbility({ description, ask, saveSkill, store, taken = [], onStep = () => {} }) {
  onStep('draft');
  const draft = parseDraft(await ask('draft', { messages: draftMessages(description, taken), format: DRAFT_SCHEMA }), taken);
  if (!draft) return { ok: false, error: 'draft', passed: 0, total: 0, results: [] };
  const results = [];
  for (const [i, check] of draft.checks.entries()) {
    onStep('check', { n: i + 1, of: draft.checks.length });
    const answer = await ask('work', { messages: [{ role: 'system', content: `SKILL "${draft.name}" (follow these instructions):\n${draft.instructions}` }, { role: 'user', content: check.prompt }] });
    const verdict = parseJudge(await ask('judge', { messages: judgeMessages(check, answer), format: JUDGE_SCHEMA }));
    results.push({ prompt: check.prompt, pass: verdict.pass, why: verdict.why });
  }
  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  if (passed < needed(total)) return { ok: false, error: 'checks', name: draft.name, passed, total, results };
  const saved = saveSkill(draft.name, skillText(draft));
  if (!saved.ok) return { ok: false, error: saved.error || 'save', name: draft.name, passed, total, results };
  store.add({ name: draft.name, description: draft.description, verifiedAt: new Date().toISOString(), passed, total });
  return { ok: true, name: draft.name, passed, total, results };
}

const CHECKS_SCHEMA = {
  type: 'object',
  properties: { checks: { type: 'array', items: { type: 'object', properties: { prompt: { type: 'string' }, expect: { type: 'string' } }, required: ['prompt', 'expect'] } } },
  required: ['checks'],
};
const IMPROVE_SCHEMA = { type: 'object', properties: { advice: { type: 'string' } }, required: ['advice'] };

/**
 * Tests an existing skill: a model writes sample requests that fit its description, a worker answers each following the skill,
 * a judge scores the answers, and, when something fails, a model says in one short paragraph how to improve the instructions.
 * [skill]: {name, description, body}. Returns {passed, total, results, advice}. Nothing is saved or changed.
 */
async function verifySkill({ skill, ask, onStep = () => {} }) {
  onStep('draft');
  let checks = [];
  try {
    const raw = JSON.parse(await ask('draft', { messages: [
      { role: 'system', content: 'You test a skill (instructions for an assistant). Write three realistic requests that a person could send and that this skill is meant for, each with "expect": a short statement of what a correct answer must contain or do. Make them different from each other and not trivial. Reply with JSON only.' },
      { role: 'user', content: `SKILL "${skill.name}": ${skill.description}\n\nINSTRUCTIONS:\n${String(skill.body).slice(0, 3000)}` },
    ], format: CHECKS_SCHEMA }));
    checks = (raw.checks || []).filter((c) => c && typeof c.prompt === 'string' && typeof c.expect === 'string' && c.prompt.trim() && c.expect.trim()).slice(0, 4);
  } catch { /* no usable checks */ }
  if (checks.length < 2) return { passed: 0, total: 0, results: [], advice: '', error: 'checks' };
  const results = [];
  for (const [i, check] of checks.entries()) {
    onStep('check', { n: i + 1, of: checks.length });
    const answer = await ask('work', { messages: [{ role: 'system', content: `SKILL "${skill.name}" (follow these instructions):\n${skill.body}` }, { role: 'user', content: check.prompt }] });
    const verdict = parseJudge(await ask('judge', { messages: judgeMessages(check, answer), format: JUDGE_SCHEMA }));
    results.push({ prompt: check.prompt, pass: verdict.pass, why: verdict.why });
  }
  const passed = results.filter((r) => r.pass).length;
  let advice = '';
  const failed = results.filter((r) => !r.pass);
  if (failed.length) {
    try {
      advice = String(JSON.parse(await ask('draft', { messages: [
        { role: 'system', content: 'You improve a skill (instructions for an assistant). Some test requests were answered badly. In one short paragraph say what to add or change in the instructions so that such requests are answered well. Reply with JSON only.' },
        { role: 'user', content: `INSTRUCTIONS:\n${String(skill.body).slice(0, 3000)}\n\nFAILED REQUESTS:\n${failed.map((f) => `- ${f.prompt}\n  problem: ${f.why}`).join('\n')}` },
      ], format: IMPROVE_SCHEMA })).advice || '').slice(0, 600);
    } catch { /* the advice is optional */ }
  }
  return { passed, total: results.length, results, advice };
}

module.exports = { verifySkill, DRAFT_SCHEMA, JUDGE_SCHEMA, parseDraft, parseJudge, needed, skillText, createLearnedStore, learnAbility };
