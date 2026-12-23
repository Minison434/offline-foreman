'use strict';
// Swarm work in a copy of the project: opens the copy, decides what a command may do to the
// dependency folders, carries the accepted cards' files back to the owner's project, keeps the last carry for "откати",
// and recovers an unfinished carry at startup. Plain functions and explicit paths: no engine, no settings.
const fs = require('fs');
const path = require('path');
const swarmcopy = require('./swarmcopy');
const { openCopy, listChanges, applyChanges, undoLastApply, recoverApplies, depsChanged, closeCopy, cleanupCopies, syncDeps, stampOf } = swarmcopy;
const { projectName } = require('./swarmdeps');
const { pointAt, mirrorRoot, cleanupMirrors } = require('./swarmmirror');

// deletions the owner asked for in words: a card with one of these may carry its deletions back by itself
// Matched only at the start of a word (so «тестер», «мастер», «кластер» do not count).
const DELETE_WORDS = /(?<!\p{L})(убер|убир|убра|удал|выпил|снес|сотри|стереть|стирай|очист|переимен|перенес|перемест|прибер|видал|перейменуй|remove|delete|drop|rename|move)/iu;
// a negation right before a delete word («не удаляй», «do not remove») cancels that word
const NEGATED_DELETE = /(?<!\p{L})(не|don['’]?t|do\s+not)\s+(\p{L}+\s+)?$/iu;

/** True when the text asks to delete or move something (a delete word not negated). */
function asksDelete(text) {
  const s = String(text || '');
  const re = new RegExp(DELETE_WORDS.source, 'giu');
  let m;
  while ((m = re.exec(s)) !== null) {
    if (!NEGATED_DELETE.test(s.slice(0, m.index))) return true;
  }
  return false;
}
const AUTO_DELETE_MAX = 10; // deletions carried back by themselves in one request

// Package commands: an install-like action changes the dependency folder of the copy
// The action may come after flags and values (npm --prefix sub install), in the same part of the command (up to ; & |).
const JS_PM = /\b(npm|pnpm|yarn|bun)(\.cmd|\.exe)?\b[^;&|]*?(?<![\w.\/-])(ci|install|i|add|uninstall|remove|rm|un|update|up|upgrade|prune|dedupe|rebuild|link|unlink)(?![\w-])/i;
const YARN_BARE = /\byarn(?:\s+-[^\s;&|"'`)]*)*\s*(?=$|[;&|"'`)])/i;
const CARGO_VENDOR = /\bcargo\b[^;&|]*?(?<![\w.\/-])vendor(?![\w-])/i;
const COMPOSER = /\bcomposer\b[^;&|]*?(?<![\w.\/-])(install|require|update|remove)(?![\w-])/i;
const GO_VENDOR = /\bgo\b[^;&|]*?(?<![\w.\/-])mod\s+vendor(?![\w-])/i;
const GLOBAL_FLAG = /(^|\s)(-g|--global|--location=global)(?=\s|$|["'`)])/i;
// pip: the program name (pip, pip3.11, .venv/bin/pip, uv pip, python -m pip, py -m pip), flags, then the action
const PIP_INSTALL = /(?<![\w-])(?:pip\d*(?:\.\d+)?(?:\.exe)?|uv\s+pip|(?:python\d*(?:\.\d+)?|py)(?:\.exe)?\b[^;&|]*?\s-m\s+pip)\b[^;&|]*?(?<![\w.\/-])(install|uninstall)(?![\w-])/i;
const GLOBAL_CMDS = [
  /\bcargo\b[^;&|]*?(?<![\w.\/-])install(?![\w-])/i,
  /\bpoetry\b[^;&|]*?(?<![\w.\/-])(add|install|remove|update)(?![\w-])/i,
  /\bpipx\b/i,
];

const MSG = {
  Russian: {
    written: 'Перенёс в проект',
    deleted: 'Удалил в проекте',
    changed: 'не перенёс, вы меняли файл',
    version: 'версия роя',
    other: 'не перенёс',
    reason: 'причина',
    mixed: 'не перенёс, файл трогала непринятая карточка',
    pending: 'ждут вашего «да» на удаление',
    dropped: 'Удаления не делаю',
    secret: 'чего не было в копии (секреты)',
    left: 'осталось только в копии',
    copy: 'путь копии',
    deps: 'изменились настоящие зависимости',
    depsSize: (mb) => `зависимости скопированы в папку OfflineForeman для роя: ${mb} МБ`,
    depsNone: (l) => `не подключил зависимости (рой работает без них): ${l}`,
    depsWhy: { deps_space: 'не хватило места на диске', deps_time: 'не хватило времени или остановлено', deps_failed: 'не удалось скопировать' },
    depsLaunchers: (n) => `запускалки venv не положены: ${n}; запускайте через python -m`,
    depsLinks: (l) => `ссылки наружу проекта не воссозданы: ${l}`,
    error: 'ошибка переноса',
    undo: 'Отменить: напишите «откати».',
    restored: 'вернул',
    notRestored: 'не вернул, файл меняли после роя',
    nothingUndo: 'Откатывать нечего.',
    savedAside: (p, as) => `имя ${p} уже занято, этот файл не тронул; прежнюю версию сохранил как ${as}`,
    undoBusy: 'проект сейчас занят, отмена не выполнена, повторите',
    recovered: 'Восстановил незавершённый перенос',
    recoveredPart: 'Незавершённый перенос восстановил не полностью',
    recoverFail: 'Не смог восстановить незавершённый перенос',
    recoverBusy: '(занят). Проверьте файлы; повторю при следующем запуске',
    undoFinished: (l) => `Довёл прерванную отмену${l ? ` запроса «${l}»` : ''}`,
    undoFinishFail: (l) => `Не смог довести прерванную отмену${l ? ` запроса «${l}»` : ''}; напишите «откати» ещё раз`,
    newerKept: 'не тронул, после обрыва файл переносили заново',
    notRecovered: 'не смог вернуть',
    project: 'проект',
    carryFail: 'Сделано в копии, перенести не удалось',
    busy: 'проект занят, перенос не сделан',
    conflict: 'вы поменяли файл',
    copyShort: 'копия',
    noFiles: 'ничего',
    onlyNumber: 'проваленное и спорное переношу только по номеру',
    noNumber: 'нет карточки с номером',
    nothingDone: 'ничего не перенёс',
    nothing: 'Переносить нечего.',
    shared: 'без номера не переношу, файл общий с проваленной или спорной карточкой',
    still: 'Непринятое в копии',
    hint: 'Чтобы перенести, напишите «перенеси» (только непроверенное) или «перенеси 2» (по номеру).',
    unver: 'не проверено',
    stopped: 'остановлено',
    willDelete: 'удалит',
    badLabel: 'провалено или спорно',
    uncarried: 'не перенесено',
    locked: (x) => `файл ${x} занят другой программой (или защищён от записи), ничего из этой карточки не перенесено; напишите «перенеси»`,
    interrupted: (l, c, d, u) => `Прошлый запрос «${l}» прервался. Уже перенесено в проект: ${c.length ? c.join(', ') : 'ничего'}${u ? ' (отменить: «откати»)' : ''}. Остальная работа в копии: ${d}`,
    broken: 'журнал переноса повреждён, проверьте файлы проекта; папка журнала',
    leftFrom: (l, items, nums, dir) => `Из прошлого запроса «${l}» в копии осталось: ${items}; перенести: «перенеси ${nums}»; копия: ${dir}`,
    nothingLast: 'В последнем запросе переносить нечего.',
    undoOf: (l) => `Откатываю запрос «${l}»`,
    undoCarry: 'Откатываю перенос роя',
    undoPartial: 'Отмену этого запроса оставил незаконченной, прошлые запросы не трогаю; повторное «откати» попробует его же.',
    undoBroken: 'Журнал переноса повреждён, проверьте файлы проекта. Отмену этого запроса оставил незаконченной, прошлые запросы не трогаю.',
    notAll: (w, c) => [w.length ? `ждут «да» на удаление: ${w.join(', ')}` : '', c.length ? `остались в копии: ${c.join(', ')}` : ''].filter(Boolean).join('; '),
  },
  Ukrainian: {
    written: 'Переніс у проєкт',
    deleted: 'Видалив у проєкті',
    changed: 'не переніс, ви змінювали файл',
    version: 'версія роя',
    other: 'не переніс',
    reason: 'причина',
    mixed: 'не переніс, файл чіпала неприйнята картка',
    pending: 'чекають вашого «так» на видалення',
    dropped: 'Видалення не роблю',
    secret: 'чого не було в копії (секрети)',
    left: 'лишилось тільки в копії',
    copy: 'шлях копії',
    deps: 'змінилися справжні залежності',
    depsSize: (mb) => `залежності скопійовано в папку OfflineForeman для роя: ${mb} МБ`,
    depsNone: (l) => `не підключив залежності (рій працює без них): ${l}`,
    depsWhy: { deps_space: 'не вистачило місця на диску', deps_time: 'не вистачило часу або зупинено', deps_failed: 'не вдалося скопіювати' },
    depsLaunchers: (n) => `запускачі venv не покладено: ${n}; запускайте через python -m`,
    depsLinks: (l) => `посилання назовні проєкту не відтворено: ${l}`,
    error: 'помилка перенесення',
    undo: 'Відмінити: напишіть «відкоти».',
    restored: 'повернув',
    notRestored: 'не повернув, файл змінювали після роя',
    nothingUndo: 'Відкочувати нічого.',
    savedAside: (p, as) => `ім’я ${p} вже зайняте, цей файл не чіпав; попередню версію зберіг як ${as}`,
    undoBusy: 'проєкт зараз зайнятий, скасування не виконано, повторіть',
    recovered: 'Відновив незавершений перенос',
    recoveredPart: 'Незавершений перенос відновив не повністю',
    recoverFail: 'Не зміг відновити незавершений перенос',
    recoverBusy: '(зайнятий). Перевірте файли; повторю під час наступного запуску',
    undoFinished: (l) => `Довів перерване скасування${l ? ` запиту «${l}»` : ''}`,
    undoFinishFail: (l) => `Не зміг довести перерване скасування${l ? ` запиту «${l}»` : ''}; напишіть «відкоти» ще раз`,
    newerKept: 'не чіпав, після обриву файл переносили заново',
    notRecovered: 'не зміг повернути',
    project: 'проєкт',
    carryFail: 'Зроблено в копії, перенести не вдалося',
    busy: 'проєкт зайнятий, перенесення не зроблено',
    conflict: 'ви змінили файл',
    copyShort: 'копія',
    noFiles: 'нічого',
    onlyNumber: 'провалене і спірне переношу лише за номером',
    noNumber: 'немає картки з номером',
    nothingDone: 'нічого не переніс',
    nothing: 'Переносити нічого.',
    shared: 'без номера не переношу, файл спільний з проваленою або спірною карткою',
    still: 'Неприйняте в копії',
    hint: 'Щоб перенести, напишіть «перенеси» (лише неперевірене) або «перенеси 2» (за номером).',
    unver: 'не перевірено',
    stopped: 'зупинено',
    willDelete: 'видалить',
    badLabel: 'провалено або спірно',
    uncarried: 'не перенесено',
    locked: (x) => `файл ${x} зайнятий іншою програмою (або захищений від запису), нічого з цієї картки не перенесено; напишіть «перенеси»`,
    interrupted: (l, c, d, u) => `Минулий запит «${l}» перервався. Уже перенесено в проєкт: ${c.length ? c.join(', ') : 'нічого'}${u ? ' (скасувати: «відкоти»)' : ''}. Решта роботи в копії: ${d}`,
    broken: 'журнал перенесення пошкоджено, перевірте файли проєкту; папка журналу',
    leftFrom: (l, items, nums, dir) => `З минулого запиту «${l}» у копії лишилось: ${items}; перенести: «перенеси ${nums}»; копія: ${dir}`,
    nothingLast: 'В останньому запиті переносити нічого.',
    undoOf: (l) => `Відкочую запит «${l}»`,
    undoCarry: 'Відкочую перенесення роя',
    undoPartial: 'Скасування цього запиту лишив незавершеним, минулі запити не чіпаю; повторне «відкоти» спробує його ж.',
    undoBroken: 'Журнал перенесення пошкоджено, перевірте файли проєкту. Скасування цього запиту лишив незавершеним, минулі запити не чіпаю.',
    notAll: (w, c) => [w.length ? `чекають «так» на видалення: ${w.join(', ')}` : '', c.length ? `лишилися в копії: ${c.join(', ')}` : ''].filter(Boolean).join('; '),
  },
  English: {
    written: 'Carried to the project',
    deleted: 'Deleted in the project',
    changed: 'not carried, you changed the file',
    version: 'swarm version',
    other: 'not carried',
    reason: 'reason',
    mixed: 'not carried, a card not accepted touched the file',
    pending: 'waiting for your yes to delete',
    dropped: 'Not deleting',
    secret: 'not in the copy (secrets)',
    left: 'only in the copy now',
    copy: 'copy folder',
    deps: 'the real dependencies changed',
    depsSize: (mb) => `dependencies copied into the hub folder for the swarm: ${mb} MB`,
    depsNone: (l) => `dependencies not connected (the swarm works without them): ${l}`,
    depsWhy: { deps_space: 'not enough disk space', deps_time: 'out of time or stopped', deps_failed: 'could not be copied' },
    depsLaunchers: (n) => `venv launchers not put into the copy: ${n}; run them with python -m`,
    depsLinks: (l) => `links leading out of the project not recreated: ${l}`,
    error: 'carry failed',
    undo: 'To undo: write "undo".',
    restored: 'restored',
    notRestored: 'not restored, the file was changed after the swarm',
    nothingUndo: 'Nothing to undo.',
    savedAside: (p, as) => `the name ${p} is taken, that file is left alone; the earlier version is saved as ${as}`,
    undoBusy: 'the project is busy now, undo not done, try again',
    recovered: 'Recovered an unfinished carry',
    recoveredPart: 'Recovered an unfinished carry only partly',
    recoverFail: 'Could not recover an unfinished carry',
    recoverBusy: '(busy). Check the files; will retry at the next start',
    undoFinished: (l) => `Finished the cut-off undo${l ? ` of the request "${l}"` : ''}`,
    undoFinishFail: (l) => `Could not finish the cut-off undo${l ? ` of the request "${l}"` : ''}; write "undo" again`,
    newerKept: 'left alone, the file was carried again after the cut',
    notRecovered: 'could not restore',
    project: 'project',
    carryFail: 'Done in the copy, could not carry to the project',
    busy: 'the project is busy, nothing was carried',
    conflict: 'you changed the file',
    copyShort: 'copy',
    noFiles: 'nothing',
    onlyNumber: 'failed and disputed are carried only by number',
    noNumber: 'no card with number',
    nothingDone: 'nothing carried',
    nothing: 'Nothing to carry.',
    shared: 'without a number not carried, the file is shared with a failed or disputed card',
    still: 'Not accepted, in the copy',
    hint: 'To carry, write "transfer" (unverified only) or "transfer 2" (by number).',
    unver: 'not verified',
    stopped: 'stopped',
    willDelete: 'deletes',
    badLabel: 'failed or disputed',
    uncarried: 'not carried',
    locked: (x) => `file ${x} is held by another program (or write-protected), nothing of this card was carried; write "transfer"`,
    interrupted: (l, c, d, u) => `The earlier request "${l}" was cut off. Already carried to the project: ${c.length ? c.join(', ') : 'nothing'}${u ? ' (undo: "undo")' : ''}. The rest of the work is in the copy: ${d}`,
    broken: 'the carry journal is damaged, check the project files; journal folder',
    leftFrom: (l, items, nums, dir) => `From the earlier request "${l}" the copy still has: ${items}; to carry: "transfer ${nums}"; copy: ${dir}`,
    nothingLast: 'Nothing to carry in the last request.',
    undoOf: (l) => `Undoing the request "${l}"`,
    undoCarry: 'Undoing the carry of the swarm',
    undoPartial: 'The undo of this request is not finished, earlier requests are not touched; "undo" again will retry it.',
    undoBroken: 'The carry journal is damaged, check the project files. The undo of this request is not finished, earlier requests are not touched.',
    notAll: (w, c) => [w.length ? `deletions waiting for your "yes": ${w.join(', ')}` : '', c.length ? `left in the copy: ${c.join(', ')}` : ''].filter(Boolean).join('; '),
  },
};

// the refusal of a global install: the owner's words in the exact form the owner was promised
const YARN_GLOBAL = /\byarn\s+global\b/i;
const PIP_USER = /(^|\s)--user(?=\s|=|$|["'`)])/i;
const PIP_HINT = 'the swarm installs Python packages only into a virtual environment inside the copy: run `python -m venv .venv-copy`, then `.venv-copy/bin/python -m pip install ...` (Windows: .venv-copy\\Scripts\\python.exe)';
const GLOBAL_HINT = 'the swarm does not install packages globally: that would change the real machine. Install into the copy only (npm/pnpm/yarn/bun without -g, or a virtual environment inside the copy)';

// a process that holds a copy is alive: swarmcopy.holderAlive when it exists, else a signal 0 to the pid
function holderAliveOf(run) {
  if (typeof swarmcopy.holderAlive === 'function') return Boolean(swarmcopy.holderAlive(run));
  const pid = run && run.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function selfStampOf() {
  return typeof swarmcopy.selfStamp === 'function' ? swarmcopy.selfStamp() : null;
}

function copyIdOf(copy) {
  return String(copy.id || path.basename(String(copy.slot || copy.dir || 'copy')));
}

// the pairs of a case-only rename: [[deleted, added]] whose names differ only in case
function casePairs(list) {
  const del = new Map(list.deleted.map((p) => [p.toLowerCase(), p]));
  return list.added.filter((a) => del.has(a.toLowerCase()) && del.get(a.toLowerCase()) !== a).map((a) => [del.get(a.toLowerCase()), a]);
}

// files with the other half of every case-only rename one of them belongs to
function withPairs(files, pairs) {
  const set = new Set(files);
  for (const [d, a] of pairs) {
    if (set.has(d) || set.has(a)) {
      set.add(d);
      set.add(a);
    }
  }
  return [...set];
}

// a whole file, flushed to disk, then renamed over the old one
function writeDurable(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

// per project: {latest: copy id of the last request, next: the first free card number}. Not in swarm-pending: only states live there.
function metaFile(dataDir, realRoot) {
  return path.join(path.resolve(String(dataDir)), 'swarm-meta', `${projectName(realRoot)}.json`);
}

function readMeta(dataDir, realRoot) {
  try {
    const j = JSON.parse(fs.readFileSync(metaFile(dataDir, realRoot), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function writeMeta(dataDir, realRoot, patch) {
  writeDurable(metaFile(dataDir, realRoot), JSON.stringify({ ...readMeta(dataDir, realRoot), ...patch }));
}

// the project file that is held by another program: res.locked (swarmcopy) or an EPERM write error (until swarmcopy reports res.locked); null when none
function lockOf(res, rel, fallback) {
  if (!res) return null;
  if (res.stuck && res.stuck.length) return null; // some files stayed written: not "nothing was carried"
  if (res.locked) return String(res.locked);
  if (res.error && /^EPERM\b/.test(String(res.error))) return rel || fallback || '';
  return null;
}

function uniqList(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x !== ''))];
}

function textsOf(lang) {
  return MSG[lang] || MSG.English;
}

// Removes a link in the copy (never follows it). True when nothing is left at p or a real folder is there.
function unlinkCopyDep(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return true; // nothing there
  }
  if (!st.isSymbolicLink()) return false;
  try {
    fs.unlinkSync(p);
    return true;
  } catch {
    try {
      fs.rmdirSync(p);
      return true;
    } catch {
      return false;
    }
  }
}

// Queues what the owner must hear about a sync of the dependencies; each thing is said once per request (kept in the copy).
function noteDeps(copy, res) {
  if (!res) return;
  const said = new Set(copy.depsSaid || []);
  const notes = copy.depsNotes || [];
  const fresh = (key) => !said.has(key) && Boolean(said.add(key));
  if (res.announce) notes.push({ k: 'size', mb: Math.max(1, Math.round(res.bytes / (1024 * 1024))) });
  const none = res.failed.filter((f) => fresh(`none:${f.path}:${f.reason}`));
  if (none.length) notes.push({ k: 'none', list: none.map((f) => ({ path: f.path, reason: f.reason })) });
  if (res.launchers && fresh('launchers')) notes.push({ k: 'launchers', n: res.launchers });
  const links = res.skipped.map((x) => x.path).filter((p) => fresh(`link:${p}`));
  if (links.length) notes.push({ k: 'links', paths: links.slice(0, 5), more: Math.max(0, links.length - 5) });
  copy.depsNotes = notes;
  copy.depsSaid = [...said];
}

function depsNoteLine(T, n) {
  if (n.k === 'size') return T.depsSize(n.mb);
  if (n.k === 'none') return T.depsNone(n.list.map((f) => `${f.path} (${T.depsWhy[f.reason]})`).join(', '));
  if (n.k === 'launchers') return T.depsLaunchers(n.n);
  return T.depsLinks(`${n.paths.join(', ')}${n.more ? ` (+${n.more})` : ''}`);
}

// Links of an own folder that lead into the mirror (or through its cur link into the copy) are made to stay in the copy.
function keepLinksInCopy(copy, from, to) {
  const cur = path.join(fs.realpathSync(mirrorRoot(copy.dataDir, copy.root)), 'cur'); // as the mirror writes it
  const under = (base, p) => {
    const r = path.relative(base, p);
    return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)) ? r : null;
  };
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      if (!e.isSymbolicLink()) continue;
      const target = path.resolve(dir, fs.readlinkSync(p));
      const own = under(from, target);
      const viaCur = under(cur, target);
      if (own === null && viaCur === null) continue;
      const next = own !== null ? path.join(to, own) : path.join(copy.dir, viaCur);
      let isDir = true;
      try {
        isDir = fs.statSync(target).isDirectory();
      } catch {
        // dangling
      }
      unlinkCopyDep(p);
      fs.symlinkSync(next, p, process.platform === 'win32' ? (isDir ? 'junction' : 'file') : null);
    }
  };
  walk(to);
}

// Replaces the link rel in the copy with a real copy of the folder: from the mirror, whose links never lead into the
// owner's project (a copy without a data folder has no mirror). Returns null or a refusal line.
function ownCopyOf(copy, rel) {
  const inCopy = path.join(copy.dir, rel);
  let real = path.join(copy.root, rel);
  let st = null;
  try {
    st = fs.lstatSync(inCopy);
  } catch {
    st = null;
  }
  if (st && !st.isSymbolicLink()) return null; // already the copy's own folder: nothing to do
  if (copy.dataDir) {
    try {
      real = fs.realpathSync(path.join(mirrorRoot(copy.dataDir, copy.root), 't', rel));
    } catch (e) {
      return `the folder ${rel} could not be copied: ${e && e.message ? e.message : e}`;
    }
  }
  if (!unlinkCopyDep(inCopy)) return `the link ${rel} in the copy could not be removed`;
  try {
    fs.cpSync(real, inCopy, { recursive: true, verbatimSymlinks: true });
    if (copy.dataDir) keepLinksInCopy(copy, real, inCopy);
  } catch (e) {
    return `the folder ${rel} could not be copied: ${e && e.message ? e.message : e}`;
  }
  return null;
}

// A refusal the swarm does not turn into a question to the owner: the call is not run, the work goes on.
function noAsk(why) {
  return { why, noAsk: true };
}

// Walks from the copy folder down to folder p: every folder on the way must be a real folder, not a link (lstat).
function realChainInCopy(copyDir, p) {
  const rel = path.relative(copyDir, p);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  let cur = copyDir;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  }
  return true;
}

// A program token of a virtual environment: <dir>/bin/python|python3|pip|pip3 or <dir>\Scripts\python.exe|pip.exe.
// Returns {dir, progDir, kind: 'py'|'pip'} with the paths resolved from cwd, or null.
function venvProgram(tok, cwd) {
  const t = String(tok).replace(/\\/g, '/');
  const m = /^(.+)\/bin\/(python3?|pip3?)$/.exec(t) || /^(.+)\/Scripts\/(python|pip)\.exe$/i.exec(t);
  if (!m) return null;
  return {
    dir: path.resolve(cwd, m[1]),
    progDir: path.resolve(cwd, path.dirname(t)),
    kind: /^py/i.test(m[2]) ? 'py' : 'pip',
  };
}

// The words of a command text, split as runcmd.parseCommand does it (the program really gets these): '...' and "..."
// group words and are removed, a backslash is an ordinary character (Windows paths). ; & | and new lines outside
// quotes end a part. -> {parts: [[{value, start, end, quoted}]], broken: unbalanced quotes}
function commandParts(text) {
  const s = String(text);
  const parts = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = (at) => {
    if (word) words.push({ ...word, end: at });
    word = null;
  };
  const endPart = (at) => {
    endWord(at);
    if (words.length) parts.push(words);
    words = [];
  };
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else word.value += ch;
    } else if (ch === ' ' || ch === '\t') endWord(i);
    else if (';&|\r\n'.includes(ch)) endPart(i);
    else {
      if (!word) word = { value: '', start: i, quoted: false };
      if (ch === '"' || ch === '\'') {
        quote = ch;
        word.quoted = true;
      } else word.value += ch;
    }
  }
  endPart(s.length);
  return { parts, broken: quote !== null };
}

// One command part (between ; & |) that installs Python packages: it must start with a venv program inside the copy.
function venvPipWhy(copy, cwd, part) {
  const toks = (commandParts(part).parts[0] || []).map((w) => w.value.replace(/^`+|`+$/g, '')).filter(Boolean);
  const prog = toks.length ? venvProgram(toks[0], cwd) : null;
  if (!prog) return PIP_HINT;
  if (!realChainInCopy(copy.dir, prog.progDir) || !realChainInCopy(copy.dir, prog.dir)) return PIP_HINT;
  try {
    if (!fs.lstatSync(path.join(prog.dir, 'pyvenv.cfg')).isFile()) return PIP_HINT;
  } catch {
    return PIP_HINT;
  }
  const rest = toks.slice(1);
  let i = 0;
  if (prog.kind === 'py') {
    if (rest[0] !== '-m' || rest[1] !== 'pip') return PIP_HINT;
    i = 2;
  }
  while (i < rest.length && rest[i].startsWith('-')) i += 1;
  return /^(install|uninstall)$/i.test(rest[i] || '') ? null : PIP_HINT;
}

// The venv-creation rule: a venv may not be created in a folder linked to the project (the owner's real
// folder, also through the copy's link), or inside one. The refusal names the way out.
const VENV_LINKED_HINT = 'the swarm creates a virtual environment only in a new folder of the copy, never in a folder linked to the project (that would write into the real one): run `python -m venv .venv-copy`';
const VENV_CMD = /^(python\d*(\.\d+)?(\.exe)?|py(\.exe)?|virtualenv(\.exe)?|uv(\.exe)?)$/i;

const VENV_UNCLEAR_HINT = 'the swarm cannot tell for sure which folder this command would create a virtual environment in, so it is refused; write it plainly, without variables, escapes or nested quotes: `python -m venv .venv-copy`';
const VENV_WORD = /(-m\s*venv|\buv(\.exe)?\s+venv|virtualenv)/i; // a command that creates a venv, not a folder named so
const VENV_SHELL = /^(cmd|bash|sh|zsh|dash|powershell|pwsh)(\.exe)?$/i;
const VENV_SHELL_FLAG = /^(\/[ck]|-[a-z]*c|-command)$/i;
const VENV_WRAPPERS = /^(env|command|nohup|time|call|exec|sudo)(\.exe)?$/i;

// The folder argument(s) of a venv creation in the words of one command part, or null when the part creates no venv.
// python|python3|py -m venv <dir>, virtualenv <dir>, uv venv [dir] (no dir: .venv). Every non-flag argument counts.
function venvArgs(words) {
  const toks = words.map((w) => w.value);
  if (!toks.length) return null;
  const prog = toks[0].replace(/^[`({]+/, '').replace(/\\/g, '/').split('/').pop();
  if (!VENV_CMD.test(prog)) return null;
  let from = 1;
  if (/^uv(\.exe)?$/i.test(prog)) {
    if (toks[1] !== 'venv') return null;
    from = 2;
    if (!toks.slice(from).some((x) => !x.startsWith('-'))) return [{ value: '.venv', quoted: false }];
  } else if (!/^virtualenv/i.test(prog)) {
    const i = toks.findIndex((x, k) => k > 0 && (x === '-mvenv' || (x === '-m' && toks[k + 1] === 'venv')));
    if (i < 0) return null;
    from = toks[i] === '-mvenv' ? i + 1 : i + 2;
  }
  return words.slice(from).filter((w) => !w.value.startsWith('-'));
}

// {targets: [folders], unclear: true when a venv may be created in a folder that cannot be told}. Commands inside
// cmd /c, bash -c, powershell -Command are read too.
function venvTargetsOf(text, depth = 0) {
  const s = String(text);
  const out = { targets: [], unclear: false };
  const { parts, broken } = commandParts(s);
  if (broken && VENV_WORD.test(s)) out.unclear = true;
  for (const all of parts) {
    let i = 0;
    while (i < all.length && (/^[A-Za-z_]\w*=/.test(all[i].value) || VENV_WRAPPERS.test(all[i].value.split(/[\\/]/).pop()))) i += 1;
    const words = all.slice(i);
    if (!words.length) continue;
    const raw = s.slice(words[0].start, words[words.length - 1].end);
    if (VENV_SHELL.test(words[0].value.split(/[\\/]/).pop())) {
      const at = words.findIndex((w, k) => k > 0 && VENV_SHELL_FLAG.test(w.value));
      const rest = at < 0 ? [] : words.slice(at + 1);
      if (!rest.length) continue;
      if (depth >= 3 || /\\["' ]/.test(raw)) {
        if (VENV_WORD.test(raw)) out.unclear = true;
        if (depth >= 3) continue;
      }
      let inner = s.slice(rest[0].start, rest[rest.length - 1].end);
      if (/^cmd/i.test(words[0].value.split(/[\\/]/).pop())) {
        if (inner.length > 1 && inner.startsWith('"') && inner.endsWith('"')) inner = inner.slice(1, -1);
      } else if (rest.length === 1) inner = rest[0].value;
      const sub = venvTargetsOf(inner, depth + 1);
      out.targets.push(...sub.targets);
      out.unclear = out.unclear || sub.unclear;
      continue;
    }
    const args = venvArgs(words);
    if (!args) continue;
    // a variable, a command substitution, a cmd escape or an escaped space: the real folder is not the written one
    if (args.some((w) => /[$%`^]/.test(w.value) || (!w.quoted && w.value.endsWith('\\')))) out.unclear = true;
    out.targets.push(...args.map((w) => w.value));
  }
  return out;
}

// True when abs is a linked folder of the copy (its name in the copy or the owner's real folder) or inside one.
function inLinked(copy, abs) {
  for (const l of copy.linked || []) {
    const parts = String(l).split(/[\\/]/).filter(Boolean);
    for (const base of [copy.dir, copy.root].filter(Boolean)) {
      const rel = path.relative(path.join(base, ...parts), abs);
      if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) return true;
    }
  }
  // a dependency folder that was not connected: in the copy the swarm may make its own, never in the real project
  for (const m of copy.missing || []) {
    if (!/^deps_/.test(m.reason) || !copy.root) continue;
    const rel = path.relative(path.join(copy.root, ...m.path.split('/')), abs);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) return true;
  }
  return false;
}

