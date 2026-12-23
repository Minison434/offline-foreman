// The journal of the project agent: every change it writes to a file, with the task and the request behind it, so that
// "who changed this and why" has an answer and each change can be undone from one list. It lives in data/journal.json.
const fs = require('fs');
const path = require('path');

const MAX = 500;
const MAX_ROOTS = 100; // folders remembered in the list of the pushed out
const MAX_REQS = 200; // requests of one folder

function createJournal(file) {
  const read = () => {
    try {
      const a = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  };
  // what was pushed out of the journal, per folder: {root: {reqs, at}} in a file next to it
  const goneFile = `${file.replace(/\.json$/, '')}-evicted.json`;
  const evicted = () => {
    try {
      const o = JSON.parse(fs.readFileSync(goneFile, 'utf8'));
      return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    } catch {
      return {};
    }
  };
  // only changes that could still be undone are remembered
  const remember = (dropped) => {
    const left = dropped.filter((e) => e.req && e.root && !e.undone && !e.noop);
    if (!left.length) return;
    const all = evicted();
    for (const e of left) {
      const r = all[e.root] || (all[e.root] = { reqs: [], at: '' });
      if (!r.reqs.includes(e.req)) r.reqs = [...r.reqs, e.req].slice(-MAX_REQS);
      if (String(e.at) > r.at) r.at = String(e.at);
    }
    const kept = Object.entries(all).sort((a, b) => String(a[1].at).localeCompare(String(b[1].at))).slice(-MAX_ROOTS);
    fs.writeFileSync(goneFile, JSON.stringify(Object.fromEntries(kept)));
  };
  const write = (list) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (list.length > MAX) remember(list.slice(0, -MAX));
      fs.writeFileSync(file, JSON.stringify(list.slice(-MAX)));
    } catch {
      /* the journal must never stop the work */
    }
  };
  return {
    /**
     * One change: {task, request, model, path, created, checkpoint, preview} and, for «откати» (undoorder.js): req (the
     * request), root (the folder written to), before / after (sha256 of the file, null when there was none).
     */
    add(e) {
      const list = read();
      list.push({
        at: new Date().toISOString(),
        task: String(e.task || '').slice(0, 120),
        request: String(e.request || '').slice(0, 400),
        model: String(e.model || '').slice(0, 60),
        path: String(e.path || '').slice(0, 300),
        created: Boolean(e.created),
        checkpoint: String(e.checkpoint || ''),
        preview: String(e.preview || '').slice(0, 1500),
        undone: false,
        ...(e.req ? { req: String(e.req) } : {}),
        ...(e.root ? { root: String(e.root) } : {}),
        ...(e.before !== undefined ? { before: e.before } : {}),
        ...(e.after !== undefined ? { after: e.after } : {}),
      });
      write(list);
    },
    /** Changes the entries in place (oldest first) and saves the journal. */
    patch(fn) {
      const list = read();
      fn(list);
      write(list);
    },
    evicted,
    /** Newest first. */
    list: () => read().reverse(),
    /** Marks the change of a checkpoint as undone. */
    markUndone(checkpoint) {
      const list = read();
      let hit = false;
      for (const x of list) if (x.checkpoint === checkpoint && !x.undone) { x.undone = true; x.undoneAt = new Date().toISOString(); hit = true; }
      if (hit) write(list);
      return hit;
    },
  };
}

module.exports = { createJournal };
