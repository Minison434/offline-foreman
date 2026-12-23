// the working notes and the stop of a run that went in circles. In a live run the model wrote the same note 22
// times in 24 steps: every copy was kept, all of them went with every request, and the model went on with the row.
// Pure functions, no model calls.

const NOTES_IN_ROW = 2; // ws_note calls kept one after another; the next one is refused and the tool is taken away
const SAME = 0.8; // word overlap of two notes that say the same (their numbers equal too)
const UPDATE = 0.7; // word overlap of a note that takes the place of an older one
const STATE_UPDATE = 0.35; // the same for two notes about the state of the work
const FUZZY_MIN = 6; // shorter notes are compared word for word only
const STATE_RE = /^\s*(стан|состояние|статус|прогрес+|state|status|progress)(?![\p{L}])|залиш(ок|илось|илося)|остал(ось|ся|ись)|left to do|remaining|todo/iu;

const plain = (t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const words = (t) => new Set(plain(t).split(' ').filter(Boolean));
const numbers = (t) => (String(t).match(/\d+/g) || []).sort().join(',');

function overlap(a, b) {
  if (Math.min(a.size, b.size) < FUZZY_MIN) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both += 1;
  return both / (a.size + b.size - both);
}

/**
 * Puts [text] into [notes] (changed in place): 'duplicate' (nothing is added), 'replaced' (older notes about the same
 * thing are dropped, the new one is last) or 'added'.
 */
function addNote(notes, text) {
  const w = words(text);
  const same = (old) => plain(old) === plain(text) || (numbers(old) === numbers(text) && overlap(words(old), w) >= SAME);
  if (notes.some(same)) return 'duplicate';
  const state = STATE_RE.test(text);
  const older = notes.filter((old) => overlap(words(old), w) >= (state && STATE_RE.test(old) ? STATE_UPDATE : UPDATE));
  for (const old of older) notes.splice(notes.indexOf(old), 1);
  notes.push(text);
  return older.length ? 'replaced' : 'added';
}

const NEXT = 'A note does not do the work: make the next real call now (ws_edit, ws_write, ws_test or ws_run), or give your final report.';
const NOTE_DUPLICATE = `Already written down, nothing was added. ${NEXT}`;
const NOTE_REFUSED = `Not saved: ${NOTES_IN_ROW} notes in a row already. ${NEXT}`;

/** The reflection message when the circle is made of notes: it asks for the action of the last note, not for one more note. */
const noteLoopText = (last) => `You have made no progress: you keep writing notes instead of working. Do not call ws_note.${last ? ` Your last note says: «${last}».` : ''} Do the first thing that is left in it now with a real call (ws_edit, ws_write, ws_test or ws_run). If nothing is left, give your final report.`;

const HEADS = {
  Russian: { time: (m) => `Остановлено: время задачи (${m} мин) вышло.`, loop: () => 'Остановлено: агент повторял один и тот же неудачный вызов.', 'no-progress': () => 'Остановлено: работа перестала продвигаться.', steps: (n) => `Остановлено: бюджет шагов (${n}) израсходован.`, files: 'Изменённые файлы', none: 'нет', note: 'Последняя заметка агента', ask: 'Write the report in Russian.' },
  Ukrainian: { time: (m) => `Зупинено: час задачі (${m} хв) вийшов.`, loop: () => 'Зупинено: агент повторював той самий невдалий виклик.', 'no-progress': () => 'Зупинено: робота перестала просуватися.', steps: (n) => `Зупинено: бюджет кроків (${n}) вичерпано.`, files: 'Змінені файли', none: 'немає', note: 'Остання нотатка агента', ask: 'Write the report in Ukrainian.' },
  English: { time: (m) => `Stopped: the time budget of ${m} minutes is used.`, loop: () => 'Stopped: the agent kept repeating a failing call.', 'no-progress': () => 'Stopped: no progress after several different approaches.', steps: (n) => `Stopped after ${n} steps (the step budget).`, files: 'Changed files', none: 'none', note: 'Notes', ask: 'Write the report in the language of the task.' },
};
const TESTS = {
  Russian: { ok: 'Тесты после последней правки: прошли.', failed: 'Тесты после последней правки: не прошли.', stale: 'После последней правки тесты не запускались: она не проверена.', none: 'Тесты не запускались.' },
  Ukrainian: { ok: 'Тести після останньої правки: пройшли.', failed: 'Тести після останньої правки: не пройшли.', stale: 'Після останньої правки тести не запускалися: вона не перевірена.', none: 'Тести не запускалися.' },
  English: { ok: 'Tests after the last edit: passed.', failed: 'Tests after the last edit: failed.', stale: 'The tests were not run after the last edit: it is not checked.', none: 'The tests were not run.' },
};

/**
 * The parts of a stop without a report: the head with the changed files (each once), what the hub itself knows about the
 * tests, the request for the model's report and the last note for when there is no report.
 */
function stopParts({ kind, language, value, files, lastTest, changedSinceTest, canTest = true, note }) {
  const h = HEADS[language] || HEADS.English;
  const t = TESTS[language] || TESTS.English;
  const list = [...new Set(files)];
  const head = `${h[kind](value)} ${h.files}: ${list.join(', ') || h.none}.`;
  // without a test command ws_test is not there: the checks are commands, the ledger of freshcheck.js speaks of them
  const state = !canTest ? '' : lastTest && !changedSinceTest ? (lastTest.ok ? 'ok' : 'failed') : changedSinceTest && list.length ? 'stale' : 'none';
  const tests = state ? t[state] : '';
  return {
    head,
    tests,
    ask: `The run is stopped now. Do not call tools. Write the final report: what is done, how it was checked (only tests and commands that were really run, with their result), what is not done or not checked. Do not call anything checked that was not run.${state ? ` Fact from the hub: ${TESTS.English[state]}` : ''} ${h.ask}`,
    fallback: `${h.note}:\n${note || `(${h.none})`}`,
  };
}

module.exports = { addNote, stopParts, noteLoopText, NOTE_DUPLICATE, NOTE_REFUSED, NOTES_IN_ROW };