// null, or the refusal when a part creates a venv in a linked folder of the copy.
function venvWhy(copy, text, cwd) {
  const base = typeof cwd === 'string' ? cwd : copy.dir;
  const { targets, unclear } = venvTargetsOf(text);
  for (const t of targets) {
    // both readings of a backslash: the separator of Windows and, elsewhere, a part of the name
    for (const form of [t, t.replace(/\\/g, '/')]) {
      if (inLinked(copy, path.resolve(base, form))) return VENV_LINKED_HINT;
    }
  }
  return unclear ? VENV_UNCLEAR_HINT : null;
}

// The pip rule: null, or the refusal line for a command that installs Python packages outside a venv inside the copy.
function pipWhy(copy, text, cwd) {
  const base = typeof cwd === 'string' ? cwd : copy.dir;
  for (const part of text.split(/[;&|\r\n]+/)) {
    if (!PIP_INSTALL.test(part)) continue;
    if (PIP_USER.test(part)) return `pip --user installs into the real machine. ${PIP_HINT}`;
    const why = venvPipWhy(copy, base, part);
    if (why) return why;
  }
  return null;
}

/**
 * The rule for dependency folders and installs of a copy: null (the command may run) or {why, noAsk: true}.
 * cmdText is the whole command text (also inside cmd /c, bash -c). cwd: the folder of the command (inside the copy).
 * Global installs and Python installs outside a venv in the copy are always refused, without a question to the owner.
 * A node_modules or vendor link of the copy is replaced by the copy's own folder, then the command runs.
 */
