// Asks the person before the agent edits a file or runs a command. The question goes to the window; the answer comes back.
//
// IPC contract (the window and main process use these channel names; send/answer are wired in main.js):
//   confirm:ask     main -> renderer  payload {id, kind: 'edit'|'run'|'browser'|'voice', message, detail}
//   confirm:expired main -> renderer  payload {id}  (no answer came in time; the dialog can be closed)
//   confirm:answer  renderer -> main  args (id, choice); choice: 'allow' | 'deny' | 'allow-all'
//     'allow-all' for 'run' turns on setRunAll(true) for the rest of the run; for 'edit' it lets all later edits pass
//     in this session (sessionAllow.edit). Any other choice is treated as 'deny'.
//     For 'browser' and 'voice' there is no 'allow-all': it counts as a no, and nothing is kept for the session.
//     'voice' (askOnce) is a one-time card for a voice command: sessionAllow.run never skips it, the window shows it as a 'run' card without 'allow-all'.
// The timeout counts as a no: ask() resolves false. cancelAll() denies every question still waiting.
//
// 'browser' questions (askBrowser) are one-time only. The card text is built here from facts, not from the model's words:
// every value that came from the page is cleaned and put in quotes. The model's explanation goes last, marked as not checked.
// Some kinds of browser stop are never asked: askBrowser resolves false for them without sending anything.
const DEFAULT_TIMEOUT_MS = 300000;
const BROWSER_NEVER_ASK = new Set(['payment', 'forbidden', 'pin', 'leak', 'websocket', 'unreadable-body', 'logged-unknown', 'tainted']);
const CARD_VALUE_MAX = 120;
const EXPLANATION_MAX = 300;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]|\u2028|\u2029|[\u202a-\u202e\u2066-\u2069\u200b-\u200f]/g;
const OPS_SHOWN_MAX = 8;
const ROW_SHOWN_MAX = 120;

