// Sessions of Strata on the SSD: the KV cache of the llama.cpp server's one slot is saved to a file per chat and role
// (<chat>-<role>.bin) and restored when another chat or role takes the slot back. Only for llama: models with setting strataSessionSave on.
// The save is lazy (SSD wear): the owner's cache is written when the chat goes idle, or when another chat takes the slot, and only
// when the chat is big enough and has grown since its last save; a daily byte limit stops the saves until the next day.
// Every error is logged and ignored: the work goes on without the saved cache.
const path = require('path');
const { isLlamaModel, llamaBase } = require('./llamacpp');

const safe = (s) => String(s).replace(/[^\w.-]/g, '_');
const SAVE_TIMEOUT_MS = 30000;
const RESTORE_TIMEOUT_MS = 15000;
const BYTES_PER_TOKEN = 14000; // the size of a saved chat when the file size is not known
const DAY_LIMIT_LINE = 'strata sessions: day limit reached, save off until tomorrow';

let epoch = 0; // counts restarts of the llama.cpp server; every instance forgets its state when it sees a new epoch

/** Called after the llama.cpp server was started by OfflineForeman: the slot is empty and saved files may not match it any more. */
function noteRestart() { epoch += 1; }

/** Chat key of a request: "<chat>-agent.bin" or "<chat>-manager.bin"; null for other roles or no chat (the slot is then not ours). */
function keyOf(chatId, role) {
  if (!chatId || (role !== 'agent' && role !== 'manager')) return null;
  return `${safe(chatId)}-${role}.bin`;
}

const numberOr = (v, def) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : def);
const nonNegOr = (v, def) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : def);

/** The save rules from the settings (defaults when a key is missing, e.g. in tests). */
function cfgOf(s) {
  return {
    minTokens: nonNegOr(s.strataSessionMinTokens, 16000),
    idleSec: numberOr(s.strataSessionIdleSec, 120),
    minGrow: nonNegOr(s.strataSessionMinGrowTokens, 8000),
    maxBytesPerDay: numberOr(s.strataSessionMaxGBPerDay, 50) * 1e9,
  };
}

/**
 * The slot manager. [getSettings] is read on every call. [fetch], [log], [fsApi], [now] (ms), [setTimeoutFn] and [clearTimeoutFn]
 * can be replaced in tests.
 * owner = the key whose cache the slot holds now (null = unknown or somebody else's); disabled = the server does not know the slot API.
 * dirty = the owner's state after its last answer, not saved yet: {key, s, tokens, lastAt}.
 */