function depsRule(copy, cmdText, { cwd } = {}) {
  const text = String(cmdText || '');
  // a linked folder counts by its last segment (sub/node_modules, a/b/vendor), case-insensitively
  const linkedNamed = (names) => copy.linked.filter((l) => names.includes(String(l).split(/[\\/]/).pop().toLowerCase()));
  const jsInstall = JS_PM.test(text) || YARN_BARE.test(text);
  if (YARN_GLOBAL.test(text) || (jsInstall && GLOBAL_FLAG.test(text))) return noAsk(GLOBAL_HINT);
  if (GLOBAL_CMDS.some((re) => re.test(text))) return noAsk(GLOBAL_HINT);
  const venv = venvWhy(copy, text, cwd);
  if (venv) return noAsk(venv);
  const pip = pipWhy(copy, text, cwd);
  if (pip) return noAsk(pip);
  if (jsInstall) {
    const names = linkedNamed(['node_modules']);
    if (!names.length) return null;
    for (const rel of names) {
      const why = ownCopyOf(copy, rel);
      if (why) return noAsk(why);
      copy.linked.splice(copy.linked.indexOf(rel), 1);
    }
    return null;
  }
  if (CARGO_VENDOR.test(text) || COMPOSER.test(text) || GO_VENDOR.test(text)) {
    const names = linkedNamed(['vendor']);
    if (!names.length) return null;
    for (const rel of names) {
      const why = ownCopyOf(copy, rel);
      if (why) return noAsk(why);
      copy.linked.splice(copy.linked.indexOf(rel), 1);
    }
    return null;
  }
  return null;
}

