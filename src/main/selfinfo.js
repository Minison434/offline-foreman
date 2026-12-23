// "About OfflineForeman": live facts the manager gets with every request, so it answers questions about itself from facts
// and warns before a task whose result cannot be checked. Built by the app, not guessed by the model.

const { indexLines, detailLines } = require('./capabilities');

const LIMITS = [
  'WEB',
  'There is no control of the mouse and keyboard, no shell commands and no deleting of files; files are written only by the project agent, inside the project folder, when that is switched on.',
  'Tests can run only for the languages listed as runnable; code in other languages is delivered unchecked.',
  'Models run on one 16 GB graphics card; only one model is in memory at a time, switching costs 5-15 s.',
];

/** Percent with no decimals, or "-" when there is nothing to count. */
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '-');

/**
 * Statistics of finished tasks per role: how many, how many verified, verified on the first attempt, critic verdicts,
 * average time. [tasks] are the task log records.
 */
function statsOf(tasks) {
  const by = {};
  for (const t of tasks) {
    if (t.status !== 'done' && t.status !== 'failed') continue;
    const key = t.role === 'coder' && t.language && t.language !== 'none' ? `coder (${t.language})` : t.role || 'unknown';
    const s = (by[key] = by[key] || { n: 0, failed: 0, verified: 0, firstTry: 0, criticYes: 0, criticPartly: 0, criticNo: 0, secs: 0, timed: 0 });
    s.n += 1;
    if (t.status === 'failed') s.failed += 1;
    if (t.verified) s.verified += 1;
    if (t.verified && t.attempts === 1) s.firstTry += 1;
    if (t.critic === 'yes') s.criticYes += 1;
    if (t.critic === 'partly') s.criticPartly += 1;
    if (t.critic === 'no') s.criticNo += 1;
    if (typeof t.secs === 'number') { s.secs += t.secs; s.timed += 1; }
  }
  return by;
}

function statsText(by) {
  const rows = Object.entries(by);
  if (!rows.length) return 'No finished tasks yet in this project, so there is no track record: say so when asked how reliable you are.';
  return rows.map(([role, s]) => `- ${role}: ${s.n} task(s); verified ${pct(s.verified, s.n)}, verified on the first attempt ${pct(s.firstTry, s.n)}, failed ${pct(s.failed, s.n)}; critic: done ${s.criticYes}, partly ${s.criticPartly}, not done ${s.criticNo}; average ${s.timed ? Math.round(s.secs / s.timed) : '-'} s`).join('\n');
}

/**
 * The block for the manager prompt. [info]: {models, loaded, gpu, settings, runnable}; [stats]: statsOf(...);
 * [learned]: capabilities added after verification.
 */
function selfBlock(info, stats, learned = [], question = '') {
  if (!info) return '';
  const s = info.settings || {};
  const on = (v) => (v ? 'on' : 'off');
  const lines = [
    'ABOUT THE HUB (live facts from the app; answer questions about yourself from this block):',
    `Models installed: ${(info.models || []).map((m) => `${m.name} (${m.sizeGb} GB${m.capabilities && m.capabilities.length ? `, ${m.capabilities.join('/')}` : ''})`).join('; ') || 'unknown'}.`,
    `Loaded in memory now: ${(info.loaded || []).map((m) => `${m.name} ${m.vramGb} GB`).join('; ') || 'none'}.`,
    info.gpu ? `Graphics card: ${info.gpu.name}, video memory used ${(info.gpu.usedMb / 1024).toFixed(1)} of ${(info.gpu.totalMb / 1024).toFixed(1)} GB, free ${((info.gpu.totalMb - info.gpu.usedMb) / 1024).toFixed(1)} GB.` : 'Graphics card: no data.',
    `Roles: manager ${s.managerModel}, coder ${s.coderModel}, general ${s.generalModel}, reviewer ${s.reviewerModel}, operator ${s.operatorModel}, project agent ${s.agentModel}.`,
    `Switches: tests on code ${on(s.allowTestRun)}, data scripts ${on(s.allowDataRun)}, operator acting on the computer ${on(s.allowComputerActions)}, reading files ${on(s.allowFileRead)}, project agent ${s.workspaceFolder && s.allowFileRead ? `on (folder ${s.workspaceFolder}; changing files ${on(s.allowWorkspaceEdit)}; tests ${on(s.allowWorkspaceCommand && s.workspaceTestCommand)})` : 'off'}, reviewer ${on(s.reviewEnabled)}, critic ${on(s.criticEnabled)}, project memory ${on(s.memoryEnabled)}; attempts per task ${s.maxFixAttempts}; largest context ${s.contextTokens} tokens.`,
    `Tests can run for: ${(info.runnable || []).join(', ') || 'no language'}.`,
    `Features (each with its state; answer "can you / how do I" questions from here and from the details below):\n${indexLines(s).join('\n')}`,
    ...(detailLines(question, s).length ? [`Details for this question:\n${detailLines(question, s).join('\n')}`] : []),
    `General limits:\n${LIMITS.map((x) => `- ${x === 'WEB' ? (s.webSearchEnabled ? 'Web research is on: the operator can search the web and read public pages as text (no logins or forms; JavaScript-only pages may come out empty) and report with sources.' : 'Web research is off: the operator only opens a search or a site in the person\'s browser and cannot read the pages.') : x}`).join('\n')}`,
    `Track record in this project:\n${statsText(stats || {})}`,
  ];
  if (learned.length) lines.push(`Abilities added after verification:\n${learned.map((c) => `- ${c.name}: ${c.description} (verified ${c.verifiedAt.slice(0, 10)}, ${c.passed}/${c.total} checks passed)`).join('\n')}`);
  return lines.join('\n');
}

module.exports = { selfBlock, statsOf, statsText, LIMITS };
