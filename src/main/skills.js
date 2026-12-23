// Skills: instruction files the owner can read and edit. skills/<name>/SKILL.md =
//   ---
//   name: code-review
//   description: when to use it, one or two sentences (the manager reads this to choose)
//   role: coder | general | any
//   ---
//   instructions for the worker (plain text or markdown)
// The manager picks a skill by its description; the worker gets the instructions in its system prompt.
const fs = require('fs');
const path = require('path');

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ROLES = ['coder', 'general', 'any'];
const MAX_BODY = 8000;
const MAX_DESC = 400;

/** Splits SKILL.md text into {meta, body}; null when the front matter is missing or incomplete. */
function parseSkill(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text));
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  const body = m[2].trim();
  if (!NAME.test(meta.name || '') || !meta.description || !body) return null;
  return {
    name: meta.name,
    description: meta.description.slice(0, MAX_DESC),
    role: ROLES.includes(meta.role) ? meta.role : 'any',
    body: body.slice(0, MAX_BODY),
  };
}

/**
 * Problems of a skill file that the loader would silently forgive (an unknown role becomes "any", a long description is cut),
 * so that whoever writes a skill, a person or the project agent, can fix them. Empty list = the file is fine.
 */
function skillProblems(text, folder) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text));
  if (!m) return ['the file must start with a front matter block: ---, then name:, description:, role:, then ---'];
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  const out = [];
  if (!NAME.test(meta.name || '')) out.push('name must be lowercase letters, digits and dashes (up to 40 characters)');
  else if (folder && meta.name !== folder) out.push(`name "${meta.name}" must equal the folder name "${folder}"`);
  if (!meta.description) out.push('description is missing (say when the skill should be used)');
  else if (meta.description.length > MAX_DESC) out.push(`description is longer than ${MAX_DESC} characters`);
  if (!ROLES.includes(meta.role)) out.push(`role must be one of: ${ROLES.join(', ')} (it is "${meta.role || ''}")`);
  if (m[2].trim().length < 60) out.push('the instructions are too short to be useful');
  return out;
}

/** All valid skills in [dir], sorted by name. A folder with a broken SKILL.md is reported in [problems], not loaded. */
function loadSkills(dir) {
  const skills = [];
  const problems = [];
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return { skills, problems };
  }
  for (const folder of names.sort()) {
    const file = path.join(dir, folder, 'SKILL.md');
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const s = parseSkill(text);
    if (!s) problems.push(`${folder}: SKILL.md needs name, description and instructions`);
    else if (s.name !== folder) problems.push(`${folder}: name "${s.name}" must match the folder name`);
    else skills.push({ ...s, text });
  }
  return { skills, problems };
}

/** Saves a skill's text after checking it. Returns {ok} or {ok:false, error}. */
function saveSkill(dir, name, text) {
  if (!NAME.test(String(name))) return { ok: false, error: 'name: lowercase letters, digits and dashes, up to 40 characters' };
  if (typeof text !== 'string' || text.length > MAX_BODY + 2000) return { ok: false, error: 'text is empty or too long' };
  const s = parseSkill(text);
  if (!s) return { ok: false, error: 'needs a front matter block with name, description and then the instructions' };
  if (s.name !== name) return { ok: false, error: `name in the text must be "${name}"` };
  try {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'SKILL.md'), text, 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/** Starting text for a new skill. */
function skillTemplate(name) {
  return `---\nname: ${name}\ndescription: Say when this skill should be used.\nrole: any\n---\nWrite what the worker must do, step by step, and what the answer must look like.\n`;
}

/** The catalog line list the manager reads. */
function catalog(skills) {
  return skills.map((s) => `- ${s.name} (${s.role}): ${s.description}`).join('\n');
}

module.exports = { skillProblems, parseSkill, loadSkills, saveSkill, skillTemplate, catalog, NAME };
