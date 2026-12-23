// Project rules: the instructions a project keeps for its agents (AGENTS.md, CLAUDE.md or .localhub/rules.md in the project folder).
// The first of AGENTS.md / CLAUDE.md / .localhub/rules.md that exists is read, and .localhub/rules.md is added after it.
// The agent can add a line to the "## Learned" section of .localhub/rules.md (appendLearned).
const fs = require('fs');
const path = require('path');

const RULES_DIR = '.localhub';
const RULES_FILE = `${RULES_DIR}/rules.md`;
const FIRST_CHOICES = ['AGENTS.md', 'CLAUDE.md', RULES_FILE];
const LEARNED_HEADING = '## Learned';
const LEARNED_MAX = 300; // characters of one learned line

const exists = (file) => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};

const cutMark = (rel, n) => `[${rel} truncated: ${n} characters not shown; read it with ws_read]`;

/** The first [room] characters of a section, marked when something is left out. */
function head(rel, section, room) {
  if (section.length <= room) return section;
  return `${section.slice(0, room)}\n${cutMark(rel, section.length - room)}`;
}

/** The section of rules.md with its END kept (the newest "## Learned" lines are there), marked before the kept part. */
function tail(rel, section, room) {
  if (section.length <= room) return section;
  const title = `## ${rel}\n`;
  const body = section.slice(title.length);
  const keep = Math.max(0, room - title.length);
  return `${title}${cutMark(rel, body.length - keep)}\n${body.slice(body.length - keep)}`;
}

/** Cuts so that rules.md keeps at least half of [limit]; the marks are not counted in the limit. */
function cutKeepingLocal(files, sections, limit) {
  if (files.length < 2) return head(files[0], sections[0], limit);
  const [first, local] = sections;
  const room = limit - 2; // the empty line between the two
  const localRoom = Math.min(local.length, Math.max(Math.floor(limit / 2), room - first.length));
  return `${head(files[0], first, Math.max(0, room - localRoom))}\n\n${tail(files[1], local, localRoom)}`;
}

/**
 * The rules of the project in [root]: {text, files, truncated}. Text is at most [limit] characters (plus the marks).
 * [keepLocal]: when cutting, keep the end of .localhub/rules.md instead of cutting it off with the rest.
 */
function loadRules(root, { limit = 6000, keepLocal = false } = {}) {
  const abs = (rel) => path.join(root, ...rel.split('/'));
  const first = FIRST_CHOICES.find((rel) => exists(abs(rel)));
  const files = [];
  if (first) files.push(first);
  if (first !== RULES_FILE && exists(abs(RULES_FILE))) files.push(RULES_FILE);
  if (!files.length) return { text: '', files: [], truncated: false };
  const sections = files.map((rel) => `## ${rel}\n${fs.readFileSync(abs(rel), 'utf8').trim()}`);
  const full = sections.join('\n\n');
  if (full.length <= limit) return { text: full, files, truncated: false };
  if (keepLocal) return { text: cutKeepingLocal(files, sections, limit), files, truncated: true };
  return { text: `${full.slice(0, limit)}\n[rules truncated: ${full.length - limit} more characters]`, files, truncated: true };
}

/** The block for the agent's prompt, or '' when there are no rules. */
function rulesBlock(r) {
  if (!r || !r.text) return '';
  return `Project rules (from ${r.files.join(', ')}; follow them):\n${r.text}`;
}

/** Adds [text] as one line at the end of the "## Learned" section of .localhub/rules.md (the file and the section are made when missing). */
function appendLearned(root, text) {
  const file = path.join(root, ...RULES_FILE.split('/'));
  const line = String(text || '').replace(/\s+/g, ' ').trim().slice(0, LEARNED_MAX);
  if (!line) return { ok: false, path: file };
  const content = exists(file) ? fs.readFileSync(file, 'utf8') : '# Project rules\n\n';
  const lines = content.replace(/\s+$/, '').split('\n');
  const item = `- ${line}`;
  let heading = lines.findIndex((l) => l.trim() === LEARNED_HEADING);
  if (heading < 0) {
    lines.push('', LEARNED_HEADING);
    heading = lines.length - 1;
  }
  let end = lines.length;
  for (let i = heading + 1; i < lines.length; i += 1) {
    if (/^## /.test(lines[i])) { end = i; break; }
  }
  if (lines.slice(heading + 1, end).some((l) => l.trim() === item)) return { ok: true, path: file, result: 'already' };
  let at = heading + 1;
  for (let i = heading + 1; i < end; i += 1) {
    if (lines[i].trim()) at = i + 1;
  }
  lines.splice(at, 0, item);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return { ok: true, path: file, result: 'added' };
}

module.exports = { RULES_FILE, FIRST_CHOICES, loadRules, rulesBlock, appendLearned };