/**
 * Opens the copy of the owner's project for one swarm request.
 * Returns {ok:true, work} or {ok:false, message}. The copy is made under dataDir; nothing is written to the project here.
 */
async function openWork({ dataDir, realRoot, signal, mirror } = {}) {
  const r = await openCopy({ root: realRoot, dataDir, include: ['.localhub/rules.md'], signal, mirror });
  if (!r.ok) return { ok: false, message: r.message };
  noteDeps(r.copy, r.copy.depsSync);
  delete r.copy.depsSync;
  await setAside({ dataDir, realRoot });
  return { ok: true, work: makeWork({ copy: r.copy, dataDir, realRoot }) };
}

// The state of the earlier request that still has something to decide or carry: it keeps its own state file (<project>~<copy id>.json)
async function stillWaits(j) {
  if (Array.isArray(j.pendingDeletes) && j.pendingDeletes.length) return true;
  if (j.status === 'waiting' || j.status === 'stopped' || j.running) return true;
  const cards = Array.isArray(j.cards) ? j.cards : [];
  if (!cards.length) return false;
  let changed;
  try {
    const l = await listChanges(j.copy);
    changed = new Set([...l.added, ...l.modified, ...l.deleted]);
  } catch {
    return true;
  }
  return cards.some((c) => Array.isArray(c.files) && c.files.some((p) => changed.has(p)));
}

/** Before a new request: the state of the last one moves aside (or goes, when nothing waits). */
async function setAside({ dataDir, realRoot }) {
  const main = stateFileFor(dataDir, realRoot, null);
  const j = fs.existsSync(main) ? readStateFile(main, dataDir) : null;
  if (j && !(await stillWaits(j))) {
    try {
      fs.unlinkSync(main);
    } catch {
      // nothing to remove
    }
  } else if (j) {
    fs.renameSync(main, path.join(path.dirname(main), `${projectName(realRoot)}~${copyIdOf(j.copy)}.json`));
  }
}

