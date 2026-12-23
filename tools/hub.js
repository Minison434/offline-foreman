#!/usr/bin/env node
// Console entry to the OfflineForeman engine, for scripts and other programs on this computer.
// It runs the same engine as the window: the same protection settings (data/security.json), the same secret scan,
// the same queue for the graphics card (data/gpu.lock, shared with the window), the same checks and reviewer.
// No window, no dialogs: nothing here edits files or runs commands (the project agent and the operator need the window).
//
//   node tools/hub.js models
//   node tools/hub.js ask  "<text>" [--model name] [--think]     talk straight to one model (default: the general worker)
//   node tools/hub.js task "<text>"                              manager writes the task, a worker does it, the reviewer checks
//   node tools/hub.js mission "<goal>"                           several rounds towards a bigger goal (text results only)
// Options: --json (one JSON object on stdout), --file path (text file appended to the request, repeatable), --force (send even if
// the secret scan only warns). Progress goes to stderr. Exit codes: 0 done, 1 error, 2 the manager has questions, 3 blocked by protection.
const fs = require('fs');
const path = require('path');
const settingsStore = require('../src/main/settings');
const skillStore = require('../src/main/skills');
const { listModels, systemOne } = require('../src/main/ollama');
const { createEngine } = require('../src/main/engine');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.HUB_DATA_DIR || path.join(ROOT, 'data');
const SKILLS_DIR = process.env.HUB_SKILLS_DIR || path.join(ROOT, 'skills');
const SETTINGS_FILE = path.join(DATA_DIR, 'security.json');

/** Splits argv into {command, text, opts}. Flags may come anywhere; the first plain words after the command are the text. */
function parseArgs(argv) {
  const opts = { files: [] };
  const words = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--force' || a === '--think') opts[a.slice(2)] = true;
    else if (a === '--model' || a === '--file') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return { error: `${a} needs a value` };
      i += 1;
      if (a === '--file') opts.files.push(v);
      else opts.model = v;
    } else if (a.startsWith('--')) return { error: `unknown option ${a}` };
    else words.push(a);
  }
  const [command, ...rest] = words;
  return { command, text: rest.join(' ').trim(), opts };
}

/** Text of the --file arguments, each under a heading with its name; throws on an unreadable file. */
function readFiles(files) {
  return files.map((f) => {
    const text = fs.readFileSync(path.resolve(f), 'utf8');
    return `\n\n--- ${path.basename(f)} ---\n${text}`;
  }).join('');
}

function makeEngine(current) {
  const missionDir = path.join(DATA_DIR, 'missions');
  return createEngine({
    decider: (state, questions) => systemOne(current.values.decisionModel, state, questions, current.values),
    missionStore: require('../src/main/mission').createMissionStore(missionDir),
    journal: require('../src/main/journal').createJournal(path.join(DATA_DIR, 'journal.json')),
    getSettings: () => current.values,
    dataDir: DATA_DIR,
    getSkills: () => skillStore.loadSkills(SKILLS_DIR).skills.filter((s) => !current.values.disabledSkills.includes(s.name)),
  });
}

function printResult(result, opts, human) {
  if (opts.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else process.stdout.write(`${human}\n`);
}

async function main(argv, io = {}) {
  const log = io.log || ((m) => process.stderr.write(`${m}\n`));
  const parsed = parseArgs(argv);
  if (parsed.error) { log(parsed.error); return 1; }
  const { command, opts } = parsed;
  let { text } = parsed;
  const current = settingsStore.load(SETTINGS_FILE);
  const settings = current.values;

  if (command === 'models') {
    const res = await listModels(settings);
    if (!res.ok) { log(`Ollama: ${res.error}`); return 1; }
    printResult({ ok: true, models: res.models }, opts, res.models.map((m) => `${m.name}  ${m.params}  ${m.sizeGb} GB  ${m.capabilities.join(',')}`).join('\n'));
    return 0;
  }
  if (!['ask', 'task', 'mission'].includes(command || '')) {
    log('usage: node tools/hub.js models | ask "<text>" | task "<text>" | mission "<goal>"  [--model name] [--file path] [--json] [--force]');
    return 1;
  }
  if (!text) { log('the text is empty'); return 1; }
  try {
    text += readFiles(opts.files);
  } catch (e) {
    log(`cannot read a file: ${e.message}`);
    return 1;
  }

  const engine = makeEngine(current);
  const progress = (e) => {
    if (e.type === 'status') log(`[${e.message}]`);
    else if (e.type === 'mission' && e.phase) log(`[mission ${e.phase}${e.message ? `: ${e.message}` : ''}]`);
  };

  if (command === 'ask') {
    const model = opts.model || settings.generalModel;
    const res = await engine.direct({ model, text, force: Boolean(opts.force), think: Boolean(opts.think) }, progress);
    if (res.secrets) {
      log(`${res.blocked ? 'blocked' : 'warning'}: the request seems to contain ${res.secrets.join(', ')}${res.blocked ? '' : ' (use --force to send anyway)'}`);
      printResult({ ok: false, secrets: res.secrets, blocked: res.blocked }, opts, '');
      return 3;
    }
    if (res.error) { log(res.error); printResult({ ok: false, error: res.error }, opts, ''); return 1; }
    printResult({ ok: true, model: res.model, content: res.content }, opts, res.content);
    return 0;
  }

  if (command === 'task') {
    const sent = await engine.send(text, { force: Boolean(opts.force) });
    if (sent.secrets) {
      log(`${sent.blocked ? 'blocked' : 'warning'}: the request seems to contain ${sent.secrets.join(', ')}${sent.blocked ? '' : ' (use --force to send anyway)'}`);
      printResult({ ok: false, secrets: sent.secrets, blocked: sent.blocked }, opts, '');
      return 3;
    }
    if (sent.error) { log(sent.error); printResult({ ok: false, error: sent.error }, opts, ''); return 1; }
    if (!sent.ready || !sent.task) {
      printResult({ ok: false, needsMoreInfo: true, reply: sent.reply }, opts, `The manager has questions:\n${sent.reply}`);
      return 2;
    }
    log(`[task: ${sent.task.title}, worker: ${sent.task.role}]`);
    let outcome = null;
    await engine.run(sent.task, (e) => { progress(e); if (e.type === 'done' || e.type === 'error') outcome = e; });
    if (!outcome || outcome.type === 'error') {
      const message = outcome ? outcome.message : 'no result';
      log(message);
      printResult({ ok: false, task: sent.task, error: message }, opts, '');
      return 1;
    }
    printResult({ ok: true, task: sent.task, model: outcome.model, verified: Boolean(outcome.verified), checked: Boolean(outcome.checked), problems: outcome.problems || [], content: outcome.content }, opts, outcome.content);
    return 0;
  }

  // mission
  let last = null;
  let doneText = '';
  await engine.mission({ goal: text }, (e) => {
    progress(e);
    if (e.type === 'mission') last = e;
    if (e.type === 'done') doneText = e.content;
  });
  const failed = !last || last.phase === 'error';
  printResult({ ok: !failed, phase: last && last.phase, message: last && last.message, result: doneText || (last && last.summary) || '' }, opts,
    failed ? `Mission failed: ${(last && last.message) || 'no result'}` : `${doneText || (last && (last.summary || last.message)) || 'Mission finished.'}`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
}

module.exports = { parseArgs, readFiles, main };
