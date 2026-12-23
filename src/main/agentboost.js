// Checklists for the project agent: which skills (checklists) fit a task, and the text block that carries them.
// Pure functions: no files, no network, no state. The engine calls them once when a run starts.

// Each word or pattern is one RegExp; a skill's score is how many of its patterns match the task text.
const SKILL_TRIGGERS = [
  { name: 'path-safety', words: [/путь/i, /path/i, /file/i, /файл/i, /каталог/i, /директори/i, /dir/i, /traversal/i, /симлинк/i, /symlink/i, /static/i, /serve/i, /resolve/i, /join/i, /корень/i, /root/i] },
  { name: 'refactor-preserve', words: [/refactor/i, /рефактор/i, /сжать/i, /сократи/i, /упрост/i, /condense/i, /shorten/i, /simplif/i, /clean ?up/i, /compact/i, /меньше строк/i, /строк кода/i, /lines of code/i] },
  { name: 'perf', words: [/slow/i, /медленн/i, /тормоз/i, /perf/i, /быстр/i, /оптимиз/i, /optimi/i, /сложност/i, /complexity/i, /O\(/i, /latency/i, /memory/i, /памят/i, /timeout/i] },
  { name: 'input-contract', words: [/function/i, /функци/i, /valid/i, /парс/i, /pars/i, /input/i, /вход/i, /аргумент/i, /argument/i, /null/i, /undefined/i, /edge/i, /краев/i, /api/i, /endpoint/i, /module/i, /модул/i, /export/i, /\.(js|ts|py|go|rs)\b/i] },
];

// Order used to break ties: the first one wins. input-contract always goes last (its words are very general).
const ORDER = SKILL_TRIGGERS.map((x) => x.name);

/**
 * The skills whose words match the task text: from [skills] only, only the four above, not in [disabled].
 * Sorted by number of matches (most first), ties by ORDER; input-contract always comes after the others.
 * Returns at most [max] skill objects (the objects of [skills]).
 */
function pickSkills({ text, skills, disabled = [], max = 2 } = {}) {
  if (!Array.isArray(skills)) return [];
  const str = String(text == null ? '' : text);
  const off = new Set(Array.isArray(disabled) ? disabled : []);
  const byName = new Map();
  for (const x of skills) if (x && typeof x.name === 'string') byName.set(x.name, x);
  const hits = [];
  for (const trig of SKILL_TRIGGERS) {
    const skill = byName.get(trig.name);
    if (!skill || off.has(trig.name)) continue;
    const count = trig.words.filter((re) => re.test(str)).length;
    if (count >= 1) hits.push({ skill, count, order: ORDER.indexOf(trig.name), low: trig.name === 'input-contract' ? 1 : 0 });
  }
  hits.sort((a, b) => (a.low - b.low) || (b.count - a.count) || (a.order - b.order));
  const n = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 2;
  return hits.slice(0, n).map((h) => h.skill);
}

/** The text block for the system prompt: '' when nothing was picked. Each body is cut to [perMax] characters. */
function checklistBlock(picked, perMax = 900) {
  if (!Array.isArray(picked) || !picked.length) return '';
  const parts = picked.map((s) => `### ${s.name}\n${String(s.body || '').slice(0, perMax)}`);
  return `Checklists for this task (check each point against your work before you report):\n${parts.join('\n')}`;
}

// Bug-fix tasks: the test that reproduces the bug is written first.
const BUG_RE = /(баг|ошибк|не работает|падает|сломан|исправ|почин|воспроизв|bug|fix|broken|crash|fails?|regression|issue|wrong|incorrect)/i;
/** True when the task text speaks of a bug to fix. */
function isBugTask(text) {
  return BUG_RE.test(String(text == null ? '' : text));
}

// with the audit on, the test-first demand needs a request to repair something: a task that only speaks of errors
// (a checker that finds them, data with a broken counter) has nothing to reproduce
const FIX_RE = /(исправ|почин|пофикс|виправ|полагод|не работает|не працює|перестал[аои]? работать|крашится|вылетает|\bfix|\brepair|\bdebug|does(n't| not) work|\bbroken\b|\bcrashes\b)/i;
/** True when the task text asks to repair something that does not work. */
function isFixRequest(text) {
  return FIX_RE.test(String(text == null ? '' : text));
}

// the own test that is run again and again and never passes
const OWN_TEST_RUNS = 8;
const DROP_TEST_NUDGE = (file) => `You have run your own test ${file} ${OWN_TEST_RUNS} times and it has not passed once. Throw this test away and write a simpler one: check the behaviour the task asks for with the least setup, without imitating the whole environment.`;

/** Counts the runs of each own test file that did not pass, in a row; returns the file once per task when one reaches the limit. */
function createOwnTestRuns() {
  const red = new Map();
  let told = false;
  return (command, ok, own) => {
    for (const file of own) {
      const base = String(file).replace(/^.*[\\/]/, '');
      const stem = base.replace(/\.[^.]+$/, '');
      const names = String(command).split(/[\s"'\\/]+/);
      if (!names.some((n) => n === base || n === stem || n.split(/[.:]/).includes(stem))) continue;
      red.set(file, ok ? 0 : (red.get(file) || 0) + 1);
      if (!told && red.get(file) >= OWN_TEST_RUNS) { told = true; return file; }
    }
    return null;
  };
}

const BUG_FIRST_TEXT = 'For a bug: FIRST write a test that reproduces it and run it (it must fail). Take the expected value for your own test from the oracle: run the OLD code on the example, or read it in the task text — never from your head. Name your scratch test files *.tmp.test.js so they can be removed; a test that should stay in the project gets a normal name.';

const ORACLE_NUDGE = (file) => `You edited your own test ${file} three times in a row. Stop editing it: check the EXPECTATION of the test against the oracle (run the old code on that input, or re-read the task text) — if the hidden logic of the code looks right, the expectation is wrong, not the code.`;

const TMP_TEST_RE = /\.tmp\.test\.[cm]?[jt]s$/;
/** A scratch test the agent named *.tmp.test.js: it is removed before the report. */
function isTmpTest(p) {
  return TMP_TEST_RE.test(String(p == null ? '' : p));
}

const TEST_FILE_RE = /(\.|_)(test|spec)\.[cm]?[jt]s$|(^|\/)test_[^/]+\.py$|_test\.py$|(^|\/)(test|tests|__tests__)\//;
/** A test file by name, or a file in a test/, tests/ or __tests__ folder. */
function isTestPath(p) {
  return TEST_FILE_RE.test(String(p == null ? '' : p));
}

/**
 * Follows the test files the agent creates in one run. onEdit(path, created) gets each edit of a file;
 * it returns 'oracle' on the third edit in a row of the same test file the agent itself created (once per file),
 * and any edit of another file breaks the row.
 */
function createOwnTestTracker() {
  const created = new Set(); // test files the agent created in this run
  const notified = new Set(); // files already sent the oracle nudge
  let lastPath = null;
  let run = 0;
  return {
    onEdit(p, isNew) {
      if (isNew && isTestPath(p)) created.add(p);
      if (!created.has(p)) { lastPath = null; run = 0; return null; }
      run = lastPath === p ? run + 1 : 1;
      lastPath = p;
      if (run === 3 && !notified.has(p)) { notified.add(p); return 'oracle'; }
      return null;
    },
    tmp: () => [...created].filter((p) => isTmpTest(p)),
    own: () => [...created],
    streak: (p) => (lastPath === p ? run : 0),
    drop: (p) => { created.delete(p); },
  };
}

module.exports = { isFixRequest, createOwnTestRuns, DROP_TEST_NUDGE, SKILL_TRIGGERS, pickSkills, checklistBlock, isBugTask, BUG_FIRST_TEXT, ORACLE_NUDGE, TMP_TEST_RE, isTmpTest, isTestPath, createOwnTestTracker };
