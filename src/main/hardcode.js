// (setting agentClaimsCheck): an answer written into a script. A script that reads a data file and writes a
// result must compute it: numbers and names of the data standing as literals in its code are reported. Code only, no model.
const CODE = new Set(['py', 'js', 'mjs', 'cjs', 'ts']);
const DATA = new Set(['csv', 'tsv', 'jsonl', 'json']);
const MIN_NUMBERS = 3; // different data numbers in one text constant, or bare in one script

const extOf = (p) => (String(p).match(/\.([A-Za-z0-9]+)$/) || [])[1]?.toLowerCase() || '';

/** A number that says something about this data: not small, not a year, not a round hundred. Returns its form or null. */
function telling(raw) {
  const s = String(raw).replace(/[\s\u00a0_]/g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Math.abs(Number(s));
  if (Number.isInteger(n) && (n < 32 || (n >= 1900 && n <= 2100) || n % 100 === 0)) return null;
  if (!Number.isInteger(n) && n < 2) return null; // ratios and shares: thresholds
  return String(n);
}

const isName = (s) => s.length >= 6 && s.length <= 80 && /\p{L}{2}/u.test(s) && /[\s|]/.test(s) && !/^\d{4}-\d\d-\d\d/.test(s);

/** The numbers and names of one data file: {numbers: Set, names: Set}. The header row of a table is not data. */
function dataValues(path, text) {
  const numbers = new Set();
  const names = new Set();
  const take = (v) => {
    const s = String(v).trim();
    const n = telling(s);
    if (n !== null) numbers.add(n);
    else if (table && isName(s)) names.add(s); // strings of a json config are labels and defaults, not names of the data
  };
  const body = String(text || '').replace(/^\uFEFF/, '');
  const ext = extOf(path);
  const table = ext === 'csv' || ext === 'tsv';
  if (ext === 'json' || ext === 'jsonl') {
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
      else if (typeof v === 'string' || typeof v === 'number') take(v);
    };
    for (const part of ext === 'jsonl' ? body.split('\n') : [body]) {
      try { walk(JSON.parse(part)); } catch { /* not data */ }
    }
  } else {
    const rows = body.split(/\r?\n/);
    const sep = ['\t', ';', ','].find((c) => (rows[0] || '').includes(c)) || ',';
    for (const row of rows.slice(1)) for (const cell of row.split(sep)) take(cell.replace(/^"|"$/g, ''));
  }
  return { numbers, names };
}

/** The string literals and the rest of the code (comments and docstrings dropped). literals: [{text, line, name}]. */
function scan(source, ext) {
  const py = ext === 'py';
  const src = String(source);
  const literals = [];
  let code = '';
  let i = 0;
  let line = 1;
  const skip = (to) => {
    const part = src.slice(i, to);
    const n = part.split('\n').length - 1;
    line += n;
    code += '\n'.repeat(n);
    i = to;
  };
  while (i < src.length) {
    const c = src[i];
    if ((py && c === '#') || (!py && c === '/' && src[i + 1] === '/')) {
      const end = src.indexOf('\n', i);
      skip(end < 0 ? src.length : end);
      continue;
    }
    if (!py && c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      skip(end < 0 ? src.length : end + 2);
      continue;
    }
    if (c === '"' || c === "'" || (!py && c === '`')) {
      const q = py && src.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < src.length && !src.startsWith(q, j) && !(q.length === 1 && q !== '`' && src[j] === '\n')) j += src[j] === '\\' ? 2 : 1;
      if (src.startsWith(q, j)) {
        const head = src.slice(src.lastIndexOf('\n', i) + 1, i);
        const docstring = q.length === 3 && /^\s*$/.test(head);
        if (!docstring) literals.push({ text: src.slice(i + q.length, j), line, name: (head.match(/([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*[([]?\s*[fFrRbB]{0,2}$/) || [])[1] || '' });
        code += ' "" ';
        skip(j + q.length);
        continue;
      }
    }
    if (c === '\n') line += 1;
    code += c;
    i += 1;
  }
  return { literals, code };
}

const READS = /\bopen\(|readFile|createReadStream|read_text|read_csv/;
const WRITES = /\.write\(|writeFile|write_text|writerow|createWriteStream|json\.dump\(/;

const numbersOf = (text) => {
  // a percent is a share, not a value of the data; a comma between digits is a decimal comma
  const out = [];
  for (const m of String(text).matchAll(/(?<![\p{L}\d_.,])\d+(?:[.,]\d+)?(?![\d%]|\s%)/gu)) out.push(m[0]);
  return out;
};

/**
 * scripts: [{path, text}] the code files the run wrote; data: [{path, text}] the data files that were there before;
 * ownerText: what the owner wrote (his constants do not count). Returns [{file, line, name, data, values}].
 */
function findHardcoded({ scripts, data, ownerText }) {
  const owner = String(ownerText || '');
  const ownerNumbers = new Set(numbersOf(owner).map(telling).filter(Boolean));
  const out = [];
  const tables = data.filter((d) => DATA.has(extOf(d.path))).map((d) => ({ path: d.path, ...dataValues(d.path, d.text) })).filter((d) => d.numbers.size || d.names.size);
  if (!tables.length) return out;
  for (const s of scripts) {
    const ext = extOf(s.path);
    if (!CODE.has(ext) || !READS.test(s.text) || !WRITES.test(s.text)) continue;
    // a json file is data for a script only when the script names it
    const used = tables.filter((t) => extOf(t.path) !== 'json' || s.text.includes(t.path.split('/').pop()));
    const { literals, code } = scan(s.text, ext);
    const known = (raw) => {
      const n = telling(raw);
      return n !== null && !ownerNumbers.has(n) ? used.find((t) => t.numbers.has(n)) : undefined;
    };
    const hits = (list) => {
      const values = new Map();
      for (const raw of list) {
        const t = known(raw);
        if (t) values.set(raw, t.path);
      }
      return values;
    };
    for (const l of literals) {
      const values = hits(numbersOf(l.text));
      for (const t of used) for (const name of t.names) if (l.text.includes(name) && !owner.includes(name)) values.set(name, t.path);
      const named = [...values.keys()].some((v) => telling(v) === null);
      if (named || values.size >= MIN_NUMBERS) out.push({ file: s.path, line: l.line, name: l.name, data: [...new Set(values.values())], values: [...values.keys()].slice(0, 8) });
    }
    const bare = hits(numbersOf(code));
    if (bare.size >= MIN_NUMBERS) {
      const first = [...bare.keys()][0];
      out.push({ file: s.path, line: code.slice(0, code.indexOf(first)).split('\n').length, name: '', data: [...new Set(bare.values())], values: [...bare.keys()].slice(0, 8) });
    }
  }
  return out.slice(0, 10);
}

module.exports = { findHardcoded, dataValues, scan };
