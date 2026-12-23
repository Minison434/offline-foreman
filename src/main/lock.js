const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readLock(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isStale(info, now) {
  if (!info || typeof info.pid !== 'number') return true;
  if (!alive(info.pid)) return true;
  return now - info.since > (info.ttlMin || 30) * 60000;
}

/**
 * A lock file that lets one request at a time use the graphics card.
 * Returns a release function. Waits in line until [timeoutMs] runs out.
 */
async function acquire(file, { purpose = '', ttlMin = 30, timeoutMs = 30 * 60000, pollMs = 500, onWait, signal } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify({ token, pid: process.pid, purpose, since: Date.now(), ttlMin }));
      fs.closeSync(fd);
      return () => {
        if (readLock(file)?.token === token) fs.rmSync(file, { force: true });
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const info = readLock(file);
    if (isStale(info, Date.now())) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (signal?.aborted) throw new Error('cancelled while waiting for the graphics card');
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the graphics card');
    onWait?.(info);
    await sleep(pollMs);
  }
}

/** Who holds the lock now, or null when it is free or stale. */
function currentHolder(file) {
  const info = readLock(file);
  return info && !isStale(info, Date.now()) ? { purpose: info.purpose, since: info.since } : null;
}

module.exports = { acquire, readLock, currentHolder };