// restore: the saved state of the request (readState), or null for a fresh request
function makeWork({ copy, dataDir, realRoot, restore = null }) {
  const saved = restore || {};
  // card id -> its number: given once, unique in the project for good (an old "перенеси N" never reaches another card)
  const numbers = new Map(Object.entries(saved.numbers || {}));
  for (const c of Array.isArray(saved.cards) ? saved.cards : []) if (Number.isInteger(c.n)) numbers.set(String(c.id), c.n);
  const touchedBy = new Map(Object.entries(saved.touched || {}).map(([id, list]) => [id, new Set(list)])); // card id -> Set of project-relative paths the guard saw the card touch
  const applyIds = Array.isArray(saved.applyIds) ? saved.applyIds.slice() : [];
  let request = { cards: Array.isArray(saved.cards) ? saved.cards : [], parent: saved.parent || null, status: saved.status || null };
  const copyId = copyIdOf(copy); // the copy this request works in: its undo group and its state name it
  let groupKey = null; // key of the undo group being built (one group per request, per carry, per yes); the group is on disk from its first apply
  let keySeq = 0;
  let label = typeof saved.label === 'string' ? saved.label : ''; // the owner's words of the request, first ~60 characters
  const carriedFiles = Array.isArray(saved.carried) ? saved.carried.slice() : []; // project files this request has carried so far
  let groupPrev = {}; // copy.files values before the group's changes: restored by "откати"
  let closedNow = false; // the copy was closed by finish: its state is dropped
  const recovered = []; // unfinished carries a carry of this request put back first: said once in the next reply
  const written = [];
  const deleted = [];
  const conflicts = [];
  const keptAside = []; // [{path, as}] of carries of this request, said once
  const errors = [];
  const secretNames = copy.missing.filter((m) => m.reason === 'secret').map((m) => m.path);
  let pendingDeletes = Array.isArray(saved.pendingDeletes) ? saved.pendingDeletes.slice() : []; // project-relative paths of deletions waiting for the owner's yes
  let mixedList = []; // files the last carries held back: another card that is not accepted touched them
  let autoDeleted = 0; // deletions carried back by themselves in this request
  const carryFails = []; // carries that did not reach the owner's folder: {kind: 'busy'|'conflict'|'error'|'locked', text, files}
  const uncarried = new Set(Array.isArray(saved.uncarried) ? saved.uncarried : []); // ids of accepted cards whose carry did not reach the owner
  const deps = (cmdText, opts) => depsRule(copy, cmdText, opts);
  const guardCopy = { realRoot: copy.root, linked: copy.linked, deps, dir: copy.dir, snapshot: copy.snapshot };

  function noteTouched(cardId, rels) {
    if (!touchedBy.has(cardId)) touchedBy.set(cardId, new Set());
    const set = touchedBy.get(cardId);
    for (const r of Array.isArray(rels) ? rels : []) if (typeof r === 'string' && r) set.add(r);
  }

  function touchedOf(cardId) {
    return touchedBy.get(cardId) || new Set();
  }

  // copied files that are not in the copy now (lstat only, nothing is read): a card's script deletes without naming them.
  // A file the owner removed from his project is still in the copy, so it is not here.
  function missingFiles() {
    const out = new Set();
    for (const rel of Object.keys(copy.files)) {
      try {
        fs.lstatSync(path.join(copy.dir, rel));
      } catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) out.add(rel);
      }
    }
    return out;
  }

  // files a card touched, minus the ones it rolled back or restored: what is left is what it may have changed
  function leftTouched(card) {
    const roll = card.roll || {};
    const gone = new Set([...(Array.isArray(roll.rolled) ? roll.rolled : []), ...(Array.isArray(roll.restored) ? roll.restored : [])]);
    const all = new Set([...Object.keys(roll.files || {}), ...touchedOf(card.id)]);
    return [...all].filter((p) => !gone.has(p));
  }

  // the files a card changed, as far as the swarm knows them (its own list and the guard's)
  function cardFilesOf(card) {
    const own = card.result && Array.isArray(card.result.files_changed) ? card.result.files_changed : [];
    return uniqList([...own, ...leftTouched(card)]);
  }

  // a carry that did not reach the owner's folder: the card stays in the copy and the reply says so
  function noteCarryFail(kind, text, files) {
    carryFails.push({ kind, text: String(text || ''), files: uniqList(files) });
  }

  function cardText(card) {
    const parts = [card.owner_words, card.goal];
    for (const it of Array.isArray(card.items) ? card.items : []) {
      if (it) parts.push(it.text, it.quote);
    }
    return parts.filter((x) => typeof x === 'string').join(' ');
  }

  // an apply id of this request: kept in the request and in its undo group on disk at once
  function noteApply(applyId) {
    if (!applyId || applyIds.includes(applyId)) return;
    applyIds.push(applyId);
    if (!groupKey) groupKey = `${copyId}-${Date.now()}-${++keySeq}`;
    upsertGroup({ dataDir, realRoot, key: groupKey, id: applyId, prev: { ...groupPrev }, copyId, label });
    try {
      persistRunning(); // on disk before the first write: a kill in the middle still names the request and its copy
    } catch {
      // the state is not written: the undo group is
    }
  }

  // unfinished carries that went back before this one: kept for the reply, and off the undo stack
  function noteRecovered(list) {
    for (const r of Array.isArray(list) ? list : []) {
      recovered.push(r);
      if (r.ok) dropApply({ dataDir, realRoot, id: r.applyId });
    }
  }

  function recoveredLines(lang) {
    const T = textsOf(lang);
    return [...recovered.splice(0).map((r) => recoveryLine(T, r, realRoot)), ...savedLines(T, keptAside.splice(0))];
  }

  // after a carry: an apply that was rolled back whole leaves no group; what reached the project is in the state at once
  function settleApply(res) {
    noteRecovered(res.recovered);
    keptAside.push(...(res.saved || []));
    if (res.applyId && res.error && !(res.written || []).length && !(res.deleted || []).length) {
      const at = applyIds.indexOf(res.applyId);
      if (at >= 0) applyIds.splice(at, 1);
      dropApply({ dataDir, realRoot, id: res.applyId });
    } else if (res.applyId) {
      noteApply(res.applyId);
    }
    noteCarried(res);
    try {
      persistRunning();
    } catch {
      // the carry itself is done
    }
  }

  // the files a carry wrote or deleted: kept in the state of the request (the restart names them)
  function noteCarried(res) {
    for (const p of [...(res.written || []), ...(res.deleted || [])]) {
      if (!carriedFiles.includes(p)) carriedFiles.push(p);
    }
  }

  // the state of a request that is working now: a restart finds it with running (startup names what was carried)
  function persistRunning() {
    if (closedNow) return;
    writeState({ dataDir, realRoot, copyId, state: { ...stateOf(), running: { pid: process.pid, stamp: selfStampOf(), at: Date.now() } } });
  }

  function record(res) {
    settleApply(res);
    for (const p of res.written || []) written.push(p);
    for (const p of res.deleted || []) deleted.push(p);
    // a held file is told by its own line ("busy"), not again as a conflict or a raw error
    for (const c of res.conflicts || []) if (c.path !== res.locked) conflicts.push({ path: c.path, reason: c.reason, owner: c.owner, swarm: c.swarm });
    if (!res.locked && res.error && res.error !== 'busy') errors.push(String(res.error));
    if (res.error === 'busy') errors.push('the project is busy, nothing was carried');
  }

  // the files of a card that the carry may take now, the ones another unaccepted card touched, and its deletions
  async function transferCard(card, cards) {
    let lastWritten = null; // the project file the carry was writing last (for a lock message)
    const list = await listChanges(copy);
    const changed = new Set([...list.added, ...list.modified, ...list.deleted]);
    const own = new Set([
      ...(card.result && Array.isArray(card.result.files_changed) ? card.result.files_changed : []),
      ...leftTouched(card),
    ]);
    const pairs = casePairs(list);
    const renamed = new Set(pairs.map((x) => x[0])); // the old names: a rename, not a deletion that needs a yes
    const mine = withPairs([...own], pairs).filter((p) => changed.has(p));
    const mixed = new Set();
    for (const other of cards) {
      if (!other || other.id === card.id) continue;
      if (other.status === 'accepted' || other.status === 'new') continue;
      for (const p of leftTouched(other)) mixed.add(p);
    }
    for (const [d, a] of pairs) if (mixed.has(d) || mixed.has(a)) { mixed.add(d); mixed.add(a); }
    const deletes = mine.filter((p) => list.deleted.includes(p) && !renamed.has(p) && !mixed.has(p));
    const plain = mine.filter((p) => (!list.deleted.includes(p) || renamed.has(p)) && !mixed.has(p));
    const mixedHit = mine.filter((p) => mixed.has(p));
    const wordsAsk = asksDelete(cardText(card));
    const autoOk = wordsAsk && autoDeleted + deletes.length <= AUTO_DELETE_MAX;
    const takeDel = autoOk ? deletes : [];
    const waitDel = autoOk ? [] : deletes;
    for (const p of waitDel) if (!pendingDeletes.includes(p)) pendingDeletes.push(p);
    const only = [...plain, ...takeDel];
    const out = { mixed: mixedHit, pending: waitDel };
    if (only.length) {
      let res = null;
      keepPrev(only);
      try {
        res = await applyChanges(copy, { only, allowDeletes: true, onBeforeWrite: (rel) => { lastWritten = rel; }, onApplyStart: (id) => noteApply(id) });
      } catch (e) {
        noteRecovered(e && e.recovered);
        const msg = String(e && e.message ? e.message : e);
        errors.push(msg);
        uncarried.add(card.id);
        noteCarryFail('error', msg, only);
      }
      if (res) {
        record(res);
        autoDeleted += (res.deleted || []).filter((p) => !renamed.has(p)).length;
        const lk = lockOf(res, lastWritten, only[0]);
        if (lk) {
          uncarried.add(card.id);
          noteCarryFail('locked', lk, only);
        } else if (res.error === 'busy') {
          uncarried.add(card.id);
          noteCarryFail('busy', '', only);
        } else if (res.error) {
          uncarried.add(card.id);
          noteCarryFail('error', res.error, only);
        } else if (res.conflicts && res.conflicts.length) {
          noteCarryFail('conflict', '', res.conflicts.map((c) => c.path));
        } else {
          uncarried.delete(card.id);
        }
      }
    }
    return out;
  }

  // carries the deletions the owner has said yes to; a deletion that did not reach the project stays waiting
  async function applyPending(lang) {
    if (!pendingDeletes.length) return { ok: true, deleted: [], lines: [] };
    const T = textsOf(lang);
    const only = withPairs(pendingDeletes, casePairs(await listChanges(copy)));
    let res;
    keepPrev(only);
    try {
      res = await applyChanges(copy, { only, allowDeletes: true, onApplyStart: (id) => noteApply(id) });
    } catch (e) {
      noteRecovered(e && e.recovered);
      return { ok: false, deleted: [], lines: [`${T.error}: ${String((e && e.message) || e)}`] };
    }
    const lk = lockOf(res, pendingDeletes[0], pendingDeletes[0]);
    record(res);
    autoDeleted += (res.deleted || []).length;
    if (lk || res.error) {
      const gone = new Set(res.deleted || []);
      pendingDeletes = pendingDeletes.filter((p) => !gone.has(p));
      return { ok: false, deleted: res.deleted || [], lines: [lk ? T.locked(lk) : res.error === 'busy' ? T.busy : `${T.error}: ${res.error}`] };
    }
    // every asked deletion is decided now: carried, already gone, or a conflict (reported)
    pendingDeletes = pendingDeletes.filter((p) => !only.includes(p));
    return { ok: true, deleted: res.deleted || [], lines: [] };
  }

  // the owner said no: the waiting deletions are dropped; returns the line for the owner
  function dropPending(lang) {
    const T = textsOf(lang);
    const list = pendingDeletes.slice();
    pendingDeletes = [];
    return list.length ? [`${T.dropped}: ${list.join(', ')}`] : [];
  }

  // the lines of the carries that did not reach the owner's folder, first in the reply
  function carryLines(lang) {
    const T = textsOf(lang);
    return carryFails.map((f) => {
      if (f.kind === 'locked') return `${T.locked(f.text)}; ${T.copyShort}: ${copy.dir}`;
      const why = f.kind === 'busy' ? T.busy : f.kind === 'conflict' ? T.conflict : f.text;
      return `${T.carryFail}: ${why}: ${f.files.length ? f.files.join(', ') : T.noFiles}; ${T.copyShort}: ${copy.dir}`;
    });
  }

  function hasPending() {
    return pendingDeletes.length > 0;
  }

  // Before the swarm runs anything in a resumed or saved copy: the mirror is synced again, pointed at this copy and the
  // copy's links are set to it (an older copy may still link the real folder). {ok:false, message}: nothing may run.
  async function activate({ signal, mirror } = {}) {
    try {
      const res = await syncDeps(copy, { signal, ...mirror });
      // every linked folder may be the copy's own by now: the mirror still has to point here
      if (copy.linked.length) pointAt({ dataDir: copy.dataDir, realRoot: copy.root, copyDir: copy.dir });
      for (const rel of copy.linked) {
        if (!copy.depsStamp) copy.depsStamp = {};
        if (!copy.depsStamp[rel]) copy.depsStamp[rel] = stampOf(path.join(copy.root, rel));
      }
      noteDeps(copy, res);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  }

  // the lines about the dependencies not yet told to the owner
  function depsLines(lang) {
    const T = textsOf(lang);
    return (copy.depsNotes || []).splice(0).map((n) => depsNoteLine(T, n));
  }

  // the reminder line of the deletions still waiting for a yes ('' when none)
  function pendingLine(lang) {
    const T = textsOf(lang);
    return pendingDeletes.length ? `${T.pending}: ${pendingDeletes.join(', ')}` : '';
  }

  async function report(lang, { list = false } = {}) {
    const T = textsOf(lang);
    const lines = recoveredLines(lang);
    const dir = copy.dir;
    if (written.length) lines.push(`${T.written}: ${written.join(', ')}`);
    if (deleted.length) lines.push(`${T.deleted}: ${deleted.join(', ')}`);
    for (const c of conflicts) {
      if (c.reason === 'changed' || c.reason === 'exists' || c.reason === 'deleted_by_owner') {
        lines.push(`${T.changed}: ${c.path} (${T.version}: ${path.join(dir, c.path)})`);
      } else {
        lines.push(`${T.other}: ${c.path} (${T.reason}: ${c.reason})`);
      }
    }
    if (mixedList.length) lines.push(`${T.mixed}: ${mixedList.join(', ')}`);
    if (pendingDeletes.length) lines.push(`${T.pending}: ${pendingDeletes.join(', ')}`);
    if (secretNames.length) lines.push(`${T.secret}: ${secretNames.join(', ')}`);
    const after = await listChanges(copy);
    const left = [...after.added, ...after.modified, ...after.deleted].filter((p) => !pendingDeletes.includes(p));
    if (left.length) lines.push(`${T.left}: ${left.join(', ')}; ${T.copy}: ${dir}`);
    // the cards not accepted, with their files and the way to carry them
    const gone = goneOf(after);
    if (list && request.cards.length) lines.push(...request.cards.map((c) => formatCard(c, lang, gone)), textsOf(lang).hint);
    const dch = depsChanged(copy);
    if (dch.length) lines.push(`${T.deps}: ${dch.join(', ')}`);
    for (const e of errors) lines.push(`${T.error}: ${e}`);
    if (written.length || deleted.length) lines.push(T.undo);
    return lines.filter((x) => typeof x === 'string' && x.trim() !== '');
  }

  async function finish({ keep }) {
    const after = await listChanges(copy);
    const pending = pendingDeletes.length > 0;
    const hasChanges = after.added.length + after.modified.length + after.deleted.length > 0;
    // a carry that failed keeps the copy: the owner can see and take the files from it
    if (!keep && !hasChanges && !pending && carryFails.length === 0) {
      closeCopy(copy);
      closedNow = true;
      return { closed: true };
    }
    return { closed: false };
  }

  // remembers the copy.files values of the paths before a change, for the first change of each path in the group
  function keepPrev(rels) {
    for (const rel of rels) {
      if (!Object.prototype.hasOwnProperty.call(groupPrev, rel)) {
        groupPrev[rel] = Object.prototype.hasOwnProperty.call(copy.files, rel) ? copy.files[rel] : null;
      }
    }
  }

  // puts the apply ids of the group being built on the undo stack (one group)
  function flushGroup() {
    groupKey = null;
    groupPrev = {};
  }

  // the paths the copy changed now (added, modified, deleted)
  async function changedSet() {
    const list = await listChanges(copy);
    return new Set([...list.added, ...list.modified, ...list.deleted]);
  }

  function numberFor(id) {
    const key = String(id);
    if (!numbers.has(key)) {
      let next = readMeta(dataDir, realRoot).next;
      if (!Number.isInteger(next)) {
        next = 1;
        for (const { j } of statesOf(dataDir, realRoot)) for (const c of Array.isArray(j.cards) ? j.cards : []) if (c.n >= next) next = c.n + 1;
      }
      numbers.set(key, next);
      writeMeta(dataDir, realRoot, { next: next + 1 });
    }
    return numbers.get(key);
  }

  // the cards not accepted that have files in the copy
  async function listCards(cards) {
    const changed = await changedSet();
    const out = [];
    for (const card of Array.isArray(cards) ? cards : []) {
      const isUncarried = Boolean(card) && uncarried.has(card.id);
      if (!card || (card.status === 'accepted' && !isUncarried)) continue;
      const roll = card.roll && typeof card.roll === 'object' ? card.roll : {};
      const own = card.result && Array.isArray(card.result.files_changed) ? card.result.files_changed : [];
      const files = uniqList([...own, ...Object.keys(roll.files || {}), ...touchedOf(card.id)]).filter((p) => changed.has(p));
      if (!files.length) continue;
      const items = Array.isArray(card.items) ? card.items.filter((it) => it && typeof it === 'object') : [];
      out.push({
        n: numberFor(card.id),
        id: card.id,
        title: String(card.title || card.goal || card.id),
        items: items.map((it) => it.n),
        cls: isUncarried ? 'uncarried' : cardClass(card),
        files,
      });
    }
    // a card listed before that this run did not return keeps its place while the copy still has its files
    const seen = new Set((Array.isArray(cards) ? cards : []).map((c) => c && c.id));
    for (const c of request.cards) if (!seen.has(c.id) && c.files.some((p) => changed.has(p))) out.push(c);
    return out;
  }

  // the request's cards not accepted (after the run) and the request's status and parent, for the saved state
  function setRequest(cards, parent, status) {
    request = { cards: Array.isArray(cards) ? cards : [], parent: parent || null, status: status || null };
  }

  // "перенеси": cmd is {all: true} or {all: false, ns: [numbers]}. Returns the reply lines, or null
  // when there is nothing to carry from (no cards not accepted with files).
  async function carry(cmd, lang) {
    const T = textsOf(lang);
    const cards = request.cards;
    if (!cards.length) return null;
    const list = await listChanges(copy);
    const changed = new Set([...list.added, ...list.modified, ...list.deleted]);
    const pairs = casePairs(list);
    const eff = (c) => withPairs(c.files, pairs).filter((p) => changed.has(p));
    const badWith = cards.filter((c) => (c.cls === 'bad' || c.cls === 'stopped') && eff(c).length);
    const out = [];
    let selected = [];
    let files = [];
    let shared = [];
    if (cmd.all) {
      selected = cards.filter((c) => (c.cls === 'unverified' || c.cls === 'uncarried') && eff(c).length);
      if (!selected.length) return [badWith.length ? `${T.onlyNumber}: ${badWith.map((c) => c.n).join(', ')}` : T.nothing];
      files = uniqList(selected.flatMap(eff));
      // a file shared with an unselected failed or disputed card is not carried without a number
      const badFiles = new Set(badWith.flatMap(eff));
      shared = files.filter((p) => badFiles.has(p));
      files = files.filter((p) => !badFiles.has(p));
    } else {
      for (const n of cmd.ns) {
        const c = cards.find((x) => x.n === n);
        if (!c) return [`${T.noNumber} ${n}; ${T.nothingDone}`];
        if (!selected.includes(c)) selected.push(c);
      }
      files = uniqList(selected.flatMap(eff));
    }
    if (shared.length) out.push(`${T.shared}: ${shared.join(', ')}`);
    if (!files.length) {
      if (!out.length) out.push(T.nothing);
      return out;
    }
    keepPrev(files);
    let res = null;
    let lastWritten = null;
    try {
      res = await applyChanges(copy, { only: files, allowDeletes: true, onBeforeWrite: (rel) => { lastWritten = rel; }, onApplyStart: (id) => noteApply(id) });
    } catch (e) {
      noteRecovered(e && e.recovered);
      out.push(...recoveredLines(lang), `${T.error}: ${String((e && e.message) || e)}`);
    }
    const lk = res ? lockOf(res, lastWritten, files[0]) : null;
    if (res) {
      settleApply(res);
      out.push(...recoveredLines(lang));
      if (lk) {
        // a file held by another program: nothing of the card is carried, the card stays in the list
        out.push(T.locked(lk));
      } else if (res.error === 'busy') {
        out.push(T.busy);
      } else {
        if (res.written && res.written.length) out.push(`${T.written}: ${res.written.join(', ')}`);
        if (res.deleted && res.deleted.length) out.push(`${T.deleted}: ${res.deleted.join(', ')}`);
        for (const c of res.conflicts || []) {
          if (c.reason === 'changed' || c.reason === 'exists' || c.reason === 'deleted_by_owner') {
            out.push(`${T.changed}: ${c.path} (${T.version}: ${path.join(copy.dir, c.path)})`);
          } else {
            out.push(`${T.other}: ${c.path} (${T.reason}: ${c.reason})`);
          }
        }
        if (res.error) out.push(`${T.error}: ${res.error}`);
        if (res.applyId) out.push(T.undo);
      }
    }
    // what is still only in the copy (a card carried earlier, with nothing left to carry, is not listed)
    const now = await listChanges(copy);
    const after = new Set([...now.added, ...now.modified, ...now.deleted]);
    for (const c of cards) if (uncarried.has(c.id) && !c.files.some((p) => after.has(p))) uncarried.delete(c.id);
    const left = cards.filter((c) => c.files.some((p) => after.has(p)));
    if (left.length) {
      const gone = goneOf(now);
      out.push(`${T.still}:`, ...left.map((c) => formatCard(c, lang, gone)), T.hint);
    }
    return out;
  }

  // the copy.files values back to those before a carry or yes ("откати")
  function restoreFiles(prev) {
    for (const rel of Object.keys(prev || {})) {
      if (prev[rel] === null) delete copy.files[rel];
      else copy.files[rel] = prev[rel];
    }
  }

  // the state of the request for the disk: all that is needed to carry and to resume
  function stateOf() {
    return {
      copy,
      cards: request.cards,
      pendingDeletes: pendingDeletes.slice(),
      parent: request.parent,
      status: request.status,
      touched: Object.fromEntries([...touchedBy].map(([id, set]) => [id, [...set]])),
      uncarried: [...uncarried],
      numbers: Object.fromEntries(numbers),
      label,
      carried: carriedFiles.slice(),
      applyIds: applyIds.slice(),
      at: Date.now(),
    };
  }

  // writes the state, or removes it when nothing waits: no cards, no deletions to decide, no stopped or waiting request
  function persist() {
    const waiting = request.status === 'waiting' || request.status === 'stopped';
    if (closedNow || (!request.cards.length && !pendingDeletes.length && !waiting)) {
      dropState({ dataDir, realRoot, copyId });
      return;
    }
    writeState({ dataDir, realRoot, copyId, state: stateOf() });
  }

  function listedCards() {
    return request.cards.length > 0;
  }

  return {
    activate,
    depsLines,
    dir: copy.dir,
    guardCopy,
    noteTouched,
    missingFiles,
    transferCard: async (card, cards) => {
      try {
        writeMeta(dataDir, realRoot, { latest: copyId }); // the request that carries is the last one
        const r = await transferCard(card, cards);
        mixedList = [...new Set([...mixedList, ...r.mixed])];
        try {
          persistRunning(); // a restart in the middle of the request names what was carried
        } catch {
          // the state is not written: the carry itself is done
        }
        return r;
      } catch (e) {
        // the card is not carried: it stays in the copy and the reply names it
        const msg = String((e && e.message) || e);
        errors.push(msg);
        uncarried.add(card.id);
        noteCarryFail('error', msg, cardFilesOf(card));
        return { mixed: [], pending: [] };
      }
    },
    applyPending,
    dropPending,
    noteCarryFail,
    cardFilesOf,
    carryLines,
    carryFailed: () => carryFails.length > 0,
    hasPending,
    pendingLine,
    applyIds: () => applyIds.slice(),
    report,
    finish,
    realRoot,
    dataDir,
    listCards,
    setRequest,
    carry,
    flushGroup,
    setLabel: (text) => { label = String(text || '').trim().replace(/\s+/g, ' ').slice(0, 60) || label; },
    restoreFiles,
    persist,
    hasCards: listedCards,
    requestCards: () => request.cards.slice(),
    copyId,
    copy,
    markLatest: () => writeMeta(dataDir, realRoot, { latest: copyId }),
    // what of the request has not reached the project: the deletions waiting for a yes, the changed files left in the copy
    leftovers: async () => {
      const changed = await changedSet();
      return { pending: pendingDeletes.slice(), left: [...changed].filter((p) => !pendingDeletes.includes(p)) };
    },
    notAllText: (lang, o) => textsOf(lang).notAll(o.pending, o.left),
    hasCarryable: async () => {
      const changed = await changedSet();
      return request.cards.some((c) => (c.cls === 'unverified' || c.cls === 'uncarried') && c.files.some((p) => changed.has(p)));
    },
    hasNumber: (n) => request.cards.some((c) => c.n === n),
    leftLines: async (lang) => {
      const T = textsOf(lang);
      const now = await listChanges(copy);
      const changed = new Set([...now.added, ...now.modified, ...now.deleted]);
      const left = request.cards.filter((c) => c.files.some((p) => changed.has(p)));
      if (!left.length) return [];
      const gone = goneOf(now);
      return [T.leftFrom(label, left.map((c) => formatCard(c, lang, gone)).join('; '), left.map((c) => c.n).join(', '), copy.dir)];
    },
  };
}