function createSlots({
  getSettings,
  fetch = globalThis.fetch,
  log = () => {},
  fsApi = require('fs'),
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let owner = null;
  let pending = Promise.resolve(); // the latest background save; before() waits for it
  let disabled = false;
  let disabledLogged = false;
  const index = new Map(); // name -> {at}; the files we know of, trimmed by the limits
  let seenEpoch = epoch;
  let dirty = null;
  let idleTimer = null;
  const lastSavedTokens = new Map(); // key -> tokens at the last successful save
  let bytesToday = 0;
  let dayKey = null;
  let blocked = false;
  let scanned = false;

  function syncEpoch() {
    if (seenEpoch === epoch) return;
    seenEpoch = epoch;
    owner = null;
    disabled = false;
    disabledLogged = false;
    dirty = null;
    clearIdle();
    lastSavedTokens.clear();
  }

  function clearIdle() {
    if (idleTimer) clearTimeoutFn(idleTimer);
    idleTimer = null;
  }

  /** Waits for the chat to go idle: the owner's state is saved then (if the rules allow). */
  function armIdle(s) {
    clearIdle();
    const t = setTimeoutFn(() => {
      if (idleTimer !== t) return;
      idleTimer = null;
      pending = pending.then(() => flushOwner());
    }, cfgOf(s).idleSec * 1000);
    if (t && typeof t.unref === 'function') t.unref();
    idleTimer = t;
  }

  /** The base address of the server (the slot API is at the server root, not under /v1), or null when it is not usable. */
  function baseOf(s) {
    try { return llamaBase(s.llamaServerUrl).replace(/\/v1$/, ''); } catch { return null; }
  }

  function usable(s, model) {
    return Boolean(s && s.strataSessionSave && isLlamaModel(model) && baseOf(s) && !disabled);
  }

  function dirOf(s) {
    return typeof s.strataSessionDir === 'string' ? s.strataSessionDir.trim() : '';
  }

  function disable(why) {
    disabled = true;
    if (!disabledLogged) { disabledLogged = true; log(`strata sessions off: ${why}`); }
  }

  function rollDay() {
    const k = new Date(now()).toISOString().slice(0, 10);
    if (k === dayKey) return;
    dayKey = k;
    bytesToday = 0;
    blocked = false;
  }

  function overDayLimit(c) {
    return bytesToday >= c.maxBytesPerDay;
  }

  async function post(s, action, name, timeoutMs) {
    const base = baseOf(s);
    return fetch(`${base}/slots/0?action=${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: name }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /** Trims the index to the limits; files are deleted only when the sessions folder is set. The current owner is never deleted. */
  function trim(s) {
    const maxFiles = numberOr(s.strataSessionMaxFiles, 20);
    const maxBytes = numberOr(s.strataSessionMaxGB, 20) * 1e9;
    const dir = dirOf(s);
    const oldest = () => [...index.entries()].filter(([n]) => n !== owner).sort((a, b) => a[1].at - b[1].at)[0];
    const drop = (name) => {
      index.delete(name);
      if (dir) { try { fsApi.unlinkSync(path.join(dir, name)); } catch { /* already gone */ } }
    };
    while (index.size > maxFiles) {
      const old = oldest();
      if (!old) break;
      drop(old[0]);
    }
    if (!dir) return;
    const sizeOf = (name) => { try { return fsApi.statSync(path.join(dir, name)).size; } catch { return 0; } };
    let total = [...index.keys()].reduce((sum, n) => sum + sizeOf(n), 0);
    while (total > maxBytes) {
      const old = oldest();
      if (!old) break;
      total -= sizeOf(old[0]);
      drop(old[0]);
    }
  }

  /** Reads the sessions folder once: the files are known with their mtime, the oldest are trimmed away. */
  function scan(s = getSettings()) {
    scanned = true;
    const dir = dirOf(s);
    if (!dir) return;
    let names;
    try { names = fsApi.readdirSync(dir); } catch { return; }
    const found = [];
    for (const n of names) {
      if (!String(n).endsWith('.bin')) continue;
      try { found.push([String(n), fsApi.statSync(path.join(dir, String(n))).mtimeMs]); } catch { /* gone */ }
    }
    found.sort((a, b) => a[1] - b[1]);
    for (const [n, at] of found) index.set(n, { at });
    trim(s);
  }

  function ensureScan(s) {
    if (!scanned) scan(s);
  }

  /** The size of the file after a save: the real one when the folder is set and readable, else the estimate by tokens. */
  function sizeAfterSave(s, name, tokens) {
    const dir = dirOf(s);
    if (dir) { try { return fsApi.statSync(path.join(dir, name)).size; } catch { /* estimate below */ } }
    return tokens * BYTES_PER_TOKEN;
  }

  async function save(s, name, tokens) {
    try {
      const res = await post(s, 'save', name, SAVE_TIMEOUT_MS);
      if (res.ok) {
        index.delete(name);
        index.set(name, { at: now() });
        lastSavedTokens.set(name, tokens);
        const size = sizeAfterSave(s, name, tokens);
        bytesToday += size;
        log(`strata save ${name}: ${(size / 1e6).toFixed(1)} MB, today ${(bytesToday / 1e9).toFixed(2)} GB`);
        trim(s);
        if (overDayLimit(cfgOf(s))) { blocked = true; log(DAY_LIMIT_LINE); }
      } else if (res.status === 404 || res.status === 501) {
        disable(`save answered ${res.status}`);
      } else {
        log(`strata save ${name}: status ${res.status}`);
      }
    } catch (e) {
      log(`strata save ${name}: ${e && e.message ? e.message : e}`);
    }
  }

  /** Saves the dirty owner's state if the rules allow it; the state is consumed either way. */
  async function flushOwner() {
    const d = dirty;
    if (!d) return;
    dirty = null;
    clearIdle();
    if (disabled) return;
    const c = cfgOf(d.s);
    if (d.tokens < c.minTokens) return;
    if (d.tokens - (lastSavedTokens.get(d.key) || 0) < c.minGrow) return;
    rollDay();
    if (blocked) return;
    if (overDayLimit(c)) { blocked = true; log(DAY_LIMIT_LINE); return; }
    await save(d.s, d.key, d.tokens);
  }

  /** A chat that is not known to the folder (its file is not in the index) has nothing to restore. */
  function unknownFile(s, key) {
    return dirOf(s) !== '' && scanned && !index.has(key);
  }

  return {
    /** Waits for the background save to finish (for tests and for the shutdown). */
    idle() { return pending; },

    /** Saves the owner's state now, if the rules allow it (for tests and for the shutdown). Returns the pending work. */
    flush() {
      pending = pending.then(() => flushOwner());
      return pending;
    },

    scan,

    /** Before a request: the slot must hold this chat's cache; otherwise its file is restored (a failed restore is a cold start). */
    async before(chatId, role, model) {
      syncEpoch();
      const s = getSettings();
      if (!usable(s, model)) return;
      ensureScan(s);
      const key = keyOf(chatId, role);
      await pending;
      if (key !== owner) {
        await flushOwner(); // the state of the chat that leaves the slot is saved before the slot is taken
        if (key !== null && !unknownFile(s, key)) {
          try {
            const res = await post(s, 'restore', key, RESTORE_TIMEOUT_MS);
            if (!res.ok) {
              if (res.status === 501) disable('restore answered 501');
              else log(`strata restore ${key}: status ${res.status}, cold start`);
            }
          } catch (e) {
            log(`strata restore ${key}: ${e && e.message ? e.message : e}, cold start`);
          }
        }
      }
      owner = key; // even after a failed restore the slot now belongs to this chat
    },

    /** After an answer: the state is remembered; it is saved when the chat goes idle or another chat takes the slot. */
    after(chatId, role, model, info = {}) {
      syncEpoch();
      const s = getSettings();
      if (!usable(s, model)) return;
      const key = keyOf(chatId, role);
      if (key === null || info.noSave) return;
      dirty = { key, s, tokens: Math.max(0, Number(info.tokens) || 0), lastAt: now() };
      armIdle(s);
    },
  };
}

module.exports = { createSlots, noteRestart };
