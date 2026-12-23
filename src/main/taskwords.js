'use strict';
// the person's own words are the main source of an agent task. The manager's retelling is short and second:
// it is where requirements were lost, a language was changed and a file name was misspelled. Pure functions, apart from
// looking whether a file is in the project folder.
const fs = require('fs');
const path = require('path');
const { estimateTokens } = require('./context');
const { NAME_RE } = require('./fileroute');

const HEAD = 'THE PERSON\'S OWN WORDS (the main source of this task, in full; where a retelling differs from them, believe these words):';
const STEP = 'This run is one step of that request: the step is given under CURRENT STEP.';
const CUT = '\n\n[... the middle of the message is left out: it does not fit the window ...]\n\n';
const SHARE = 0.4; // of the window, in tokens: the most the words may take
const GOAL_MAX = 600;

const tokensOf = (text) => estimateTokens([{ content: text }]);

/** The words whole, or their start and their end when they would take more than SHARE of the window. The end is never lost. */
function capWords(words, window) {
  const text = String(words || '');
  const max = Math.max(1500, Math.floor((Number(window) || 16384) * SHARE));
  const total = tokensOf(text);
  if (total <= max) return text;
  const chars = Math.floor((text.length * max) / total) - CUT.length;
  const head = Math.floor(chars * 0.5);
  return `${text.slice(0, head)}${CUT}${text.slice(text.length - (chars - head))}`;
}

/** What the checks of the agent take the rules and the quotes from. Without owner words: the task as it was. */
function statementOf(task, window) {
  if (!task.owner_words) return [task.title, task.goal, task.source].filter(Boolean).join('\n');
  const parts = [capWords(task.owner_words, window), attachedOf(task, window)];
  if (task.step) parts.push(`CURRENT STEP: ${task.title}. ${task.goal}`);
  return parts.filter(Boolean).join('\n\n');
}

/** The attached text that the owner words do not already hold. */
function attachedOf(task, window) {
  const source = String(task.source || '');
  const words = String(task.owner_words || '');
  if (!source || words.includes(source)) return '';
  const rest = words && source.startsWith(words) ? source.slice(words.length).trim() : source;
  return rest ? capWords(rest, window) : '';
}

/** The first user message of the agent for a task with owner words. */
function ownerMessage(task, window) {
  const list = (label, items) => (items && items.length ? `\n\n${label}:\n${items.map((x) => `- ${x}`).join('\n')}` : '');
  const attached = attachedOf(task, window);
  return `${HEAD}\n<<<\n${capWords(task.owner_words, window)}\n>>>\n\n`
    + (task.step ? `${STEP}\n\nCURRENT STEP: ${task.title}\n\nGOAL: ${task.goal}` : `TASK: ${task.title}\n\nGOAL (a short retelling): ${task.goal}`)
    + list('INPUTS', task.inputs)
    + (attached ? `\n\nATTACHED TEXT:\n${attached}` : '')
    + (task.reply_language ? `\n\nANSWER LANGUAGE: ${task.reply_language} (your report to the person; texts inside files are written in the language the person asked for)` : '');
}

/** Edit distance, stopped as soon as it is over [max]. */
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const namesIn = (text) => [...String(text || '').matchAll(NAME_RE)].map((m) => m[1]);
const baseOf = (n) => n.split(/[\\/]/).pop().toLowerCase();

/**
 * The manager's retelling without file names of its own: a name that is neither in the person's words nor in the project
 * is put back to the named one it is a misspelling of, or taken out. The goal stays short.
 */
function cleanRetelling(task, words, root) {
  const said = namesIn(words);
  const lower = String(words || '').toLowerCase();
  const real = (name) => Boolean(root) && fs.existsSync(path.resolve(root, name.replace(/\\/g, '/')));
  const fix = (text) => String(text).replace(NAME_RE, (name) => {
    const base = baseOf(name);
    // said as a whole name: "ametki.md" is not said by "zametki.md"
    const whole = new RegExp(`(?<![\\p{L}\\p{N}_.-])${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u');
    if (whole.test(lower) || real(name)) return name;
    const stem = (b) => b.replace(/\.[^.]*$/, '');
    const near = said.find((x) => path.extname(x).toLowerCase() === path.extname(name).toLowerCase() && distance(stem(baseOf(x)), stem(base), 2) <= Math.min(2, Math.floor(stem(baseOf(x)).length / 4)));
    return near || 'a new file';
  });
  const goal = fix(task.goal);
  return {
    ...task,
    title: fix(task.title),
    goal: goal.length > GOAL_MAX ? `${goal.slice(0, GOAL_MAX)}…` : goal,
    inputs: task.inputs.map(fix),
    constraints: task.constraints.map(fix),
    acceptance: task.acceptance.map(fix),
  };
}

module.exports = { capWords, statementOf, ownerMessage, cleanRetelling, attachedOf };
