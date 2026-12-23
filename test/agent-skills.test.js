const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const { loadSkills } = require('../src/main/skills');

const root = path.join(__dirname, '..');
const realSkills = () => loadSkills(path.join(root, 'skills')).skills;
const TASK = { title: 'T', role: 'agent', goal: 'Say hello.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const PATH_TASK = { ...TASK, title: 'Static files', goal: 'Resolve the requested path inside the static folder so a file cannot leave it.' };
const CHECK = 'Checklists for this task';

function run({ task, getSkills }) {
  const agentSeen = [];
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [],
    readText: () => '', run: async () => ({ ok: true, result: 'ok' }),
  };
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentSecondReview: false }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'askills-')),
    getSkills,
    chat: async (req) => {
      agentSeen.push(req.messages);
      return { content: 'Done.' };
    },
  });
  const events = [];
  return { eng, agentSeen, events, go: () => eng.run(task, (e) => events.push(e)) };
}

test('a task about a path gets the path-safety checklist in the system message, and a skills event', async () => {
  const r = run({ task: PATH_TASK, getSkills: realSkills });
  await r.go();
  const system = String(r.agentSeen[0][0].content);
  assert.strictEqual(r.agentSeen[0][0].role, 'system');
  assert.match(system, /### path-safety\n/);
  assert.match(system, /Checklists for this task/);
  assert.match(system, /Reject anything that is not a non-empty string/);
  const ev = r.events.filter((e) => e.type === 'skills');
  assert.strictEqual(ev.length, 1);
  assert.deepStrictEqual(ev[0].names, ['path-safety']);
  assert.strictEqual(r.events.at(-1).type, 'done');
});

test('a task without keywords gets no checklist block and no skills event', async () => {
  const r = run({ task: TASK, getSkills: realSkills });
  await r.go();
  for (const m of r.agentSeen[0]) assert.doesNotMatch(String(m.content), new RegExp(CHECK));
  assert.strictEqual(r.events.filter((e) => e.type === 'skills').length, 0);
  assert.strictEqual(r.events.at(-1).type, 'done');
});

test('an empty skill list gives no checklist block and the run still finishes', async () => {
  const r = run({ task: PATH_TASK, getSkills: () => [] });
  await r.go();
  assert.doesNotMatch(String(r.agentSeen[0][0].content), new RegExp(CHECK));
  assert.strictEqual(r.events.filter((e) => e.type === 'skills').length, 0);
  assert.strictEqual(r.events.at(-1).type, 'done');
});

test('the real skill folder has the four checklists with bodies of 300 to 900 characters', () => {
  const names = ['input-contract', 'path-safety', 'refactor-preserve', 'perf'];
  const { skills, problems } = loadSkills(path.join(root, 'skills'));
  assert.deepStrictEqual(problems, []);
  for (const n of names) {
    const s = skills.find((x) => x.name === n);
    assert.ok(s, n);
    assert.strictEqual(s.role, 'coder');
    assert.ok(s.body.length >= 300 && s.body.length <= 900, `${n} body ${s.body.length}`);
  }
});
