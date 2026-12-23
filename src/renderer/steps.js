// Pure helpers for the steps view of the chat: one human line per tool call, one line per result, the rows of a diff,
// the settings grouped for the search, and the status line. No DOM here, so it is tested on its own. The words live in
// DICT below; the same keys are repeated in i18n.js under step.* for the window.
const Steps = (() => {
  const DICT = {
    ru: {
      'step.read': 'Читаю {path}',
      'step.readRange': 'Читаю {path} (строки {from}–{to})',
      'step.readMany': 'Читаю файлы: {list}',
      'step.readResult': 'Читаю сохранённый результат {path}',
      'step.search': 'Ищу {query} в {where}',
      'step.where.all': 'проекте',
      'step.find': 'Ищу файлы: {pattern}',
      'step.tree': 'Смотрю структуру {path}',
      'step.treeAll': 'Смотрю структуру проекта',
      'step.edit': 'Правка {path}',
      'step.write': 'Создаю {path}',
      'step.delete': 'Удаляю {path}',
      'step.test': 'Запуск тестов проекта',
      'step.run': 'Запуск: {command}',
      'step.note': 'Заметка',
      'step.task': 'Субагент ищет: {goal}',
      'step.resultCode': '→ код {code}',
      'step.done': 'готово',
      'step.failed': 'ошибка',
      'step.status.step': 'Шаг {n}',
      'step.status.stepMax': 'Шаг {n}/{max}',
      'step.status.ctx': 'контекст {used}/{max}',
      'step.status.ctxNoMax': 'контекст {used}',
      'step.status.tps': '{n} ток/с',
      'step.status.edits': 'правок {n}',
      'step.status.testsRed': 'тесты: {n} красных',
      'step.status.testsRedNoCount': 'тесты красные',
      'step.status.testsGreen': 'тесты зелёные',
      'step.status.reqs': 'требования {pass}/{total}',
      'step.nudge.malformed': 'Ответ не разобрался: просит повторить',
      'step.nudge.no-query': 'Поиск без запроса: отправлен переделать',
      'step.nudge.tests-not-run': 'Правки без запуска тестов: отправлен запустить',
      'step.nudge.tests-failed': 'Тесты красные: отправлен чинить',
      'step.nudge.vacuous': 'Пустые тесты: отправлен написать настоящие',
      'step.nudge.self-review': 'Просит перечитать свою работу',
      'step.nudge.diff-check': 'Поведение отличается от исходного: отправлен сверить',
      'step.nudge.second-review': 'Вторая проверка нашла замечания',
      'step.nudge.plan': 'Сначала нужен план',
      'step.nudge.matrix': 'Нужна матрица проверок',
      'step.nudge.strict-review': 'Строгая проверка нашла замечания',
      'step.nudge.no-edit': 'Правок нет: отправлен править',
      'step.nudge.bug-first': 'Сначала воспроизвести ошибку тестом',
      'step.nudge.oracle': 'Сверка с ожиданием: отправлен исправить',
      'step.nudge.reflect': 'Нет прогресса: просит осмотреться',
      'step.nudge.gate': 'Проверка не принята',
      'step.nudge.gateWhy': 'Проверка не принята: {why}',
      'step.nudge.regress': 'Последние правки сломали то, что работало',
      'step.nudge.research': 'Разведка без результата: просит записать находку',
      'step.nudge.other': 'Отправлен на доработку',
      'step.ev.strictReview': 'Проверка нашла замечаний: {n}',
      'step.ev.diffCheck': 'Поведение отличается от исходного: {n}',
      'step.ev.lengthRetry': 'Ответ оборвался, повтор меньшими частями',
      'step.ev.serverRetry': 'Сервер модели не отвечает: попытка {n}, жду {s} с',
      'step.ev.cleanup': 'Убраны черновые тесты: {n}',
      'step.ev.spec': 'Из задачи выделено требований: {n} (тестами проверяется {k})',
      'step.ev.specFail': 'Требования выделить не удалось, работа без приёмки',
      'step.ev.disputeDrop': 'Тест требования {id} снят: {reason}',
      'step.ev.disputeKeep': 'Тест {id} оставлен',
      'step.ev.bestRestored': 'Возвращено лучшее проверенное состояние ({to})',
      'step.ev.secondReview': 'Вторая проверка нашла замечаний: {n}',
      'step.routine.files.one': 'файл',
      'step.routine.files.few': 'файла',
      'step.routine.files.many': 'файлов',
      'step.routine.read': 'Прочитал {n} {files}',
      'step.routine.readSearch': 'Прочитал {n} {files}, поисков: {m}',
      'step.routine.other': 'Смотрел проект: {n} действий',
      'step.wait.load': 'Модель загружается',
      'step.wait.gpu': 'Жду видеокарту',
      'step.gpu.line': 'GPU {used}/{total} ГБ · свободно',
      'step.done.summary': 'Проверено: {parts}',
      'step.done.testsOk': 'тесты зелёные',
      'step.done.testsRed': 'тесты красные',
      'step.done.reqs': 'требования {pass}/{total}',
      'step.done.limitsOk': 'лимиты выполнены',
      'step.done.limitsBad': 'лимит нарушен',
    },
    en: {
      'step.read': 'Reading {path}',
      'step.readRange': 'Reading {path} (lines {from}–{to})',
      'step.readMany': 'Reading files: {list}',
      'step.readResult': 'Reading saved result {path}',
      'step.search': 'Searching {query} in {where}',
      'step.where.all': 'the project',
      'step.find': 'Finding files: {pattern}',
      'step.tree': 'Listing {path}',
      'step.treeAll': 'Listing the project',
      'step.edit': 'Editing {path}',
      'step.write': 'Creating {path}',
      'step.delete': 'Deleting {path}',
      'step.test': 'Running the project tests',
      'step.run': 'Running: {command}',
      'step.note': 'Note',
      'step.task': 'Sub-agent searches: {goal}',
      'step.resultCode': '→ exit code {code}',
      'step.done': 'done',
      'step.failed': 'failed',
      'step.status.step': 'Step {n}',
      'step.status.stepMax': 'Step {n}/{max}',
      'step.status.ctx': 'context {used}/{max}',
      'step.status.ctxNoMax': 'context {used}',
      'step.status.tps': '{n} tok/s',
      'step.status.edits': 'edits {n}',
      'step.status.testsRed': 'tests: {n} red',
      'step.status.testsRedNoCount': 'tests red',
      'step.status.testsGreen': 'tests green',
      'step.status.reqs': 'requirements {pass}/{total}',
      'step.nudge.malformed': 'The reply did not parse: asked to repeat it',
      'step.nudge.no-query': 'Search without a query: sent to redo it',
      'step.nudge.tests-not-run': 'Edits without a test run: sent to run the tests',
      'step.nudge.tests-failed': 'Tests are red: sent to fix them',
      'step.nudge.vacuous': 'Empty tests: sent to write real ones',
      'step.nudge.self-review': 'Asked to re-read its own work',
      'step.nudge.diff-check': 'Behaviour differs from the original: sent to check',
      'step.nudge.second-review': 'The second review found issues',
      'step.nudge.plan': 'A plan is needed first',
      'step.nudge.matrix': 'A check matrix is needed',
      'step.nudge.strict-review': 'The strict review found issues',
      'step.nudge.no-edit': 'No edits yet: sent to edit',
      'step.nudge.bug-first': 'Reproduce the bug with a test first',
      'step.nudge.oracle': 'Checked against the expectation: sent to fix',
      'step.nudge.reflect': 'No progress: asked to take stock',
      'step.nudge.gate': 'The check was not accepted',
      'step.nudge.gateWhy': 'The check was not accepted: {why}',
      'step.nudge.regress': 'The last edits broke what worked',
      'step.nudge.research': 'Research without a finding: asked to write it down',
      'step.nudge.other': 'Sent back for rework',
      'step.ev.strictReview': 'The review found issues: {n}',
      'step.ev.diffCheck': 'Behaviour differs from the original: {n}',
      'step.ev.lengthRetry': 'The reply was cut off; retrying in smaller parts',
      'step.ev.serverRetry': 'The model server is not answering: attempt {n}, waiting {s} s',
      'step.ev.cleanup': 'Draft tests removed: {n}',
      'step.ev.spec': 'Requirements taken from the task: {n} (tests check {k})',
      'step.ev.specFail': 'Could not extract the requirements; the work goes without acceptance',
      'step.ev.disputeDrop': 'Test for requirement {id} dropped: {reason}',
      'step.ev.disputeKeep': 'Test {id} kept',
      'step.ev.bestRestored': 'Best verified state restored ({to})',
      'step.ev.secondReview': 'The second review found issues: {n}',
      'step.routine.files.one': 'file',
      'step.routine.files.few': 'files',
      'step.routine.files.many': 'files',
      'step.routine.read': 'Read {n} {files}',
      'step.routine.readSearch': 'Read {n} {files}, searches: {m}',
      'step.routine.other': 'Looked through the project: {n} actions',
      'step.wait.load': 'Loading the model',
      'step.wait.gpu': 'Waiting for the GPU',
      'step.gpu.line': 'GPU {used}/{total} GB · free',
      'step.done.summary': 'Checked: {parts}',
      'step.done.testsOk': 'tests green',
      'step.done.testsRed': 'tests red',
      'step.done.reqs': 'requirements {pass}/{total}',
      'step.done.limitsOk': 'limits met',
      'step.done.limitsBad': 'limit broken',
    },
  };

  const dictFor = (lang) => DICT[lang] || DICT.ru;

  function fill(text, vars) {
    return String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? m : String(vars[k])));
  }

  function label(lang, key, vars) {
    return fill(dictFor(lang)[key], vars || {});
  }

  function parseArgs(args) {
    if (args && typeof args === 'object') return args;
    if (typeof args === 'string') {
      try {
        const v = JSON.parse(args);
        return v && typeof v === 'object' ? v : {};
      } catch {
        return {};
      }
    }
    return {};
  }

  const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
  const has = (v) => v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && Number.isNaN(v));
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  /** Human line for one tool call: stepLine('ws_read', {path:'file.js', start:1}, 'ru') -> 'Читаю file.js (строки 1–200)'. */
  function stepLine(name, args, lang) {
    const a = parseArgs(args);
    const path = str(a.path) || '…';
    switch (name) {
      case 'ws_read': {
        if (Array.isArray(a.reads) && !str(a.path)) {
          const list = a.reads.map((r) => str(r && r.path)).filter(Boolean).join(', ');
          return label(lang, 'step.readMany', { list: list || '…' });
        }
        const from = has(a.start) ? Number(a.start) : 1;
        const to = has(a.end) ? Number(a.end) : from + 199;
        return label(lang, 'step.readRange', { path, from, to });
      }
      case 'ws_read_result': return label(lang, 'step.readResult', { path });
      case 'ws_search': {
        const q = str(a.query);
        const query = a.regex === true || String(a.regex).toLowerCase() === 'true' ? `/${q}/` : `"${q}"`;
        const where = str(a.path) || str(a.glob) || dictFor(lang)['step.where.all'];
        return label(lang, 'step.search', { query, where });
      }
      case 'ws_find': return label(lang, 'step.find', { pattern: str(a.pattern) || '…' });
      case 'ws_tree': return str(a.path) ? label(lang, 'step.tree', { path: str(a.path) }) : dictFor(lang)['step.treeAll'];
      case 'ws_edit': return label(lang, 'step.edit', { path });
      case 'ws_write': return label(lang, 'step.write', { path });
      case 'ws_delete': return label(lang, 'step.delete', { path });
      case 'ws_test': return dictFor(lang)['step.test'];
      case 'ws_run': return label(lang, 'step.run', { command: str(a.command) || '…' });
      case 'ws_note': return dictFor(lang)['step.note'];
      case 'ws_task': return label(lang, 'step.task', { goal: cut(str(a.goal) || '…', 100) });
      default: {
        const short = Object.keys(a).length ? cut(JSON.stringify(a), 60) : '';
        return short ? `${name} ${short}` : String(name);
      }
    }
  }

  /** True for an event of a sub-agent (ws_task): its tool calls are shown inside the card of ws_task. */
  function isNested(e) {
    return Boolean(e) && e.parent === 'task';
  }

  /** Result line: '✓ → exit code 0' / '✗ timed out after 120 s' / '✓ created x.js'. At most 120 characters. */
  function resultLine(name, ok, result, lang) {
    const text = String(result ?? '');
    let body = '';
    if (name === 'ws_run' || name === 'ws_test') {
      const m = /^exit code\s+(-?\d+)/m.exec(text);
      if (m) body = label(lang, 'step.resultCode', { code: m[1] });
    }
    if (!body) {
      const first = text.split('\n').map((l) => l.trim()).find(Boolean);
      body = first || dictFor(lang)[ok ? 'step.done' : 'step.failed'];
    }
    return cut(`${ok ? '✓' : '✗'} ${body}`, 120);
  }

  /**
   * Rows of a diff text (the format of diffPreview, or a list of "+ line" for a new file). Kinds: add, del, ctx, hunk.
   * Line numbers come from "@@ line N @@" or "@@ -a,b +c,d @@" headers; without a header they count from 1.
   * Lines that are neither + - nor a context line (a file name, "... more lines") are ctx rows without numbers.
   */
  function diffRows(preview) {
    const rows = [];
    let oldNo = 1;
    let newNo = 1;
    for (const line of String(preview ?? '').split('\n')) {
      if (line === '') continue;
      let m;
      if ((m = /^@@ line (\d+) @@/.exec(line))) {
        oldNo = Number(m[1]);
        newNo = Number(m[1]);
        rows.push({ kind: 'hunk', oldNo: null, newNo: null, text: line });
      } else if ((m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line))) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
        rows.push({ kind: 'hunk', oldNo: null, newNo: null, text: line });
      } else if (line[0] === '+') {
        rows.push({ kind: 'add', oldNo: null, newNo, text: line.slice(line[1] === ' ' ? 2 : 1) });
        newNo += 1;
      } else if (line[0] === '-') {
        rows.push({ kind: 'del', oldNo, newNo: null, text: line.slice(line[1] === ' ' ? 2 : 1) });
        oldNo += 1;
      } else if (line[0] === ' ') {
        rows.push({ kind: 'ctx', oldNo, newNo, text: line.slice(1) });
        oldNo += 1;
        newNo += 1;
      } else {
        rows.push({ kind: 'ctx', oldNo: null, newNo: null, text: line });
      }
    }
    return rows;
  }

  /**
   * schema: SETTINGS list (key, group, title). query: text to find (in key or title, or in titleOf(spec)).
   * opts: { titleOf(spec) -> string, advancedGroups: [group names] }.
   * Returns [{group, items:[spec], advanced}] in schema order. advanced = the group is in advancedGroups, or every
   * setting of the group has advanced === true.
   */
  function groupSettings(schema, query, opts = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    const titleOf = typeof opts.titleOf === 'function' ? opts.titleOf : (s) => s.title || '';
    const advancedGroups = new Set(opts.advancedGroups || []);
    const order = [];
    const all = new Map();
    for (const spec of schema || []) {
      const g = spec.group === undefined || spec.group === null ? '' : spec.group;
      if (!all.has(g)) { all.set(g, []); order.push(g); }
      all.get(g).push(spec);
    }
    const out = [];
    for (const g of order) {
      const full = all.get(g);
      const items = q
        ? full.filter((s) => [s.key, s.title, titleOf(s)].some((x) => String(x || '').toLowerCase().includes(q)))
        : full;
      if (!items.length) continue;
      const advanced = advancedGroups.has(g) || full.every((s) => s.advanced === true);
      out.push({ group: g, items, advanced });
    }
    return out;
  }

  /** Status line: 'Шаг 3/12 · контекст 8.2k/128k · 45 ток/с · qwen'. Missing fields are skipped.
   * approx = true marks the context count as an estimate ('контекст ~8.2k/128k').
   * Optional: elapsedSec -> '3:40', edits (shown when > 0), tests 'red'|'green' (+ failCount), reqs {pass,total} (shown when total > 0). */
  function statusText(state, lang) {
    const s = state || {};
    const d = dictFor(lang);
    const tok = (n) => (n >= 1000 ? String(Math.round(n / 100) / 10) + 'k' : String(n));
    const parts = [];
    if (has(s.step)) {
      parts.push(has(s.max) ? fill(d['step.status.stepMax'], { n: s.step, max: s.max }) : fill(d['step.status.step'], { n: s.step }));
    }
    if (Number.isFinite(s.elapsedSec)) parts.push(clock(s.elapsedSec));
    if (Number(s.edits) > 0) parts.push(fill(d['step.status.edits'], { n: s.edits }));
    if (s.tests === 'red') {
      parts.push(has(s.failCount) ? fill(d['step.status.testsRed'], { n: s.failCount }) : d['step.status.testsRedNoCount']);
    } else if (s.tests === 'green') {
      parts.push(d['step.status.testsGreen']);
    }
    if (s.reqs && Number(s.reqs.total) > 0) parts.push(fill(d['step.status.reqs'], { pass: s.reqs.pass, total: s.reqs.total }));
    if (has(s.ctxUsed)) {
      const used = (s.approx ? '~' : '') + tok(s.ctxUsed);
      parts.push(has(s.ctxMax)
        ? fill(d['step.status.ctx'], { used, max: tok(s.ctxMax) })
        : fill(d['step.status.ctxNoMax'], { used }));
    }
    if (has(s.tps)) parts.push(fill(d['step.status.tps'], { n: s.tps }));
    if (has(s.model) && String(s.model).trim()) parts.push(String(s.model).trim());
    return parts.join(' · ');
  }

  /**
   * Plan items for the feed: [{status, text, mark}]. Items may be strings or {text, status}; an unknown status counts as pending.
   * marks: status -> mark character (default: pending ☐, in_progress ▶, done ✔).
   */
  const PLAN_MARKS = { pending: '☐', in_progress: '▶', done: '✔' };
  function formatPlan(items, marks = PLAN_MARKS) {
    return (Array.isArray(items) ? items : []).map((item) => {
      const raw = item && typeof item === 'object' ? item : { text: item };
      const status = Object.prototype.hasOwnProperty.call(marks, raw.status) ? raw.status : 'pending';
      return { status, text: String(raw.text ?? ''), mark: marks[status] };
    });
  }

  // "Дописать агенту": the mark in the feed from the moment the line is sent until the engine takes it (the 'inject' event).
  // INJECT_LIMIT is the same cut as engine.js INJECT_MAX, so the text the event carries matches the one sent.
  const INJECT_LABEL = 200;
  const INJECT_LIMIT = 4000;

  /** The mark's text: the line cut to about INJECT_LABEL characters. */
  function formatInjectLabel(text) {
    const s = String(text ?? '').trim();
    return s.length > INJECT_LABEL ? s.slice(0, INJECT_LABEL - 1) + '…' : s;
  }

  /**
   * Pending injects of one run, FIFO by text. add(text) -> {id, label} or null for an empty line;
   * resolve(text) -> id of the oldest pending mark with that text (it is removed) or null;
   * remove(id) drops one mark (the engine refused it); drain() -> all still pending, cleared (the run ended).
   */
  function createInjectTracker() {
    let seq = 0;
    let items = [];
    const norm = (text) => String(text ?? '').trim().slice(0, INJECT_LIMIT);
    return {
      add(text) {
        const s = norm(text);
        if (!s) return null;
        seq += 1;
        const entry = { id: 'inj-' + seq, text: s, label: formatInjectLabel(s) };
        items.push(entry);
        return { id: entry.id, label: entry.label };
      },
      resolve(text) {
        const s = norm(text);
        const i = items.findIndex((x) => x.text === s);
        if (i < 0) return null;
        const [hit] = items.splice(i, 1);
        return hit.id;
      },
      remove(id) {
        const before = items.length;
        items = items.filter((x) => x.id !== id);
        return items.length !== before;
      },
      pending() {
        return items.map((x) => ({ id: x.id, label: x.label }));
      },
      drain() {
        const out = items.map((x) => ({ id: x.id, label: x.label }));
        items = [];
        return out;
      },
    };
  }

  /** 220 -> '3:40' (seconds from the start of the step). */
  const clock = (sec) => {
    const v = Math.max(0, Math.floor(sec));
    return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0');
  };

  /** Noun key for a count: ru one/few/many by plural.js; en one/many (the few key exists only to keep the key sets equal). */
  function pluralKey(base, n, lang) {
    if (DICT[lang] === DICT.en) return base + (Math.abs(Number(n)) === 1 ? '.one' : '.many');
    const P = typeof module !== 'undefined' ? require('./plural') : Plural;
    return base + '.' + P.form(n, 'ru');
  }

  const NUDGE_KINDS = new Set([
    'malformed', 'no-query', 'tests-not-run', 'tests-failed', 'vacuous', 'self-review', 'diff-check', 'second-review',
    'plan', 'matrix', 'strict-review', 'no-edit', 'bug-first', 'oracle', 'reflect', 'gate', 'regress', 'research',
  ]);

  /** Line for a nudge event (the engine sent the agent back): nudgeLine({kind:'tests-failed'}, 'ru') -> 'Тесты красные: отправлен чинить'.
   * kind 'gate' takes the first non-empty line of e.text as the reason. Unknown kind -> 'other'. No kind -> null. */
  function nudgeLine(e, lang) {
    if (!e || typeof e !== 'object' || typeof e.kind !== 'string' || !e.kind.trim()) return null;
    const kind = e.kind.trim();
    const d = dictFor(lang);
    if (!NUDGE_KINDS.has(kind)) return d['step.nudge.other'];
    if (kind === 'gate') {
      const why = cut(str(String(e.text ?? '').split('\n').map((l) => l.trim()).find(Boolean)), 160);
      return why ? label(lang, 'step.nudge.gateWhy', { why }) : d['step.nudge.gate'];
    }
    return d['step.nudge.' + kind];
  }

  /** Feed line for an event of the agent: {text, kind:'warn'|'good'|''} or null when there is nothing to show. */
  function eventLine(e, lang) {
    if (!e || typeof e !== 'object') return null;
    const d = dictFor(lang);
    const warn = (text) => ({ text, kind: 'warn' });
    switch (e.type) {
      case 'strict-review': {
        if (e.ok) return null;
        const issues = Array.isArray(e.issues) ? e.issues : [];
        const head = label(lang, 'step.ev.strictReview', { n: issues.length });
        const first = issues.slice(0, 2).map((x) => cut(str(x), 100)).filter(Boolean).join(' · ');
        return warn(first ? head + ': ' + first : head);
      }
      case 'second-review': {
        const unmet = Array.isArray(e.unmet) ? e.unmet : [];
        return unmet.length ? warn(label(lang, 'step.ev.secondReview', { n: unmet.length })) : null;
      }
      case 'diff-check': return e.count ? warn(label(lang, 'step.ev.diffCheck', { n: e.count })) : null;
      case 'length-retry': return warn(d['step.ev.lengthRetry']);
      case 'server-retry': return warn(label(lang, 'step.ev.serverRetry', { n: e.attempt, s: Math.round(Number(e.waitMs) / 1000) }));
      case 'cleanup': {
        const removed = Array.isArray(e.removed) ? e.removed : [];
        return removed.length ? warn(label(lang, 'step.ev.cleanup', { n: removed.length })) : null;
      }
      case 'spec': {
        if (e.error) return warn(d['step.ev.specFail']);
        const reqs = Array.isArray(e.requirements) ? e.requirements : [];
        const hasKind = reqs.some((r) => r && r.kind !== undefined);
        const k = hasKind ? reqs.filter((r) => r && (r.kind === 'behaviour' || r.kind === 'preserve')).length : reqs.length;
        return { text: label(lang, 'step.ev.spec', { n: reqs.length, k }), kind: '' };
      }
      case 'dispute': {
        const id = str(e.id);
        if (e.verdict === 'test_wrong') return warn(label(lang, 'step.ev.disputeDrop', { id, reason: cut(str(e.reason), 120) }));
        return warn(label(lang, 'step.ev.disputeKeep', { id }));
      }
      case 'best-state': return e.restored ? warn(label(lang, 'step.ev.bestRestored', { to: str(e.to) })) : null;
      case 'nudge': {
        const text = nudgeLine(e, lang);
        return text ? warn(text) : null;
      }
      default: return null;
    }
  }

  const SPEC_FAIL_RE = /^\s*✖\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)\s*$/;
  const TAP_FAIL_RE = /^\s*not ok \d+ - (?!.*[^\\]# (?:TODO|SKIP)\b)(.+?)\s*$/;
  const DETAIL_STOP_RE = /^\s*(✖|✔|⚠|﹣|ℹ|▶|test at |ok \d|not ok \d|# )/;
  const DETAIL_HEAD_RE = /^(AssertionError|Error\b|error:)/;

  /** Summary of a `node --test` output (spec reporter, or TAP): {ok, pass, fail, failed:[{name, firstLine}]}.
   * ok = fail === 0 (null when the fail count is not found). No counts at all -> all null and failed []. */
  function testSummary(resultText) {
    const lines = String(resultText ?? '').split('\n');
    const num = (re) => {
      for (const l of lines) {
        const m = re.exec(l);
        if (m) return Number(m[1]);
      }
      return null;
    };
    const pass = num(/^\s*(?:#|ℹ)\s*pass\s+(\d+)/);
    const fail = num(/^\s*(?:#|ℹ)\s*fail\s+(\d+)/);
    if (pass === null && fail === null) return { ok: null, pass: null, fail: null, failed: [] };
    const seen = new Map();
    lines.forEach((l, i) => {
      const m = SPEC_FAIL_RE.exec(l) || TAP_FAIL_RE.exec(l);
      if (!m) return;
      if (!seen.has(m[1])) seen.set(m[1], []);
      seen.get(m[1]).push(i);
    });
    const failed = [];
    for (const [name, at] of seen) {
      if (failed.length >= 20) break;
      let first = '';
      for (const i of at) {
        const win = [];
        for (let j = i + 1; j < lines.length && j <= i + 12; j++) {
          const t = lines[j].trim();
          if (DETAIL_STOP_RE.test(lines[j])) break;
          if (t) win.push(t);
        }
        const idx = win.findIndex((t) => DETAIL_HEAD_RE.test(t));
        if (idx >= 0) {
          const head = win[idx];
          first = /\|-?$/.test(head) && win[idx + 1] ? win[idx + 1] : head;
          break;
        }
        const plain = win.find((t) => t !== '---' && t !== '...');
        if (plain && !first) first = plain;
      }
      failed.push({ name, firstLine: cut(first, 160) });
    }
    return { ok: fail === null ? null : fail === 0, pass, fail, failed };
  }

  /** Rows of the requirements for the feed: [{id, quote, mark:'idle'|'pass'|'fail'|'retired'}].
   * spec = the spec event, gate = the last gate event or null, disputes = ids of the dropped tests (array or Set). */
  function reqRows(spec, gate, disputes) {
    const reqs = spec && Array.isArray(spec.requirements) ? spec.requirements.filter(Boolean) : [];
    const dis = disputes instanceof Set ? disputes : new Set(Array.isArray(disputes) ? disputes : []);
    const acc = gate && gate.accept ? gate.accept : null;
    const failed = new Set(acc && Array.isArray(acc.failed) ? acc.failed.map((f) => f && f.id) : []);
    const gated = Boolean(acc) && Number(acc.total) > 0;
    return reqs.map((r) => {
      let mark = 'idle';
      if (r.status === 'retired' || dis.has(r.id)) mark = 'retired';
      else if (failed.has(r.id)) mark = 'fail';
      else if (gated) mark = 'pass';
      return { id: r.id, quote: cut(String(r.quote ?? ''), 90), mark };
    });
  }

  const ROUTINE_TOOLS = new Set(['ws_read', 'ws_search', 'ws_find', 'ws_tree', 'ws_read_result']);

  /** Feed groups: [{type:'single', index}] or [{type:'routine', indexes, count}]; two or more routine cards in a row make one group. */
  function groupSteps(cards) {
    const list = Array.isArray(cards) ? cards : [];
    const out = [];
    let run = [];
    const flush = () => {
      if (run.length >= 2) out.push({ type: 'routine', indexes: run, count: run.length });
      else for (const i of run) out.push({ type: 'single', index: i });
      run = [];
    };
    list.forEach((c, i) => {
      if (c && ROUTINE_TOOLS.has(c.name)) {
        run.push(i);
      } else {
        flush();
        out.push({ type: 'single', index: i });
      }
    });
    flush();
    return out;
  }

  /** Text of a routine group from the tool names in it: 'Прочитал 3 файла, поисков: 2' / 'Смотрел проект: 4 действий'. */
  function routineLine(names, lang) {
    const list = Array.isArray(names) ? names : [];
    const reads = list.filter((x) => x === 'ws_read' || x === 'ws_read_result').length;
    const searches = list.filter((x) => x === 'ws_search' || x === 'ws_find').length;
    const d = dictFor(lang);
    if (reads && searches) {
      return label(lang, 'step.routine.readSearch', { n: reads, files: d[pluralKey('step.routine.files', reads, lang)], m: searches });
    }
    if (reads) return label(lang, 'step.routine.read', { n: reads, files: d[pluralKey('step.routine.files', reads, lang)] });
    return label(lang, 'step.routine.other', { n: list.length });
  }

  /** Waiting line: nothing before 5 s; then 'Модель загружается' (loaded === false) or 'Жду видеокарту'. */
  function waitText(msSinceRequest, loaded, lang) {
    if (!(Number(msSinceRequest) >= 5000)) return null;
    return dictFor(lang)[loaded === false ? 'step.wait.load' : 'step.wait.gpu'];
  }

  /** true: all limits met; false: one is broken; null: no limits or an unknown shape. */
  function limitsOk(limits) {
    if (Array.isArray(limits)) {
      const withOk = limits.filter((x) => x && typeof x.ok === 'boolean');
      return withOk.length ? withOk.every((x) => x.ok) : null;
    }
    if (limits && typeof limits === 'object' && typeof limits.ok === 'boolean') return limits.ok;
    return null;
  }

  /** Summary of a done event: {text: 'Проверено: тесты зелёные, требования 6/7', warn, problems}. Only the parts that are there. */
  function doneSummary(e, lang) {
    const ev = e && typeof e === 'object' ? e : {};
    const checks = ev.checks && typeof ev.checks === 'object' ? ev.checks : {};
    const d = dictFor(lang);
    const parts = [];
    const vis = checks.visible;
    if (vis && vis.ran) parts.push(d[vis.ok ? 'step.done.testsOk' : 'step.done.testsRed']);
    const acc = checks.accept;
    if (acc && Number(acc.total) > 0) parts.push(fill(d['step.done.reqs'], { pass: acc.pass, total: acc.total }));
    const lim = limitsOk(checks.limits);
    if (lim !== null) parts.push(d[lim ? 'step.done.limitsOk' : 'step.done.limitsBad']);
    const text = parts.length ? label(lang, 'step.done.summary', { parts: parts.join(', ') }) : '';
    const problems = Array.isArray(ev.problems) ? ev.problems.slice(0, 5).map((p) => String(p)) : [];
    return { text, warn: ev.verified === false, problems };
  }

  /** The video memory line of the collapsed side panel: 'GPU 6,5/15,9 ГБ · свободно'; '' when the machine has no GPU data. */
  function gpuLine(machine, lang) {
    const g = machine && typeof machine === 'object' ? machine.gpu : null;
    if (!g || !(Number(g.totalMb) > 0) || !Number.isFinite(Number(g.usedMb))) return '';
    const dec = (mb) => (Number(mb) / 1024).toFixed(1).replace('.', lang === 'ru' ? ',' : '.');
    return label(lang, 'step.gpu.line', { used: dec(g.usedMb), total: dec(g.totalMb) });
  }

  /** The budget stop of a run: the done event with 'too many steps' in its problems, or the 'Stopped after N steps' text. */
  function isBudgetStop(e) {
    if (!e || typeof e !== 'object') return false;
    const problems = Array.isArray(e.problems) ? e.problems : [];
    if (problems.some((p) => String(p).includes('too many steps'))) return true;
    return /^Stopped after/.test(String(e.content ?? ''));
  }

  /** true for the tool names that make a routine group (reads and searches). */
  function isRoutineTool(name) {
    return ROUTINE_TOOLS.has(name);
  }

  return { stepLine, resultLine, diffRows, groupSettings, statusText, formatPlan, isNested, PLAN_MARKS, DICT, formatInjectLabel, createInjectTracker, nudgeLine, eventLine, testSummary, reqRows, groupSteps, routineLine, waitText, doneSummary, gpuLine, isBudgetStop, isRoutineTool };
})();
if (typeof module !== 'undefined') module.exports = Steps;
else window.Steps = Steps;
