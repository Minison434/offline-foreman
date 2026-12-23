'use strict';
// «откати» takes the latest change of the project: the edits of the project agent (data/journal.json, grouped by request)
// or a carry of the swarm (its undo stack), whichever is later. The undo of an edit group is the one of the button ws:undo
// (workspace.undo + journal.markUndone), all or nothing.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const swarmwork = require('./swarmwork');
const { watchScripts, readRecords, writeRecords } = require('./undoscripts');

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

// sha256 of the file, null when there is no file, '' when it cannot be read (equal to no known state)
function fileSha(file) {
  try {
    return sha(fs.readFileSync(file));
  } catch (e) {
    return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? null : '';
  }
}

function folderKey(dir) {
  let p = path.resolve(String(dir));
  try {
    p = fs.realpathSync(p);
  } catch {
    // gone: compared as written
  }
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

// sha256 of the bytes checkpoint [id] keeps (a file that is not UTF-8 too), null = there was no file, undefined = no checkpoint
function beforeSha(workspace, id) {
  const o = id && workspace.originalOf ? workspace.originalOf(id) : null;
  if (!o) return undefined;
  return o.bytes === null ? null : sha(o.bytes);
}

const newId = () => `r${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

// one file of one request
const fileOf = (e) => `${e.req}\n${e.root}\n${e.path}`;

/**
 * The journal the engine writes through: add() also keeps the id of the request, the project folder and the file before and
 * after the change. begin() starts one run; the function it returns reads again what the run left on disk, so that a
 * rollback of the agent inside the run does not look like an edit of the owner.
 */
function createRecorder(journal, workspace) {
  let req = newId();
  const calls = new Set(); // the files of each run in progress

  function settle(files) {
    if (!files.size || !journal.patch) return;
    journal.patch((list) => {
      for (const key of files) {
        const group = list.filter((e) => e.req && fileOf(e) === key && !e.undone);
        if (!group.length) continue;
        const now = fileSha(path.join(group[0].root, group[0].path));
        group[group.length - 1].after = now;
        const noop = group[0].before !== undefined && group[0].before === now; // as before the request
        for (const e of group) e.noop = noop;
      }
    });
  }

  return {
    request: () => req,
    newRequest() {
      if (![...calls].some((files) => files.long)) req = newId(); // a message while a run works does not split its group
    },
    add(entry) {
      const extra = { req };
      const root = workspace && workspace.root ? workspace.root() : '';
      if (root) {
        extra.root = root;
        extra.after = fileSha(path.join(root, String(entry.path || '')));
        const before = beforeSha(workspace, entry.checkpoint);
        if (before !== undefined) extra.before = before;
      }
      journal.add({ ...entry, ...extra });
      if (root) for (const files of calls) files.add(fileOf({ req: extra.req, root, path: String(entry.path || '').slice(0, 300) }));
    },
    begin(long = false) {
      const files = new Set();
      files.long = long;
      calls.add(files);
      return () => {
        // only the files this run wrote: an owner's edit between two runs of one request stays visible
        calls.delete(files);
        settle(files);
      };
    },
  };
}

// The not undone edit groups of the project, the oldest first: [{req, at, skipped, request, entries}] (entries old to new).
function editGroups(journal, projectRoot) {
  if (!journal || !projectRoot) return [];
  const want = folderKey(projectRoot);
  const keys = new Map();
  const by = new Map();
  for (const e of journal.list().slice().reverse()) {
    if (!e.req || !e.root || e.undone || e.noop) continue;
    if (!keys.has(e.root)) keys.set(e.root, folderKey(e.root));
    if (keys.get(e.root) !== want) continue;
    if (!by.has(e.req)) by.set(e.req, []);
    by.get(e.req).push(e);
  }
  return [...by].map(([req, entries]) => ({
    req,
    entries,
    at: Math.max(...entries.map((e) => Date.parse(e.at) || 0)),
    skipped: entries.every((e) => e.skipped),
    request: String(entries[0].request || '').replace(/\s+/g, ' ').trim().slice(0, 120),
  })).sort((a, b) => a.at - b.at);
}

// The changes of the project the journal no longer holds: {reqs: Set, at: the latest of them} or null.
function forgotten(journal, projectRoot) {
  if (!journal?.evicted || !projectRoot) return null;
  const want = folderKey(projectRoot);
  const reqs = new Set();
  let at = null;
  for (const [root, r] of Object.entries(journal.evicted())) {
    if (folderKey(root) !== want) continue;
    for (const req of r.reqs || []) reqs.add(req);
    at = Math.max(at || 0, Date.parse(r.at) || 0);
  }
  return at === null ? null : { reqs, at };
}

// Looks at every file of the group before anything is touched: {files: [paths], restore: [entries], mark: [entries], problems}.
function checkGroup(journal, workspace, group) {
  const all = journal.list();
  const restore = [];
  const mark = [];
  const problems = [];
  const after = new Map(); // restore entry -> entries of its file to mark once it is restored
  const files = [...new Set(group.entries.map((e) => e.path))];
  for (const rel of files) {
    const entries = group.entries.filter((e) => e.path === rel);
    const now = fileSha(path.join(entries[0].root, rel));
    if (entries[0].before !== undefined && now === entries[0].before) {
      mark.push(...entries); // already as before the request
      continue;
    }
    const rest = entries.slice();
    const hasPoint = (e) => Boolean(e.checkpoint && workspace.readCheckpoint(e.checkpoint));
    // cut between the restore and its mark: the file is as before the entry and its restore point is used up
    let used = 0;
    while (rest.length && !hasPoint(rest[rest.length - 1]) && rest[rest.length - 1].before !== undefined && rest[rest.length - 1].before === now) {
      mark.push(rest.pop());
      used += 1;
    }
    const known = used > 0 || now === rest[rest.length - 1].after
      || all.some((u) => u.undone && u.req === group.req && u.root === entries[0].root && u.path === rel && u.before !== undefined && u.before === now);
    if (rest.some((e) => !hasPoint(e))) {
      // the program drops restore points (a second attempt): one that holds the state before the request is enough
      const whole = now === entries[entries.length - 1].after ? entries.find((e) => holdsBefore(workspace, e, entries[0].before)) : null;
      if (whole) {
        restore.push(whole);
        after.set(whole, entries.filter((e) => e !== whole));
      } else problems.push({ path: rel, why: 'nopoint' });
    }
    else if (!known) problems.push({ path: rel, why: 'changed' });
    else restore.push(...rest);
  }
  const order = new Map(group.entries.map((e, i) => [e, i]));
  restore.sort((a, b) => order.get(b) - order.get(a)); // newest first
  return { files, restore, mark, after, problems };
}

// the restore point of the entry is there and keeps exactly the state [before] (null = there was no file)
function holdsBefore(workspace, e, before) {
  return before !== undefined && beforeSha(workspace, e.checkpoint) === before;
}

// What the scripts of this project changed and the owner was not told yet, per request: records of undoscripts.js.
function untoldScripts(dataDir, projectRoot) {
  if (!dataDir || !projectRoot) return [];
  const want = folderKey(projectRoot);
  return readRecords(dataDir).filter((r) => !r.told && folderKey(r.root) === want);
}

// One line per request. For the group being undone, the files that its restore brings back are not named.
function scriptLines(T, dataDir, records, group) {
  const lines = [];
  for (const r of records) {
    const back = (p, at) => group && group.req === r.req && group.entries.some((e) => e.path === p && String(e.at) <= at);
    const files = r.files.filter(([p, at]) => !back(p, at)).map(([p]) => p).sort();
    const parts = [];
    if (files.length) parts.push(T.scripted(files.join(', ')));
    if (r.unchecked) parts.push(T.unchecked);
    if (parts.length) lines.push(parts.join('; '));
  }
  if (records.length) {
    const list = readRecords(dataDir);
    for (const x of list) if (records.some((r) => r.req === x.req && r.root === x.root)) x.told = true;
    writeRecords(dataDir, list);
  }
  return lines;
}

const sameEntry = (a, b) => a.req === b.req && a.at === b.at && a.path === b.path && a.checkpoint === b.checkpoint;

function patchEntries(journal, entries, change) {
  if (!entries.length || !journal.patch) return;
  journal.patch((list) => {
    for (const x of list) if (entries.some((e) => sameEntry(e, x))) Object.assign(x, change);
  });
}

const MSG = {
  Russian: {
    head: (r, f) => `Откатываю правки агента по запросу «${r}»: ${f}`,
    restored: (f) => `вернул: ${f}`,
    failed: (p, e) => `не смог вернуть ${p}: ${e}; «откати» ещё раз доведёт отмену`,
    refuse: (r, why) => `Не могу откатить правки агента по запросу «${r}»: ${why}. Ничего не трогал.`,
    changed: 'изменён после этой правки',
    nopoint: 'нет точки возврата',
    hint: '«откати дальше» отложит это изменение и отменит предыдущее; «откати перенос» отменит последний перенос роя.',
    hintCarry: '«откати дальше» отложит этот перенос и отменит предыдущее изменение.',
    skippedEdit: (r, why) => `Отложил правки агента по запросу «${r}»: ${why}.`,
    skippedCarry: 'Отложил этот перенос роя.',
    busy: 'Сейчас идёт работа над проектом, дождитесь конца или остановите и повторите „откати“.',
    busyCarry: 'Сейчас идёт работа над проектом: сначала закончу, или остановите и повторите „перенеси“.',
    scripted: (f) => `скрипт менял ${f}; это не возвращено`,
    unchecked: 'в запросе запускались команды, что они меняли, не могу проверить (нет git)',
    partial: 'часть этих правок вытеснена из журнала',
    forgotten: 'Более старые правки агента в этом проекте я уже не помню (вытеснены из журнала). Ничего не трогал.',
    forgottenHint: '«откати дальше» пойдёт дальше, «откати перенос» отменит последний перенос роя.',
    nothing: 'Отменять больше нечего (отложенное не выбирается).',
    noCarry: 'Переносов роя, которые можно отменить, нет.',
    after: (p, r) => `${p}: после переноса его правил агент (запрос «${r}»)`,
  },
  Ukrainian: {
    head: (r, f) => `Відкочую правки агента за запитом «${r}»: ${f}`,
    restored: (f) => `повернув: ${f}`,
    failed: (p, e) => `не зміг повернути ${p}: ${e}; «відкоти» ще раз доведе скасування`,
    refuse: (r, why) => `Не можу відкотити правки агента за запитом «${r}»: ${why}. Нічого не чіпав.`,
    changed: 'змінений після цієї правки',
    nopoint: 'немає точки повернення',
    hint: '«відкоти далі» відкладе цю зміну і скасує попередню; «відкоти перенесення» скасує останнє перенесення роя.',
    hintCarry: '«відкоти далі» відкладе це перенесення і скасує попередню зміну.',
    skippedEdit: (r, why) => `Відклав правки агента за запитом «${r}»: ${why}.`,
    skippedCarry: 'Відклав це перенесення роя.',
    busy: 'Зараз триває робота над проєктом, дочекайтеся кінця або зупиніть і повторіть „відкоти“.',
    busyCarry: 'Зараз триває робота над проєктом: спочатку закінчу, або зупиніть і повторіть „перенеси“.',
    scripted: (f) => `скрипт змінював ${f}; це не повернуто`,
    unchecked: 'у запиті запускалися команди, що вони змінювали, не можу перевірити (немає git)',
    partial: 'частину цих правок витіснено з журналу',
    forgotten: 'Давніші правки агента в цьому проєкті я вже не пам’ятаю (витіснені з журналу). Нічого не чіпав.',
    forgottenHint: '«відкоти далі» піде далі, «відкоти перенесення» скасує останнє перенесення роя.',
    nothing: 'Скасовувати більше нічого (відкладене не вибирається).',
    noCarry: 'Перенесень роя, які можна скасувати, немає.',
    after: (p, r) => `${p}: після перенесення його правив агент (запит «${r}»)`,
  },
  English: {
    head: (r, f) => `Undoing the edits of the agent for the request "${r}": ${f}`,
    restored: (f) => `restored: ${f}`,
    failed: (p, e) => `could not restore ${p}: ${e}; write "undo" again to finish`,
    refuse: (r, why) => `Cannot undo the edits of the agent for the request "${r}": ${why}. Nothing was touched.`,
    changed: 'changed after that edit',
    nopoint: 'no restore point',
    hint: '"undo further" postpones this change and undoes the one before it; "undo transfer" undoes the last carry of the swarm.',
    hintCarry: '"undo further" postpones this carry and undoes the change before it.',
    skippedEdit: (r, why) => `Postponed the edits of the agent for the request "${r}": ${why}.`,
    skippedCarry: 'Postponed this carry of the swarm.',
    busy: 'Work on the project is running: wait until it ends or stop it, then write "undo" again.',
    busyCarry: 'Work on the project is running: I will finish first, or stop it and write "transfer" again.',
    scripted: (f) => `a script changed ${f}; this is not restored`,
    unchecked: 'commands were run in the request; what they changed cannot be checked (no git)',
    partial: 'a part of these edits was pushed out of the journal',
    forgotten: 'I no longer remember older edits of the agent in this project (pushed out of the journal). Nothing was touched.',
    forgottenHint: '"undo further" goes on, "undo transfer" undoes the last carry of the swarm.',
    nothing: 'Nothing more to undo (postponed changes are not chosen).',
    noCarry: 'There is no carry of the swarm to undo.',
    after: (p, r) => `${p}: the agent edited it after the carry (request "${r}")`,
  },
};

/** True when «откати» has something of this project to say: a carry on the stack, an edit group or a script not told about. */
function hasUndo({ kind, journal, workspace, dataDir, realRoot }) {
  return swarmwork.hasLast(dataDir, realRoot) || Boolean(workspace && editGroups(journal, realRoot).length)
    || (kind !== 'carry' && (untoldScripts(dataDir, realRoot).length > 0 || Boolean(workspace && forgotten(journal, realRoot))));
}

/** kind: 'last' | 'further' | 'carry'. Returns the lines for the owner. */
async function undoCommand({ kind, lang, journal, workspace, dataDir, realRoot, onPrev }) {
  const T = MSG[lang] || MSG.English;
  const lines = [];

  // one carry goes back; the edits made over it are named when they stand in the way
  const carry = async (group) => {
    let result = null;
    lines.push(...(await swarmwork.undoRequest({ dataDir, realRoot, lang, onPrev, group, onResult: (r) => { result = r; } })));
    if (result && !result.done) {
      for (const g of editGroups(journal, realRoot).reverse()) {
        if (g.at <= (result.at || 0)) continue;
        for (const p of result.notRestored) if (g.entries.some((e) => e.path === p)) lines.push(T.after(p, g.request));
      }
    }
    return result;
  };

  if (kind === 'carry') {
    const stack = swarmwork.readStack(dataDir, realRoot);
    if (!stack.length) return [T.noCarry];
    await carry(stack[stack.length - 1]);
    return lines;
  }

  // the scripts of the group being undone and of the newer requests that had only scripts (all of them when [group] is null)
  const tellScripts = (since, group) => {
    const withEdits = new Set(editGroups(journal, realRoot).map((g) => g.req));
    const records = untoldScripts(dataDir, realRoot).filter((r) => (group && r.req === group.req)
      || (!withEdits.has(r.req) && (Date.parse(r.at) || 0) >= since));
    lines.push(...scriptLines(T, dataDir, records, group));
  };

  let further = kind === 'further';
  for (;;) {
    const swarmTop = swarmwork.readStack(dataDir, realRoot).filter((g) => !g.skipped).pop();
    const edits = workspace ? editGroups(journal, realRoot).filter((g) => !g.skipped).pop() : null;
    const takeEdits = Boolean(edits && (!swarmTop || edits.at > (swarmTop.at || 0)));
    const gone = workspace ? forgotten(journal, realRoot) : null;
    const partial = Boolean(takeEdits && gone?.reqs.has(edits.req)); // a part of this group is forgotten
    let next = null; // when the change that would be undone was made
    if (takeEdits) next = edits.at;
    else if (swarmTop) next = swarmTop.at || 0;
    // older than what was forgotten: not taken silently, only «откати дальше» goes past
    if (gone && !partial && kind !== 'further' && (next === null || next < gone.at)) {
      tellScripts(gone.at, null);
      lines.push(next === null ? T.forgotten : `${T.forgotten} ${T.forgottenHint}`);
      return lines;
    }
    if (takeEdits) {
      const check = partial ? null : checkGroup(journal, workspace, edits);
      if (partial || check.problems.length) {
        const why = partial ? T.partial : check.problems.map((p) => `${p.path}: ${T[p.why]}`).join(', ');
        if (further) {
          further = false;
          patchEntries(journal, edits.entries, { skipped: true });
          lines.push(T.skippedEdit(edits.request, why));
          continue;
        }
        lines.push(T.refuse(edits.request, why), T.hint);
        return lines;
      }
      lines.push(T.head(edits.request, check.files.join(', ')));
      patchEntries(journal, check.mark, { undone: true, undoneAt: new Date().toISOString() });
      for (const e of check.restore) {
        const r = workspace.undo(e.checkpoint);
        if (!r.ok) {
          lines.push(T.failed(e.path, r.error));
          return lines;
        }
        journal.markUndone(e.checkpoint);
        patchEntries(journal, check.after.get(e) || [], { undone: true, undoneAt: new Date().toISOString() });
      }
      lines.push(T.restored(check.files.join(', ')));
      tellScripts(edits.at, edits);
      return lines;
    }
    if (swarmTop) {
      const result = await carry(swarmTop);
      if (result && result.done) tellScripts(swarmTop.at || 0, null);
      // a conflict (not a busy or damaged project) is what "further" steps over
      if (result && !result.done && !result.stop) {
        if (further) {
          further = false;
          swarmwork.skipGroup(dataDir, realRoot, swarmTop);
          lines.push(T.skippedCarry);
          continue;
        }
        lines.push(T.hintCarry);
      }
      return lines;
    }
    const before = lines.length;
    tellScripts(0, null);
    if (lines.length === before) lines.push(T.nothing);
    return lines;
  }
}

/** The answer to «откати» that came while a run or a mission works. */
const busyLine = (lang) => (MSG[lang] || MSG.English).busy;
/** The answer to «перенеси» that came while a run or a mission works. */
const busyCarryLine = (lang) => (MSG[lang] || MSG.English).busyCarry;

module.exports = { createRecorder, watchScripts, editGroups, hasUndo, undoCommand, busyLine, busyCarryLine };
