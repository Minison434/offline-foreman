const fs = require('fs');
const path = require('path');

const LIVE = new Set(['waiting', 'running']);
const ID = /^\d+-\d+$/;
const SHOW_FINISHED_MS = 60 * 1000;

/**
 * Model requests made by other programs on this computer, read from the shared request folder
 * (one JSON file per request: {id, owner, model, purpose, status, startedAt, runStartedAt, lastActivityAt, updatedAt, reason}).
 * Read-only; returns live requests and the ones that finished in the last minute. Never throws.
 */
function readExternal(dir, now = Date.now()) {
  if (!dir) return [];
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (!r || !ID.test(String(r.id))) continue;
      const live = LIVE.has(r.status);
      const updated = Date.parse(r.updatedAt) || 0;
      if (!live && now - updated > SHOW_FINISHED_MS) continue;
      const active = Date.parse(r.lastActivityAt) || Date.parse(r.runStartedAt) || Date.parse(r.startedAt) || now;
      out.push({
        id: String(r.id),
        owner: String(r.owner || '').slice(0, 60),
        model: String(r.model || '').slice(0, 100),
        purpose: String(r.purpose || '').slice(0, 120),
        status: String(r.status || ''),
        startedAt: Date.parse(r.startedAt) || now,
        runStartedAt: Date.parse(r.runStartedAt) || null,
        endedAt: live ? null : updated,
        quietSec: live ? Math.max(0, Math.round((now - active) / 1000)) : 0,
        chunks: Number(r.chunks) || 0,
        reason: String(r.reason || '').slice(0, 160),
      });
    } catch {
      /* a file being rewritten: skip it this time */
    }
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}

/**
 * Recent problem events from the guard that watches outside requests: a JSON-lines file, one {t, level, guard, owner, model, msg}
 * per line. Reads only the end of the file; returns the newest [limit] events of the last [maxAgeMs] that are warnings or errors.
 */
function readEvents(file, now = Date.now(), { limit = 5, maxAgeMs = 15 * 60 * 1000 } = {}) {
  if (!file) return [];
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 65536);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    try {
      const e = JSON.parse(line);
      const at = Date.parse(e.t);
      if (!at || now - at > maxAgeMs || (e.level !== 'warn' && e.level !== 'error')) continue;
      out.push({ at, level: e.level, guard: String(e.guard || '').slice(0, 30), owner: String(e.owner || '').slice(0, 40), model: String(e.model || '').slice(0, 60), msg: String(e.msg || '').slice(0, 200) });
    } catch {
      /* a partial first line of the tail, or junk */
    }
  }
  return out.slice(-limit);
}

/** Asks the program that owns request [id] to stop it: drops <id>.abort next to its state file. */
function stopExternal(dir, id) {
  if (!dir || !ID.test(String(id))) return { ok: false, error: 'bad request id' };
  if (!fs.existsSync(path.join(dir, `${id}.json`))) return { ok: false, error: 'unknown request' };
  try {
    fs.writeFileSync(path.join(dir, `${id}.abort`), 'stopped from OfflineForeman');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

module.exports = { readExternal, readEvents, stopExternal };
