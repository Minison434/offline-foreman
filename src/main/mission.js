// Missions: a goal that is bigger than one task. OfflineForeman plans one step at a time, runs it with the right worker, looks at the
// result and plans the next step, until the goal is met (a critic checks the whole goal), it is blocked, or a budget is used.
// A mission can take hours: its state is written after every round, so it can be resumed after a restart.
const fs = require('fs');
const path = require('path');

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['continue', 'done', 'blocked'] },
    summary: { type: 'string' },
    why: { type: 'string' },
    next: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        role: { type: 'string', enum: ['agent', 'coder', 'general', 'operator'] },
        goal: { type: 'string' },
        inputs: { type: 'array', items: { type: 'string' } },
        acceptance: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'role', 'goal', 'inputs', 'acceptance'],
    },
  },
  required: ['status', 'summary', 'why', 'next'],
};

const PLANNER_SYSTEM = `You lead a long job for a person. Workers do the steps; you decide, round after round, what the next step is.
Each round you get the goal and what has been done so far. Reply with JSON:
- "status": "continue" when more work is needed, "done" when the goal is truly met by the evidence below, "blocked" when no worker can go further without something only the person can give (a decision, data, access).
- "summary": one or two sentences: what has been achieved so far.
- "why": for "done" say why the goal is met; for "blocked" say what is missing and what the person must do; otherwise one sentence on why this step.
- "next": when "continue", ONE concrete step for ONE worker: title (short), role, goal (what exactly to do and what to hand back), inputs (facts from earlier rounds the worker needs, copied here: workers do not see earlier rounds), acceptance (how to tell the step is done). When the status is not "continue", leave next's text fields empty.
Rules:
- Small, checkable steps. Never repeat a step that is already done. Build on the results of earlier rounds.
- If the last steps failed or went nowhere, change the approach (a different worker, a smaller step, another way), do not repeat them.
- "done" only with evidence: results that were checked (tests passed, files written, facts found), not because the steps ran.
- Only the agent can create or change files and run programs or tests. coder and general only return text: code written by them exists only in the conversation, not in the project. So when the project folder is available, every step that must leave a file in the project, or must run something, is a step for the agent; and a goal that needs files is not done while the project folder does not contain them (see PROJECT FILES NOW).
- Workers: agent works on files of the project folder (read, search, change, run tests); coder writes code as text; general writes, analyses, plans, summarises; operator opens programs and sites and researches on the internet (when available). Use only the workers listed as available.`;

const CRITERIA_SCHEMA = { type: 'object', properties: { criteria: { type: 'array', items: { type: 'string' } } }, required: ['criteria'] };

/** Turns the goal into concrete, checkable requirements, once, at the start: the planner and the final check both use them. */
function criteriaMessages(goal, language = '') {
  return [
    { role: 'system', content: 'You turn the goal of a job into a list of concrete requirements that can be checked one by one: every thing the goal names (each command, feature, file, format, number, test) becomes its own short requirement, in the words of the goal. 3 to 10 items. Reply with JSON only.' },
    { role: 'user', content: `GOAL:\n${goal}${language ? `\n\nWrite the requirements in ${language}.` : ''}` },
  ];
}
function parseCriteria(text) {
  try {
    const o = JSON.parse(text);
    return (Array.isArray(o.criteria) ? o.criteria : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 300)).slice(0, 10);
  } catch {
    return [];
  }
}

/** The messages for one planning round. [rounds]: finished rounds; [missing]: what the last whole-goal check found missing. */
function planMessages({ goal, rounds, workers, missing = [], hint = '', language = '', latest = '', project = '', criteria = [] }) {
  const done = rounds.map((r) => `Round ${r.n}: ${r.title} [${r.role}] -> ${r.ok ? (r.verified ? 'done and checked' : 'done, not checked') : 'FAILED'}\n  ${r.summary}${r.problems && r.problems.length ? `\n  problems: ${r.problems.join('; ').slice(0, 300)}` : ''}`).join('\n');
  const user = [
    `GOAL OF THE JOB:\n${goal}`,
    criteria.length ? `REQUIREMENTS (the goal is met only when every one of them is true and shown by the evidence):\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}` : '',
    `Available workers: ${workers.join(', ')}.`,
    project,
    done ? `WHAT HAS BEEN DONE:\n${done}` : 'Nothing has been done yet.',
    latest ? `RESULT OF THE LAST ROUND IN FULL (copy what the next step needs into its inputs):\n${String(latest).slice(0, 3500)}` : '',
    missing.length ? `The last check of the whole goal found this missing:\n${missing.map((x) => `- ${x}`).join('\n')}` : '',
    hint,
    language ? `Write "summary", "why" and the step texts in ${language}.` : '',
  ].filter(Boolean).join('\n\n');
  return [{ role: 'system', content: PLANNER_SYSTEM }, { role: 'user', content: user }];
}

