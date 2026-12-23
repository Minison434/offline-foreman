// The project tests run once more when the agent wants to stop: a report must not claim success over red tests. No model
// calls; running the tests and hiding files are given by the caller.

const BACK_TAIL = 1500; // characters of test output sent back to the model
const NOTE_TAIL = 600; // characters of test output in the note for the final report

const tail = (text, n) => String(text ?? '').slice(-n);

function backText({ result, onlyOwn, own }) {
  const head = `The tests are red at the end of the work. The end of the output:\n${tail(result, BACK_TAIL)}\n\n`;
  if (onlyOwn) {
    return `${head}The only failing tests are in the files YOU created (${own.join(', ')}); the other tests of the project pass. The test itself may be wrong: check it against the task statement and fix whichever is wrong, the test or the code. Do not bend the check to fit the faulty behaviour, and do not delete or weaken an assertion just to get green. Then report.`;
  }
  return `${head}Fix it, then report. Change a test that existed before the task only if the task statement requires it (it says the test is wrong, or asks for behaviour the test contradicts). Do not delete or weaken an assertion just to get green.`;
}

/**
 * run() -> Promise<{ok, result}>; hideFiles(paths) -> restore(); ownTests() -> test files the agent created;
 * enabled() -> tests are available and the agent changed something.
 */
function createStopTests({ run, hideFiles, ownTests, enabled }) {
  let last = null; // {ok, result, onlyOwn, own} of the last run
  let returned = false; // the work is sent back only once
  const stuck = new Set(); // hidden files that could not be given back

  async function greenWithout(paths, left) {
    const restore = await hideFiles(paths);
    try {
      return !!(await run()).ok;
    } finally {
      for (const p of (await restore()) || []) { left.push(p); stuck.add(p); }
    }
  }

  async function atStop({ canReturn } = {}) {
    if (!enabled()) return { ran: false, back: null };
    const r = await run();
    last = { ok: !!r.ok, timedOut: !!r.timedOut, result: String(r.result ?? ''), onlyOwn: false, own: [] };
    const left = [];
    const red = !last.ok && !last.timedOut; // a run stopped at the time limit says nothing about the work
    if (red) {
      last.own = [...(ownTests() || [])];
      if (last.own.length) last.onlyOwn = await greenWithout(last.own, left);
    }
    let back = null;
    if (red && canReturn && !returned) {
      returned = true;
      back = backText(last);
    }
    return { ran: true, ok: last.ok, timedOut: last.timedOut, result: last.result, onlyOwn: last.onlyOwn, back, left };
  }

  const TEXTS = {
    Russian: { late: 'Тесты проекта при остановке не уложились во время (красные ли они, неизвестно)', own: (n) => `падают только Ваши новые тесты: ${n}`, all: 'тесты проекта падают', red: (w) => `Тесты при остановке красные (${w})`, hidden: (n) => `Файлы, спрятанные на время прогона, вернуть не удалось (копия каждого лежит как <имя>.hub-off): ${n}.` },
    Ukrainian: { late: 'Тести проєкту при зупинці не вклалися в час (чи червоні вони, невідомо)', own: (n) => `падають лише нові тести: ${n}`, all: 'тести проєкту падають', red: (w) => `Тести при зупинці червоні (${w})`, hidden: (n) => `Файли, сховані на час прогону, повернути не вдалося (копія кожного лежить як <ім'я>.hub-off): ${n}.` },
    English: { late: 'The project tests did not finish in time at the stop (not known to be red)', own: (n) => `only your own new test(s) ${n} fail`, all: 'project tests fail', red: (w) => `Tests are RED at the stop (${w})`, hidden: (n) => `Files hidden for a test run could not be given back (each is kept as <name>.hub-off): ${n}.` },
  };

  function redNote(t = TEXTS.English) {
    if (!last || last.ok) return '';
    if (last.timedOut) return `${t.late}:\n${tail(last.result, NOTE_TAIL)}`;
    const what = last.onlyOwn ? t.own(last.own.join(', ')) : t.all;
    return `${t.red(what)}:\n${tail(last.result, NOTE_TAIL)}`;
  }

  /** The honest lines for the final report: the last run red or stopped at the time limit, files left hidden; else ''. */
  function note(language) {
    const t = TEXTS[language] || TEXTS.English;
    const hidden = stuck.size ? t.hidden([...stuck].join(', ')) : '';
    return [redNote(t), hidden].filter(Boolean).join('\n\n');
  }

  return { atStop, note };
}

module.exports = { createStopTests };
