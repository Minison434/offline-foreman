'use strict';
// One JSON file per card: data/projects/<project>/cards/<id>.json. Sync I/O, same style as createMissionStore.
const fs = require('fs');
const path = require('path');
const { NAME } = require('./memory');

const ID_RE = /^[\w-]{4,40}$/;
const ok = (id) => typeof id === 'string' && ID_RE.test(id);

// Folder of the project's cards. The project name must match the memory NAME rule.
function cardsDir(dataDir, project) {
  if (typeof project !== 'string' || !NAME.test(project)) throw new Error(`bad project name: ${String(project)}`);
  return path.join(dataDir, 'projects', project, 'cards');
}

// Reads every card file in the folder. Broken files are skipped.
function readAll(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const card = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (card && typeof card === 'object' && ok(card.id)) out.push(card);
    } catch {
      /* broken file: skip */
    }
  }
  return out;
}

const byCreated = (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id));

function createCardStore(dir) {
  const file = (id) => path.join(dir, `${id}.json`);
  return {
    save(card) {
      const id = card && card.id;
      if (!ok(id)) throw new Error(`bad card id: ${String(id)}`);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file(id)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(card, null, 2));
      fs.renameSync(tmp, file(id));
    },
    load(id) {
      if (!ok(id)) return null;
      try {
        const card = JSON.parse(fs.readFileSync(file(id), 'utf8'));
        return card && typeof card === 'object' ? card : null;
      } catch {
        return null;
      }
    },
    // Short rows, newest first.
    list() {
      return readAll(dir)
        .sort((a, b) => byCreated(b, a))
        .map((c) => ({ id: c.id, parent: c.parent, goal: c.goal, status: c.status, round: c.round, createdAt: c.createdAt }));
    },
    // Every full card, newest first (the waiting answers are read from these).
    all() {
      return readAll(dir).sort((a, b) => byCreated(b, a));
    },
    // Full cards of one request, oldest first.
    byParent(parent) {
      return readAll(dir).filter((c) => c.parent === parent).sort(byCreated);
    },
    remove(id) {
      if (!ok(id)) return false;
      try {
        fs.rmSync(file(id));
        return true;
      } catch {
        return false;
      }
    },
  };
}

module.exports = { createCardStore, cardsDir };