/** {status, summary, why, task|null}; null when the answer cannot be used. */
function parsePlan(text, workers) {
  try {
    const o = JSON.parse(text);
    if (!['continue', 'done', 'blocked'].includes(o.status)) return null;
    const out = { status: o.status, summary: String(o.summary || '').slice(0, 600), why: String(o.why || '').slice(0, 600), task: null };
    if (o.status === 'continue') {
      const n = o.next || {};
      if (!n.title || !n.goal) return null;
      // a worker that is not offered is replaced, not refused: the code writer becomes the agent when there is one, anything else the general worker
      const role = workers.includes(n.role) ? n.role : n.role === 'coder' && workers.includes('agent') ? 'agent' : workers.includes('general') ? 'general' : workers[0];
      const list = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.slice(0, 1500)).slice(0, 12) : []);
      out.task = { title: String(n.title).slice(0, 120), role, goal: String(n.goal).slice(0, 2000), inputs: list(n.inputs), acceptance: list(n.acceptance) };
    }
    return out;
  } catch {
    return null;
  }
}

const VERIFY_GOAL = 'Check, one by one, whether each requirement below is met by the project as it is now. For each one find the code that does it (ws_search, ws_read) and, when the test command is available, run it (ws_test). A requirement is met only if you saw the code or the test result that proves it; if a feature is missing, say so. Do not change any file. Answer with one line per requirement, exactly in the form "N. PASS - evidence" or "N. FAIL - what is missing", where N is the number of the requirement.';

/** The requirements that the verifier reported as FAIL, as "requirement: what is missing". Empty when all pass or the answer is not in the expected form. */
function parseVerification(text, criteria) {
  const failures = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(?:[-*]\s*)?(\d{1,2})[.)]\s*\**\s*(PASS|FAIL)\b\**\s*[-:–—]?\s*(.*)$/i.exec(line);
    if (m && m[2].toUpperCase() === 'FAIL') failures.push(`${criteria[Number(m[1]) - 1] || `requirement ${m[1]}`}: ${m[3].trim().slice(0, 200)}`);
  }
  return failures;
}

// Words that mean a step leaves something in the project or runs it: such a step is the agent's, whatever the planner wrote.
const FILE_WORK = /файл|file|\bкод|\bcode|тест|\btests?\b|модул|module|скрипт|script|реализ|implement|созда|create|напиш|write|запуст|\brun\b|исправ|\bfix\b|добав|\badd\b|измен|change|рефактор|refactor|парс|parse|сохран|save/i;

/** With the project agent on, a code or file step goes to the agent even when the planner chose a text-only worker. */
function routeRole(step, agentOn) {
  if (!agentOn || !step || step.role === 'agent' || step.role === 'operator') return step;
  return FILE_WORK.test(`${step.title} ${step.goal}`) ? { ...step, role: 'agent' } : step;
}

/** A step of the plan as a task for engine.run(). */
const taskOf = (step, replyLanguage) => ({ ...step, constraints: Array.isArray(step.constraints) ? step.constraints : [], output_format: 'a short report of what was done and found, with the facts the next step needs', language: 'none', tests: '', skill: 'none', reply_language: replyLanguage || '', source: '', subtasks: [], analysis: false });

/** Missions on disk: data/missions/<id>.json. */
function createMissionStore(dir) {
  const file = (id) => path.join(dir, `${id}.json`);
  const ok = (id) => /^[\w-]{4,40}$/.test(String(id));
  return {
    save(m) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file(m.id), JSON.stringify(m));
    },
    load(id) {
      if (!ok(id)) return null;
      try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch { return null; }
    },
    list() {
      try {
        return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return null; } })
          .filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map((m) => ({ id: m.id, goal: m.goal, status: m.status, rounds: m.rounds.length, createdAt: m.createdAt }));
      } catch { return []; }
    },
    remove(id) {
      if (ok(id)) try { fs.rmSync(file(id), { force: true }); } catch { /* gone already */ }
    },
  };
}

module.exports = { VERIFY_GOAL, parseVerification, routeRole, CRITERIA_SCHEMA, criteriaMessages, parseCriteria, PLAN_SCHEMA, PLANNER_SYSTEM, planMessages, parsePlan, taskOf, createMissionStore };
