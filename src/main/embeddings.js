// Semantic memory search. Notes get a vector from an embedding model running in Ollama (bge-m3 by default); a request is
// compared with the notes by cosine similarity. Vectors are cached in embeddings.json next to the notes and only
// recomputed for notes that changed. When the model is missing or Ollama does not answer, the caller falls back to the
// word-overlap search, so nothing here may be required for memory to work.
const fs = require('fs');
const crypto = require('crypto');

const hash = (text) => crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function loadIndex(file, model) {
  try {
    const idx = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (idx && idx.model === model && idx.items && typeof idx.items === 'object') return idx;
  } catch {
    /* no index yet, or a damaged one: start again */
  }
  return { model, items: {} };
}

/** Makes sure every note has an up-to-date vector; returns the index. [embedFn(texts)] gives one vector per text. */
async function ensureIndex({ file, model, notes, embedFn, batch = 32 }) {
  const idx = loadIndex(file, model);
  const live = new Set(notes.map((n) => n.id));
  let changed = false;
  for (const id of Object.keys(idx.items)) {
    if (!live.has(id)) {
      delete idx.items[id];
      changed = true;
    }
  }
  const stale = notes.filter((n) => !idx.items[n.id] || idx.items[n.id].h !== hash(n.text));
  for (let i = 0; i < stale.length; i += batch) {
    const part = stale.slice(i, i + batch);
    const vectors = await embedFn(part.map((n) => n.text));
    if (!Array.isArray(vectors) || vectors.length !== part.length) throw new Error('the embedding model returned a wrong number of vectors');
    part.forEach((n, k) => {
      idx.items[n.id] = { h: hash(n.text), v: vectors[k].map((x) => Math.round(x * 1e5) / 1e5) };
    });
    changed = true;
  }
  if (changed) {
    try {
      fs.writeFileSync(file, JSON.stringify(idx));
    } catch {
      /* the index is a cache; a failed write only costs time next time */
    }
  }
  return idx;
}

/** Map noteId -> cosine similarity with [query]. Throws when the model cannot be reached. */
async function similarities({ file, model, notes, query, embedFn }) {
  const idx = await ensureIndex({ file, model, notes, embedFn });
  const [q] = await embedFn([query]);
  if (!Array.isArray(q)) throw new Error('no vector for the request');
  const out = new Map();
  for (const n of notes) if (idx.items[n.id]) out.set(n.id, cosine(q, idx.items[n.id].v));
  return out;
}

/**
 * Combines word overlap and meaning. [lex] is the raw word-overlap score (0 and up), [sem] the cosine (or null when
 * no embedding was available). Cosines of unrelated texts sit around 0.2-0.35 for bge-m3, so they are stretched from 0.3.
 */
function blend(lex, sem) {
  const l = Math.min(1, lex / 4);
  if (sem === null || sem === undefined) return l;
  const s = Math.max(0, Math.min(1, (sem - 0.3) / 0.45));
  return 0.35 * l + 0.65 * s;
}

module.exports = { cosine, hash, ensureIndex, similarities, blend };