// ---- last carry (for "откати") ----

function lastFile(dataDir, realRoot) {
  return path.join(path.resolve(String(dataDir)), 'swarm-last', `${projectName(realRoot)}.json`);
}

// The undo stack: {groups: [[applyId,...],...], prev: [copy.files values or null, ...]}; the old {applyIds} is one group.
function readStack(dataDir, realRoot) {
  try {
    const j = JSON.parse(fs.readFileSync(lastFile(dataDir, realRoot), 'utf8'));
    if (j && Array.isArray(j.groups)) {
      return j.groups.map((ids, i) => ({
        ids: (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x),
        prev: (Array.isArray(j.prev) && j.prev[i]) || null,
        key: (Array.isArray(j.keys) && typeof j.keys[i] === 'string') ? j.keys[i] : null,
        copyId: (Array.isArray(j.copyIds) && typeof j.copyIds[i] === 'string') ? j.copyIds[i] : null,
        label: (Array.isArray(j.labels) && typeof j.labels[i] === 'string') ? j.labels[i] : '',
        undoing: (Array.isArray(j.undoing) && j.undoing[i]) || null,
        at: (Array.isArray(j.ats) && Number(j.ats[i])) || 0, // the last carry of the group
        skipped: Boolean(Array.isArray(j.skipped) && j.skipped[i]), // postponed by «откати дальше»
      })).filter((g) => g.ids.length);
    }
    if (j && Array.isArray(j.applyIds) && j.applyIds.length) return [{ ids: j.applyIds.filter((x) => typeof x === 'string' && x), prev: null }];
    return [];
  } catch {
    return [];
  }
}

function writeStack(dataDir, realRoot, items) {
  const file = lastFile(dataDir, realRoot);
  if (!items.length) {
    try {
      fs.unlinkSync(file);
    } catch {
      // nothing to clear
    }
    return;
  }
  const data = JSON.stringify({
    groups: items.map((x) => x.ids), prev: items.map((x) => x.prev || null), keys: items.map((x) => x.key || null),
    copyIds: items.map((x) => x.copyId || null), labels: items.map((x) => x.label || ''),
    undoing: items.map((x) => x.undoing || null), ats: items.map((x) => x.at || 0), skipped: items.map((x) => Boolean(x.skipped)),
    at: Date.now(),
  }, null, 1);
  writeDurable(file, data);
}

/** Puts an apply id on the undo group of this key: the top group when it has the key, else a new group. */
function upsertGroup({ dataDir, realRoot, key, id, prev = null, copyId = null, label = '' }) {
  const items = readStack(dataDir, realRoot);
  const top = items[items.length - 1];
  const hasPrev = prev && Object.keys(prev).length > 0;
  if (top && top.key === key) {
    if (!top.ids.includes(id)) top.ids.push(id);
    if (hasPrev) top.prev = { ...prev, ...(top.prev || {}) }; // the first value of a path is the one before the group
    top.at = Date.now();
    top.skipped = false;
  } else {
    items.push({ ids: [id], prev: hasPrev ? { ...prev } : null, key, copyId, label, at: Date.now() });
  }
  writeStack(dataDir, realRoot, items);
}

/** Takes an apply id off the undo stack (it was rolled back); a group with no id goes. */
function dropApply({ dataDir, realRoot, id }) {
  const items = readStack(dataDir, realRoot).map((g) => ({ ...g, ids: g.ids.filter((x) => x !== id) }));
  writeStack(dataDir, realRoot, items.filter((g) => g.ids.length));
}

/** Puts one undo group on the stack: the apply ids of one request, one carry or one yes; prev = copy.files before it. */
function pushGroup({ dataDir, realRoot, ids, prev = null }) {
  const list = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x);
  if (!list.length) return;
  writeStack(dataDir, realRoot, [...readStack(dataDir, realRoot), { ids: list, prev: prev && Object.keys(prev).length ? prev : null, at: Date.now() }]);
}