/** One line of text: control characters and line breaks become spaces, spaces collapse, length is capped. */
function clean(v, max = CARD_VALUE_MAX) {
  const s = v === undefined || v === null ? '' : String(v);
  return Array.from(s.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

/** A value from the page, cleaned and in double quotes (inner double quotes become single ones). */
function quote(v, max = CARD_VALUE_MAX) {
  return `"${clean(v, max).replace(/"/g, "'")}"`;
}

function list(v) {
  return Array.isArray(v) ? v : [];
}

/** The piece of the name around the found word, when the word is further than the card shows. */
function around(name, matched, max = CARD_VALUE_MAX) {
  const full = clean(name, 2000);
  const m = clean(matched, 80).toLowerCase();
  const i = m ? full.toLowerCase().indexOf(m) : -1;
  if (i < 0 || Array.from(full.slice(0, i + m.length)).length <= max - 10) return clean(full, max);
  const from = Math.max(0, i - 40);
  const piece = full.slice(from, i + m.length + 40);
  return `…${clean(piece, max - 2)}…`;
}

/** Context of an element: the title of its dialog and form, the row text, the found word and where it was found. */
function cleanContext(c) {
  const x = c && typeof c === 'object' ? c : {};
  const o = x.option && typeof x.option === 'object' ? x.option : null;
  return {
    dialog: clean(x.dialog), form: clean(x.form), row: clean(x.row, ROW_SHOWN_MAX), matched: clean(x.matched), where: clean(x.where),
    title: clean(x.title), ariaLabel: clean(x.ariaLabel), option: o ? { text: clean(o.text), value: clean(o.value) } : null,
  };
}

/** Facts as they go to the window: every string cleaned, nothing else added. */
function cleanFacts(f) {
  const el = f.element && typeof f.element === 'object' ? f.element : {};
  return {
    cabinet: clean(f.cabinet),
    tool: clean(f.tool),
    element: { role: clean(el.role), name: clean(el.name) },
    url: clean(f.url),
    method: clean(f.method),
    path: clean(f.path),
    ops: list(f.ops).map((o) => ({ name: clean(o && o.name), verdict: clean(o && o.verdict) })),
    status: list(f.status).map((s) => ({ key: clean(s && s.key), value: clean(s && s.value) })),
    reason: clean(f.reason),
    kind: clean(f.kind),
    problems: list(f.problems).map((p) => clean(p)),
    context: cleanContext(f.context),
  };
}

/** The card text, line by line. A line is left out when its fact is empty. */
function browserCard(f, explanation) {
  const el = f.element && typeof f.element === 'object' ? f.element : {};
  const lines = [];
  const add = (line) => { if (line) lines.push(line); };
  add(clean(f.cabinet) ? `Cabinet: ${clean(f.cabinet)}` : '');
  add(clean(f.tool) ? `Action: ${clean(f.tool)}` : '');
  add(clean(el.role) || clean(el.name) ? `Element: ${clean(el.role)} ${quote(el.name)}`.trim() : '');
  const cx = f.context && typeof f.context === 'object' ? f.context : {};
  add(clean(cx.dialog) ? `Диалог: ${quote(cx.dialog)}` : '');
  add(clean(cx.form) ? `Форма: ${quote(cx.form)}` : '');
  add(clean(cx.row) ? `Строка: ${quote(cx.row, ROW_SHOWN_MAX)}` : '');
  const opt = cx.option && typeof cx.option === 'object' ? cx.option : null;
  add(opt && (clean(opt.text) || clean(opt.value)) ? `Пункт списка: ${quote(opt.text)} (value ${quote(opt.value)})` : '');
  if (clean(cx.matched)) {
    const where = clean(cx.where) || 'name';
    const src = where === 'title' ? cx.title : where === 'aria-label' ? cx.ariaLabel : where === 'name' ? el.name : '';
    add(`Найдено слово: ${quote(cx.matched)} (${where})${src ? ` в ${quote(around(src, cx.matched))}` : ''}`);
  }
  add(clean(f.url) ? `Address: ${quote(f.url)}` : '');
  add(clean(f.method) || clean(f.path) ? `Request: ${clean(f.method)} ${quote(f.path)}`.trim() : '');
  const ops = list(f.ops);
  const shown = ops.slice(0, OPS_SHOWN_MAX).map((o) => `${quote(o && o.name)} (${clean(o && o.verdict)})`).join(', ');
  add(ops.length ? `Operations: ${shown}${ops.length > OPS_SHOWN_MAX ? `, ещё ${ops.length - OPS_SHOWN_MAX}` : ''}` : '');
  const st = list(f.status);
  add(st.length ? `Found in the request: ${st.map((s) => `${clean(s && s.key)}: ${quote(s && s.value)}`).join(', ')}` : '');
  add(clean(f.reason) ? `Why stopped: ${clean(f.reason)}` : '');
  const problems = list(f.problems);
  add(problems.length ? `Problems: ${problems.map((p) => clean(p)).join('; ')}` : '');
  const said = clean(explanation, EXPLANATION_MAX);
  add(said ? `Assistant's explanation (not checked by the guard): ${said}` : '');
  return lines.join('\n');
}

/**
 * deps: send(channel, payload), setRunAll(bool), now() (time of asking, kept with the question),
 * setTimeoutFn(fn, ms) -> handle, clearTimeoutFn(handle) (default the global timer functions; the timer is cleared when
 * the question is answered).
 */
function createConfirm({ send, timeoutMs = DEFAULT_TIMEOUT_MS, setRunAll, now = () => Date.now(), setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  let seq = 0;
  let sessionAllow = {};
  const pending = new Map(); // id -> {kind, resolve, timer, at}

  const finish = (id) => {
    const p = pending.get(id);
    if (!p) return null;
    pending.delete(id);
    if (p.timer !== undefined && p.timer !== null) {
      try { clearTimeoutFn(p.timer); } catch { /* a fake timer may not be cleared */ }
    }
    return p;
  };

  /** Sends the question and waits for the answer, the timeout or a cancel. Never uses sessionAllow. */
  function waitFor(kind, message, detail) {
    const id = ++seq;
    return new Promise((resolve) => {
      const entry = { kind, resolve, timer: null, at: now() };
      pending.set(id, entry);
      entry.timer = setTimeoutFn(() => {
        if (!finish(id)) return;
        try { send('confirm:expired', { id }); } catch { /* the window may be gone */ }
        resolve(false);
      }, timeoutMs);
      try {
        send('confirm:ask', { id, kind, message, detail });
      } catch {
        finish(id);
        resolve(false);
      }
    });
  }

  /** Resolves true when the person allows the change (or it was allowed earlier in the session), false otherwise. */
  function ask(kind, message, detail) {
    if (kind !== 'browser' && kind !== 'voice' && sessionAllow[kind]) return Promise.resolve(true);
    return waitFor(kind, message, detail);
  }

  /**
   * One-time question for a voice command (kind 'voice'). Never skipped by sessionAllow, never sets setRunAll or sessionAllow:
   * 'allow-all' counts as a no, same as for 'browser'. Resolves true only on 'allow'; timeout and cancelAll resolve false.
   */
  function askOnce(message, detail) {
    return waitFor('voice', message, detail);
  }

  /**
   * One-time question about a browser step. facts = { cabinet, tool, element, url, method, path, ops, status, reason, kind, problems }.
   * Resolves false at once (nothing is sent) for payment, forbidden, pin, leak, websocket, unreadable-body, logged-unknown, tainted.
   */
  function askBrowser(facts, explanation = '') {
    const f = facts && typeof facts === 'object' ? facts : {};
    if (BROWSER_NEVER_ASK.has(f.kind) || f.payment === true) return Promise.resolve(false);
    const message = browserCard(f, explanation);
    return waitFor('browser', message, cleanFacts(f));
  }

  /** Returns false when the id is not waiting (already answered, expired or never asked). */
  function answer(id, choice) {
    const p = finish(id);
    if (!p) return false;
    if (choice === 'allow-all' && (p.kind === 'browser' || p.kind === 'voice')) {
      p.resolve(false);
    } else if (choice === 'allow-all') {
      if (p.kind === 'run') {
        if (typeof setRunAll === 'function') setRunAll(true);
      } else if (p.kind === 'edit') {
        sessionAllow.edit = true;
      }
      p.resolve(true);
    } else if (choice === 'allow') {
      p.resolve(true);
    } else {
      p.resolve(false);
    }
    return true;
  }

  function resetSession() {
    sessionAllow = {};
  }

  /** Denies every question still waiting and tells the window each one has expired. */
  function cancelAll() {
    for (const id of [...pending.keys()]) {
      const p = finish(id);
      if (!p) continue;
      try { send('confirm:expired', { id }); } catch { /* the window may be gone */ }
      p.resolve(false);
    }
  }

  return { ask, askOnce, askBrowser, answer, resetSession, cancelAll };
}

module.exports = { createConfirm };