/** Keeps the apply ids of one group of this project (the old call: no copy.files values). */
function saveLast(dataDir, realRoot, applyIds) {
  pushGroup({ dataDir, realRoot, ids: applyIds });
}

function readLast(dataDir, realRoot) {
  const items = readStack(dataDir, realRoot);
  return items.length ? items[items.length - 1].ids : null;
}

function hasLast(dataDir, realRoot) {
  return readLast(dataDir, realRoot) !== null;
}

function clearLast(dataDir, realRoot) {
  try {
    fs.unlinkSync(lastFile(dataDir, realRoot));
  } catch {
    // nothing to clear
  }
}

const UNDO_RE = /^(откати(\s+(все|это|изменения|назад))?|отмени изменения|верни( все)? как было|поверни як було|відкоти(ти)?|undo|revert|roll back)$/;
const UNDO_FURTHER_RE = /^(откати дальше|відкоти(ти)? далі|(undo|revert|roll back) (further|more))$/;
const UNDO_CARRY_RE = /^((откати|отмени) перенос|(відкоти(ти)?|скасуй|скасувати) (перенос|перенесення)|(undo|revert|roll back)( the)? (carry|transfer))$/;

/** The kind of a short message that asks to undo (not a bare "отмени"): 'last', 'further', 'carry' or null. */
function isUndoRequest(text) {
  const t = String(text || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/[.!?…]+$/u, '').trim().replace(/\s+/g, ' ');
  if (UNDO_FURTHER_RE.test(t)) return 'further';
  if (UNDO_CARRY_RE.test(t)) return 'carry';
  return UNDO_RE.test(t) ? 'last' : null;
}

// the owner's lines for earlier versions kept under another name: both names each
const savedLines = (T, list) => (list || []).map((s) => T.savedAside(s.path, s.as));

// one owner line for a journal that recovery put back (or could not)
function recoveryLine(T, r, root) {
  const files = (r.restored || []).map((x) => x.path || x);
  const bad = (r.conflicts || []).map((c) => c.path || c);
  const newer = r.newer || [];
  const saved = savedLines(T, r.saved);
  // not restored at all and no file to name: the project was busy (or could not be written), the journal stays
  if (!r.ok && !files.length && !bad.length && !saved.length) return `${T.recoverFail}: ${T.project} ${root} ${T.recoverBusy}`;
  const parts = [`${T.project} ${root}`];
  if (files.length) parts.push(`${T.restored}: ${files.join(', ')}`);
  if (bad.length) parts.push(`${T.notRecovered}: ${bad.join(', ')}`);
  if (newer.length) parts.push(`${T.newerKept}: ${newer.join(', ')}`);
  parts.push(...saved);
  let head = files.length ? T.recoveredPart : T.recoverFail;
  if (r.ok) head = r.finishedUndo ? T.undoFinished('') : T.recovered;
  return `${head}: ${parts.join('; ')}`;
}

const sameIds = (a, b) => a.ids.some((id) => b.ids.includes(id));

// The group of the stack that shares an apply id with `group`: replaced by fn(it), removed when fn gives null.
function changeGroup(dataDir, realRoot, group, fn) {
  const items = readStack(dataDir, realRoot);
  const at = items.findIndex((g) => sameIds(g, group));
  if (at < 0) return;
  const next = fn(items[at]);
  if (next) items[at] = next;
  else items.splice(at, 1);
  writeStack(dataDir, realRoot, items);
}

/**
 * Undoes every apply of one group, newest first. The group is marked with this process for the time of the undo, so a
 * kill in the middle is finished at startup. Returns what went back and what did not; the group stays on the stack when
 * not all of it is undone.
 */
async function undoGroup({ dataDir, realRoot, group, lockWaitMs, onPrev }) {
  changeGroup(dataDir, realRoot, group, (g) => ({ ...g, undoing: { pid: process.pid, stamp: selfStampOf(), at: Date.now(), root: realRoot } }));
  const restored = new Set();
  const notRestored = new Set();
  const newer = new Set();
  const saved = [];
  const others = []; // recovered carries of other groups
  let stop = null;
  const take = (r) => {
    for (const p of r.restored || []) restored.add(p);
    for (const c of r.conflicts || []) notRestored.add(c.path);
    for (const p of r.newer || []) newer.add(p);
    saved.push(...(r.saved || []));
  };
  for (const applyId of group.ids.slice().reverse()) {
    const r = await undoLastApply({ root: realRoot, dataDir, applyId, lockWaitMs });
    for (const x of r.recovered || []) {
      if (group.ids.includes(x.applyId)) take(x);
      else others.push(x);
    }
    take(r);
    // busy project, io failure or a damaged journal: nothing more is tried
    if (r.reason === 'busy' || r.reason === 'io' || r.reason === 'broken') {
      stop = r.reason;
      break;
    }
  }
  const done = !stop && !notRestored.size;
  // copy.files first: a kill before the group leaves the stack repeats this, which changes nothing
  if (onPrev && group.prev) {
    const prev = done ? group.prev : Object.fromEntries(Object.entries(group.prev).filter(([p]) => restored.has(p) && !notRestored.has(p)));
    if (Object.keys(prev).length) await onPrev(prev, group.copyId || null);
  }
  changeGroup(dataDir, realRoot, group, (g) => (done ? null : { ...g, undoing: null }));
  for (const x of others) if (x.ok) dropApply({ dataDir, realRoot, id: x.applyId });
  return { done, stop, restored, notRestored, newer, saved, others };
}

/** Marks a group as postponed: a plain «откати» does not choose it again. */
function skipGroup(dataDir, realRoot, group) {
  changeGroup(dataDir, realRoot, group, (g) => ({ ...g, skipped: true }));
}

/**
 * Undoes the last group of this project (newest first), or the given one; returns the lines for the owner. onPrev(prev) is called with the
 * copy.files values of the paths that went back (the caller restores them in the copy). The group goes off the stack only
 * when all of it is undone: a conflict, a busy project or a damaged journal keeps it, so earlier requests are not touched.
 */
async function undoRequest({ dataDir, realRoot, lang, lockWaitMs, onPrev = null, group = null, onResult = null }) {
  const T = textsOf(lang);
  const items = readStack(dataDir, realRoot);
  if (!items.length) return [T.nothingUndo];
  const top = (group && items.find((g) => sameIds(g, group))) || items[items.length - 1];
  const { done, stop, restored, notRestored, newer, saved, others } = await undoGroup({ dataDir, realRoot, group: top, lockWaitMs, onPrev });
  const lines = [top.label ? T.undoOf(top.label) : T.undoCarry]; // a group saved without the owner's words has no name
  if (restored.size) lines.push(`${T.restored}: ${[...restored].join(', ')}`);
  if (notRestored.size) lines.push(`${T.notRestored}: ${[...notRestored].join(', ')}`);
  if (newer.size) lines.push(`${T.newerKept}: ${[...newer].join(', ')}`);
  lines.push(...savedLines(T, saved));
  if (stop === 'broken') lines.push(T.undoBroken);
  else if (stop) lines.push(T.undoBusy);
  else if (!done) lines.push(T.undoPartial);
  else if (!restored.size && !notRestored.size && !newer.size && !saved.length) lines.push(T.nothingUndo);
  lines.push(...others.map((x) => recoveryLine(T, x, realRoot)));
  if (onResult) onResult({ done, stop, notRestored, at: top.at });
  return lines;
}

// ---- state of the request on disk ----

const STATE_DIR = 'swarm-pending';

// the state file of a copy: its own <project>~<copy id>.json once it was set aside; else <project>.json, only when that
// file is this copy's or free and no other request is the last one. A work never writes or removes another copy's file.
function stateFileFor(dataDir, realRoot, copyId = null) {
  const dir = path.join(path.resolve(String(dataDir)), STATE_DIR);
  const base = projectName(realRoot);
  const main = path.join(dir, `${base}.json`);
  if (!copyId) return main;
  const own = path.join(dir, `${base}~${copyId}.json`);
  if (fs.existsSync(own)) return own;
  if (fs.existsSync(main)) {
    try {
      return copyIdOf(JSON.parse(fs.readFileSync(main, 'utf8')).copy) === copyId ? main : own;
    } catch {
      return main; // an unreadable state is nobody's
    }
  }
  const latest = readMeta(dataDir, realRoot).latest;
  return latest && latest !== copyId ? own : main;
}

function stateFile(dataDir, realRoot) {
  return stateFileFor(dataDir, realRoot, null);
}

// every state file of the project
function stateFiles(dataDir, realRoot) {
  const dir = path.join(path.resolve(String(dataDir)), STATE_DIR);
  const base = projectName(realRoot);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n === `${base}.json` || (n.startsWith(`${base}~`) && n.endsWith('.json'))).map((n) => path.join(dir, n));
}

// the valid states of the project, the newest first: [{file, j}]
function statesOf(dataDir, realRoot) {
  return stateFiles(dataDir, realRoot)
    .map((file) => ({ file, j: readStateFile(file, dataDir) }))
    .filter((x) => x.j)
    .sort((a, b) => (Number(b.j.at) || 0) - (Number(a.j.at) || 0));
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Reads one state file; a broken file, or a copy that is gone or outside <dataDir>/w, is removed and gives null. */
function readStateFile(file, dataDir) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const wdir = path.join(path.resolve(String(dataDir)), 'w');
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  const c = j && j.copy;
  const ok = Boolean(c) && typeof c === 'object' && typeof c.slot === 'string' && typeof c.dir === 'string'
    && c.files && typeof c.files === 'object' && Array.isArray(c.linked) && Array.isArray(c.missing)
    && inside(wdir, path.resolve(c.slot)) && path.resolve(c.dir) === path.join(path.resolve(c.slot), 't')
    && fs.existsSync(c.slot);
  if (!ok) {
    try {
      fs.unlinkSync(file);
    } catch {
      // nothing to remove
    }
    return null;
  }
  return j;
}

function readState(dataDir, realRoot) {
  return readStateFile(stateFile(dataDir, realRoot), dataDir);
}

function writeState({ dataDir, realRoot, state, copyId = null }) {
  writeDurable(stateFileFor(dataDir, realRoot, copyId), JSON.stringify(state, null, 1));
}

function dropState({ dataDir, realRoot, copyId = null }) {
  try {
    fs.unlinkSync(stateFileFor(dataDir, realRoot, copyId));
  } catch {
    // nothing to drop
  }
}

/**
 * The work of the saved state of this project, or null. parent: only the state of that request (a resume);
 * pendingOnly: only when deletions wait for the owner's yes. Nothing is opened here: the copy is the saved one.
 */
function restoreWork({ dataDir, realRoot, parent, pendingOnly = false, copyId = null }) {
  const list = statesOf(dataDir, realRoot);
  let st = null;
  if (copyId) st = (list.find((x) => copyIdOf(x.j.copy) === copyId) || {}).j || null;
  else if (parent !== undefined) st = (list.find((x) => x.j.parent === parent) || {}).j || null;
  else if (pendingOnly) st = (list.find((x) => Array.isArray(x.j.pendingDeletes) && x.j.pendingDeletes.length) || {}).j || null;
  else st = list.length ? list[0].j : null;
  if (!st) return null;
  return makeWork({ copy: st.copy, dataDir, realRoot, restore: st });
}

/** The works of the project's states, the newest first; live(copyId) gives the work in memory of a copy (or null). */
function worksOf({ dataDir, realRoot, live = null }) {
  return statesOf(dataDir, realRoot).map(({ j }) => (live && live(copyIdOf(j.copy))) || makeWork({ copy: j.copy, dataDir, realRoot, restore: j }));
}

/** The cards not accepted that the other requests of the project still hold in their copies (for a new request's reply). */
async function leftOfOthers({ dataDir, realRoot, exceptCopyId, lang, live = null }) {
  const lines = [];
  for (const w of worksOf({ dataDir, realRoot, live })) {
    if (w.copyId === exceptCopyId) continue;
    lines.push(...(await w.leftLines(lang)));
  }
  return lines;
}

/**
 * "перенеси" over all requests of the project: N takes the request that has card N; a bare word takes the last request, and
 * when that one has nothing to carry, the older leftovers are listed instead. Returns {works, lines} or null (no state).
 */
async function carryAll({ dataDir, realRoot, cmd, lang, live = null }) {
  const T = textsOf(lang);
  const works = worksOf({ dataDir, realRoot, live });
  if (!works.length) return cmd.all ? null : { works: [], lines: cmd.ns.map((n) => `${T.noNumber} ${n}; ${T.nothingDone}`) };
  if (cmd.all) {
    // the last request, not the state saved last: a carry of an old card saves the old state again
    const latest = readMeta(dataDir, realRoot).latest;
    const last = latest ? works.find((w) => w.copyId === latest) || null : works[0];
    if (!last || !(await last.hasCarryable())) {
      const lines = [];
      for (const w of works) if (w !== last) lines.push(...(await w.leftLines(lang)));
      if (lines.length) return { works: [], lines: [T.nothingLast, ...lines] };
    }
    const own = last ? await last.carry(cmd, lang) : null;
    return own ? { works: [last], lines: own } : null;
  }
  const used = [];
  const out = [];
  const missing = new Set(cmd.ns);
  for (const w of works) {
    const ns = cmd.ns.filter((n) => w.hasNumber(n));
    if (!ns.length) continue;
    used.push(w);
    out.push(...(await w.carry({ all: false, ns }, lang)));
    for (const n of ns) missing.delete(n);
  }
  for (const n of cmd.ns) if (missing.has(n)) out.push(`${T.noNumber} ${n}; ${T.nothingDone}`);
  return { works: used, lines: out };
}

/** Removes the state files that are no longer valid (their copy is gone). Called at startup. */
function pruneStates(dataDir) {
  const dir = path.join(path.resolve(String(dataDir)), STATE_DIR);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.endsWith('.json')) readStateFile(path.join(dir, name), dataDir);
  }
}

const CARRY_VERB = /^(перенеси|переноси|закинь|применяй|примени|застосуй|apply|transfer)(?: (это|всё|все|це|всі|all|it))?(?: (.+))?$/u;
const CARRY_CONNECTORS = new Set(['и', 'і', 'та', 'and']);

/**
 * The carry command of a short message: {all: true} for a bare word, {all: false, ns: [numbers]} for "перенеси 1, 2 и 3",
 * "закинь #2"; null for any other text (it goes the ordinary way).
 */
function parseCarry(text) {
  const t = String(text || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/[.!?…]+$/u, '').trim().replace(/\s+/g, ' ');
  const m = CARRY_VERB.exec(t);
  if (!m) return null;
  if (m[3] === undefined) return { all: true, ns: [] };
  const ns = [];
  for (const tok of m[3].split(/[\s,]+/).filter(Boolean)) {
    if (CARRY_CONNECTORS.has(tok)) continue;
    const d = /^#?(\d+)$/.exec(tok);
    if (!d) return null;
    const n = Number(d[1]);
    if (!ns.includes(n)) ns.push(n);
  }
  return ns.length ? { all: false, ns } : null;
}

// the class of a card not accepted: 'stopped' (the owner stopped the request in the middle of it), 'unverified' (no
// proof either way) or 'bad' (failed or disputed, or anything else)
function cardClass(card) {
  if (card.status === 'running' || card.status === 'returned') return 'stopped';
  const items = card.verdict && Array.isArray(card.verdict.items) ? card.verdict.items : [];
  const failed = items.some((v) => v && (v.status === 'failed' || v.status === 'disputed'));
  return card.status === 'blocked' && card.reason === 'unverified' && !failed ? 'unverified' : 'bad';
}

// the files a carry of the copy would delete in the project (the old name of a case-only rename is a rename)
function goneOf(list) {
  const renamed = new Set(casePairs(list).map((x) => x[0]));
  return new Set(list.deleted.filter((p) => !renamed.has(p)));
}

// one line of the list of cards not accepted: "1) title [не проверено]: files, удалит: files"
function formatCard(c, lang, gone = new Set()) {
  const T = textsOf(lang);
  const label = c.cls === 'unverified' ? T.unver : c.cls === 'uncarried' ? T.uncarried : c.cls === 'stopped' ? T.stopped : T.badLabel;
  const kept = c.files.filter((p) => !gone.has(p));
  const del = c.files.filter((p) => gone.has(p));
  const parts = kept.length ? [kept.join(', ')] : [];
  if (del.length) parts.push(`${T.willDelete}: ${del.join(', ')}`);
  return `${c.n}) ${c.title} [${label}]: ${parts.join(', ')}`;
}

// copy.files of the state of this copy back to the values before the undone group (what engine does for «откати»)
function restoreStateFiles(dataDir, realRoot, prev, copyId) {
  const list = statesOf(dataDir, realRoot);
  const st = copyId ? list.find((x) => copyIdOf(x.j.copy) === copyId) : list[0];
  if (!st) return;
  const files = st.j.copy.files;
  for (const rel of Object.keys(prev)) {
    if (prev[rel] === null) delete files[rel];
    else files[rel] = prev[rel];
  }
  writeDurable(st.file, JSON.stringify(st.j, null, 1));
}

// The undo groups that a dead process was undoing (not only the top one: a postponed group may lie above): [{realRoot, group}]
function cutUndos(dataDir) {
  const dir = path.join(path.resolve(String(dataDir)), 'swarm-last');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let root = null;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const mark = j.undoing.find((m) => m && !holderAliveOf(m));
      if (mark) root = mark.root;
    } catch {
      continue; // no mark
    }
    if (typeof root !== 'string' || !fs.existsSync(root)) continue;
    for (const group of readStack(dataDir, root).reverse()) {
      if (group.undoing && !holderAliveOf(group.undoing)) out.push({ realRoot: root, group });
    }
  }
  return out;
}

// Finishes the undo of a whole group; rec are the journals of the group that recovery has already finished.
async function finishUndo({ dataDir, realRoot, group, rec, T }) {
  const r = await undoGroup({ dataDir, realRoot, group, onPrev: (prev, copyId) => restoreStateFiles(dataDir, realRoot, prev, copyId) });
  const newer = new Set(r.newer);
  for (const x of rec) for (const p of x.newer || []) newer.add(p);
  const saved = [...rec.flatMap((x) => x.saved || []), ...r.saved];
  // named from the journals: the killed process put some of them back before it died
  const restored = new Set(r.restored);
  for (const a of swarmcopy.readApplies({ dataDir, root: realRoot, applyIds: group.ids })) {
    if (a.state === 'undone') for (const p of a.files) restored.add(p);
  }
  for (const p of [...r.notRestored, ...newer]) restored.delete(p);
  const parts = [];
  if (restored.size) parts.push(`${T.restored}: ${[...restored].join(', ')}`);
  if (r.notRestored.size) parts.push(`${T.notRestored}: ${[...r.notRestored].join(', ')}`);
  if (newer.size) parts.push(`${T.newerKept}: ${[...newer].join(', ')}`);
  parts.push(...savedLines(T, saved));
  const head = r.done ? T.undoFinished(group.label) : T.undoFinishFail(group.label);
  return [parts.length ? `${head}: ${parts.join('; ')}` : head, ...r.others.map((x) => recoveryLine(T, x, realRoot))];
}

/** At startup: removes old copies, finishes an unfinished carry or undo. Nothing on disk when there is no data. */
async function startup(dataDir, lang = 'Russian') {
  const T = textsOf(lang);
  const lines = [];
  cleanupCopies({ dataDir });
  cleanupMirrors({ dataDir });
  pruneStates(dataDir);
  const cut = cutUndos(dataDir); // read before recovery: these groups get one line for all their journals
  const rec = await recoverApplies({ dataDir });
  const inCut = (r) => cut.some((c) => c.group.ids.includes(r.applyId));
  for (const r of rec) {
    if (r.broken) {
      lines.push(`${T.broken}: ${r.journal}`);
      continue;
    }
    if (inCut(r)) continue;
    lines.push(recoveryLine(T, r, r.root));
    if (r.ok) dropApply({ dataDir, realRoot: r.root, id: r.applyId });
  }
  for (const c of cut) {
    lines.push(...(await finishUndo({ dataDir, realRoot: c.realRoot, group: c.group, rec: rec.filter((r) => c.group.ids.includes(r.applyId)), T })));
  }
  lines.push(...(await cutOffLines(dataDir, lang)));
  return lines;
}

// What a cut-off request carried: the finished journals of its applies; a file no journal names is taken from the state.
function carriedOf(dataDir, j) {
  const listed = Array.isArray(j.carried) ? j.carried.filter((x) => typeof x === 'string') : [];
  const applies = swarmcopy.readApplies({ dataDir, root: j.copy.root, applyIds: j.applyIds });
  const named = new Set(applies.flatMap((a) => a.all));
  return uniqList([...applies.filter((a) => a.state === 'done').flatMap((a) => a.files), ...listed.filter((p) => !named.has(p))]);
}

/**
 * The requests whose state says running and whose process is gone: the cut-off line names what was carried (from the
 * journals) and the copy; «откати» is offered only when the group of the request is on top of the undo stack; running is
 * removed, so the line is said once.
 */
async function cutOffLines(dataDir, lang) {
  const T = textsOf(lang);
  const out = [];
  const dir = path.join(path.resolve(String(dataDir)), STATE_DIR);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const j = readStateFile(file, dataDir);
    if (!j || !j.running || holderAliveOf(j.running)) continue;
    const carried = carriedOf(dataDir, j);
    let changes = [];
    try {
      const l = await listChanges(j.copy);
      changes = [...l.added, ...l.modified, ...l.deleted];
    } catch {
      changes = [];
    }
    const top = readLast(dataDir, j.copy.root) || [];
    const canUndo = carried.length > 0 && (Array.isArray(j.applyIds) ? j.applyIds : []).some((id) => top.includes(id));
    if (carried.length || changes.length) out.push(T.interrupted(j.label || '', carried, j.copy.dir, canUndo));
    const rest = { ...j };
    delete rest.running;
    writeDurable(file, JSON.stringify(rest, null, 1));
  }
  return out;
}

module.exports = {
  openWork, depsRule, venvTargetsOf, saveLast, upsertGroup, hasLast, clearLast, isUndoRequest, undoRequest, startup, DELETE_WORDS, AUTO_DELETE_MAX, asksDelete,
  pushGroup, readState, restoreWork, pruneStates, parseCarry, worksOf, carryAll, leftOfOthers, readStack, skipGroup,
};
