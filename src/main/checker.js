'use strict';
// Checker for a swarm card (design 4.5, step 2). It reads the work and changes nothing.
// Pure functions: the model call happens outside; the reply comes in as text. Arguments are never mutated.

const { render } = require('./card');
const { estimateTokens } = require('./context');
const { diffPreview } = require('./workspace');
const { isSecretPath, parseItems } = require('./audit');
const { normPath, isSafePath } = require('./cardcheck');

const STATUSES = ['pass', 'fail', 'unclear'];
const SEP = '\n\n';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v === undefined || v === null ? '' : String(v));
// Whitespace collapsed to one space, ends trimmed.
const collapse = (v) => str(v).replace(/\s+/g, ' ').trim();
const nonSpaceLen = (v) => str(v).replace(/\s/g, '').length;

const CHECKER_SYSTEM = [
  'You are a checker. You did not see how the work was done. Change nothing: do not write or edit any file.',
  'Check the work against the items in the card, one by one. For each item give status pass, fail or unclear, with its number.',
  'pass: the files or the command output you were given show that the item is done. Quote the exact line from the code or the exact text from the output.',
  'If the item asks to remove something, the proof of a pass is the removed line: quote it from the diff, with its "- " sign.',
  'fail: you have an exact quote from the code, or an exact line of the command output, that shows the item is not done. Without a quote or an output line, do not say fail.',
  'unclear: the data you were given does not decide it. "Not found in the given files" is unclear, not fail.',
  '"missing": true with the file name is allowed for fail only for a file that was given to you WHOLE. For a part of a file, a missing line is unclear.',
  'Then, separately, in "broken", list what worked before and is now broken: file, line, exact quote and a short note. Without an exact quote, do not list it.',
  'On a repeat round, check only the earlier failures and what changed since. Do not open new items about files that did not change.',
  'Copy quotes exactly, without the line number prefix. Reply with JSON only, in this form:',
  '{"items":[{"n":1,"status":"pass|fail|unclear","file":"","line":0,"quote":"","output":"","missing":false,"note":""}],"broken":[{"file":"","line":0,"quote":"","note":""}]}',
].join('\n');

// Text for the checker. The card has the first place; each later block is added whole, or as far as the budget allows.
function checkerInput({ card, diffs, files, checks, budget, previous, changed } = {}) {
  const limit = Number.isFinite(budget) && budget >= 0 ? budget : Infinity;
  const fits = (s) => estimateTokens([{ content: s }]) <= limit;
  let text = '';
  let truncated = false;
  const shown = [];
  const join = (block) => (text ? `${text}${SEP}${block}` : block);

  // Adds the block whole if it fits, else the longest prefix that fits.
  const addText = (block) => {
    const whole = join(block);
    if (fits(whole)) {
      text = whole;
      return true;
    }
    truncated = true;
    let lo = 0;
    let hi = block.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(join(block.slice(0, mid)))) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0) text = join(block.slice(0, lo));
    return false;
  };

  addText(render(card, 'checker'));

  if (Array.isArray(previous)) {
    const bad = previous.filter((p) => isObj(p) && p.status === 'fail');
    if (bad.length) {
      addText([
        'Failed in the previous round (check only these again):',
        ...bad.map((p) => `${str(p.n)}. ${str(p.file)}:${str(p.line)} ${str(p.quote)} — ${str(p.note)}`),
      ].join('\n'));
    }
    const ch = Array.isArray(changed) ? changed.map(normPath).filter(Boolean) : [];
    addText(`Changed since the previous round:\n${ch.length ? ch.map((p) => `- ${p}`).join('\n') : '(nothing)'}`);
  }

  const cl = Array.isArray(checks) ? checks.filter(isObj) : [];
  if (cl.length) {
    addText(`Code check results:\n${cl.map((c) => `n=${str(c.n)} ${str(c.type)} ok=${str(c.ok)}${c.name ? ` name=${str(c.name)}` : ''}: ${str(c.tail)}`).join('\n')}`);
  }

  for (const d of Array.isArray(diffs) ? diffs : []) {
    if (!isObj(d) || typeof d.path !== 'string' || isSecretPath(d.path)) continue;
    const path = normPath(d.path);
    addText(`Diff ${path}:\n${diffPreview(str(d.before), str(d.after))}`);
  }

  for (const f of Array.isArray(files) ? files : []) {
    if (!isObj(f) || typeof f.path !== 'string' || isSecretPath(f.path)) continue;
    const path = normPath(f.path);
    const raw = str(f.text);
    const lines = raw.split('\n');
    const numbered = lines.map((l, i) => `${i + 1}| ${l}`);
    const wholeBlock = [`FILE ${path} (whole file):`, ...numbered].join('\n');
    if (fits(join(wholeBlock))) {
      text = join(wholeBlock);
      shown.push({ path, text: raw, whole: true });
      continue;
    }
    truncated = true;
    const partOf = (k) => [`FILE ${path} (part of the file):`, ...numbered.slice(0, k)].join('\n');
    let lo = 0;
    let hi = lines.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(join(partOf(mid)))) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0) {
      text = join(partOf(lo));
      shown.push({ path, text: lines.slice(0, lo).join('\n'), whole: false });
    }
  }

  return { text, shown, truncated };
}

// One item from a JSON or text reply, or null when the number is not usable.
function normItem(raw) {
  const n = typeof raw.n === 'number' ? raw.n : Number(raw.n);
  if (!Number.isInteger(n)) return null;
  const s = str(raw.status).trim().toLowerCase();
  const ln = Number(raw.line);
  return {
    n,
    status: STATUSES.includes(s) ? s : 'unclear',
    file: str(raw.file),
    line: Number.isInteger(ln) && ln > 0 ? ln : 0,
    quote: str(raw.quote),
    output: str(raw.output),
    missing: raw.missing === true,
    note: str(raw.note),
  };
}

function normBroken(raw) {
  const ln = Number(raw.line);
  return {
    file: str(raw.file),
    line: Number.isInteger(ln) && ln > 0 ? ln : 0,
    quote: str(raw.quote),
    note: str(raw.note),
  };
}

// "broken" array, read tolerantly: the array after the key goes through audit.parseItems (cut answers keep whole objects).
function brokenOf(text) {
  const m = /"broken"\s*:\s*\[/.exec(text);
  if (!m) return [];
  const got = parseItems(text.slice(m.index + m[0].length - 1));
  if (!got) return [];
  return got.items.filter(isObj).map(normBroken);
}

// -> {items, broken} or null (not a reply at all). Items: audit.parseItems (fence, text around, bad escapes, cut answer).
// Lines "N. PASS|FAIL|UNCLEAR - text" are read without evidence.
function parseCheckerReply(text) {
  try {
    if (typeof text !== 'string') return null;
    const got = parseItems(text);
    if (got) return { items: got.items.filter(isObj).map(normItem).filter(Boolean), broken: brokenOf(text) };
    const items = [];
    for (const line of text.split('\n')) {
      const m = /^\s*(\d+)\.\s*(PASS|FAIL|UNCLEAR)\b\s*[-–—:]?\s*(.*)$/i.exec(line);
      if (m) items.push(normItem({ n: m[1], status: m[2], note: m[3].trim() }));
    }
    if (!items.length) return null;
    return { items, broken: [] };
  } catch (e) {
    return null;
  }
}

// Quote check against file text. Prefix "12  ", "12: " or "12| " is cut. Less than 8 non-space characters is no proof.
function cleanQuote(q) {
  return collapse(str(q).replace(/^\s*\d+(?:[:|]\s|\s{2})/, ''));
}

// The helpers that look for proof. readFile(path) first, then the shown files.
function prover({ shown, checks, readFile } = {}) {
  const shownList = Array.isArray(shown) ? shown.filter(isObj) : [];
  const tails = (Array.isArray(checks) ? checks.filter(isObj) : []).map((c) => collapse(c.tail)).filter(Boolean);
  const cache = new Map();
  const unread = new Set(); // files whose reading failed: not the same as a file that is gone

  const fileText = (path) => {
    if (!cache.has(path)) {
      let t = null;
      if (typeof readFile === 'function' && isSafePath(path)) {
        try {
          const r = readFile(path);
          t = typeof r === 'string' ? r : null;
        } catch (e) {
          unread.add(path);
        }
      }
      if (t === null) {
        const s = shownList.find((x) => normPath(x.path) === path);
        t = s && typeof s.text === 'string' ? s.text : null;
      }
      cache.set(path, t);
    }
    return cache.get(path);
  };

  // -> {line, quote} with the real line, or null.
  // A quote may carry diff signs: "+ " and "- " at the start of its lines are cut when the signed text is not in the file.
  // A quote with a "-" line (a removed line) proves only as it is written: its text is not in the file.
  const quoteIn = (path, quote) => {
    const q = cleanQuote(quote);
    if (nonSpaceLen(q) < 8 || !path) return null;
    const t = fileText(path);
    if (t === null || t === undefined) return null;
    const lines = t.split('\n');
    let flat = '';
    const starts = [];
    for (const l of lines) {
      starts.push(flat.length);
      flat += `${collapse(l)} `;
    }
    let idx = flat.indexOf(q);
    if (idx < 0) {
      const raw = str(quote).split('\n');
      if (raw.some((l) => /^\s*-/.test(l))) return null;
      const unsigned = cleanQuote(raw.map((l) => l.replace(/^\s*\+ /, '')).join(' '));
      if (nonSpaceLen(unsigned) < 8) return null;
      idx = flat.indexOf(unsigned);
      if (idx < 0) return null;
    }
    let line = 1;
    for (let i = 0; i < starts.length; i += 1) if (starts[i] <= idx) line = i + 1;
    return { line, quote: q };
  };

  const outputIn = (output) => {
    const o = collapse(output);
    return nonSpaceLen(o) >= 8 && tails.some((t) => t.includes(o));
  };

  // A line of the quote (number and diff sign cut) that is in the file now and was not in it before the card.
  const newLineIn = (path, quote, before) => {
    const b = before(path);
    if (b === undefined) return false;
    const now = fileText(path);
    if (typeof now !== 'string') return false;
    const had = new Set(typeof b === 'string' ? b.split('\n').map(collapse) : []);
    const has = new Set(now.split('\n').map(collapse));
    return str(quote).split('\n')
      .map((l) => collapse(l.replace(/^\s*\d+(?:[:|]\s|\s{2})/, '').replace(/^\s*[+-] /, '')))
      .some((l) => l && has.has(l) && !had.has(l));
  };

  // A removal: a line of the quote (number and the diff sign "- " cut) that was in the file before the card and is not in it now.
  // A file that is gone now has no text: every line of it counts as removed; a file that could not be read proves nothing.
  const removedLineIn = (path, quote, before) => {
    const b = before(path);
    if (typeof b !== 'string') return false;
    const now = fileText(path);
    if (typeof now !== 'string' && unread.has(path)) return false;
    const had = new Set(b.split('\n').map(collapse));
    const has = new Set(typeof now === 'string' ? now.split('\n').map(collapse) : []);
    return str(quote).split('\n')
      .map((l) => collapse(l.replace(/^\s*\d+(?:[:|]\s|\s{2})/, '').replace(/^\s*- ?/, '')))
      .some((l) => nonSpaceLen(l) >= 8 && had.has(l) && !has.has(l));
  };

  const wholeIn = (path) => shownList.some((s) => normPath(s.path) === path && s.whole === true);

  return { quoteIn, outputIn, newLineIn, removedLineIn, wholeIn };
}

// Each item gets proven and evidence. A fail without proof becomes unclear.
// A PASS when the card changed files counts only with a quote from a changed file that has a line new to the card.
function verifyProof(items, opts = {}) {
  const pr = prover(opts);
  const before = typeof opts.before === 'function' ? opts.before : null;
  const shownPaths = (Array.isArray(opts.shown) ? opts.shown.filter(isObj) : []).map((s) => normPath(s.path));
  const changedSet = new Set([...(Array.isArray(opts.changed) ? opts.changed : []), ...(Array.isArray(opts.changedNow) ? opts.changedNow : [])]
    .map(normPath).filter(Boolean));
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (!isObj(raw)) continue;
    const it = { ...raw };
    let file = normPath(it.file);
    // no file named: the quote is looked for in every shown file
    if (!file) file = shownPaths.find((p) => p && pr.quoteIn(p, it.quote)) || '';
    it.file = file;
    const q = pr.quoteIn(file, it.quote);
    const outOk = pr.outputIn(it.output);
    const hasNoQuote = cleanQuote(it.quote) === '';
    const missingOk = it.status === 'fail' && it.missing === true && !!file && pr.wholeIn(file) && hasNoQuote;
    if (q) it.line = q.line;

    let proven = false;
    if (it.status === 'fail') {
      proven = !!q || outOk || missingOk;
      if (!proven) {
        it.status = 'unclear';
        it.note = it.note ? `${it.note}; не доказано` : 'не доказано';
      }
    } else if (it.status === 'pass') {
      if (before && changedSet.size > 0) {
        proven = changedSet.has(file) && ((!!q && pr.newLineIn(file, it.quote, before)) || pr.removedLineIn(file, it.quote, before));
      }
      else proven = !!q || outOk;
    }
    it.proven = proven;

    if (q) it.evidence = `${file}:${q.line} ${q.quote}`;
    else if (outOk) it.evidence = `output: ${collapse(it.output)}`;
    else if (missingOk && proven) it.evidence = 'missing in file';
    else it.evidence = str(it.note);
    out.push(it);
  }
  return out;
}

// Verified reply for the card: items (proof checked, repeat rules applied) and sideEffects.
function judge({ reply, card, shown, checks, readFile, previous, changed, before, changedNow } = {}) {
  const cardItems = Array.isArray(card && card.items) ? card.items.filter(isObj) : [];
  const ns = cardItems.map((it) => it.n);
  const blank = (n) => ({ n, status: 'unclear', file: '', line: 0, quote: '', output: '', missing: false, note: '', proven: false, evidence: '' });

  const parsed = parseCheckerReply(reply);
  if (!parsed) return { items: ns.map(blank), sideEffects: [], error: 'unreadable' };

  const pr = prover({ shown, checks, readFile });
  const answers = new Map();
  for (const it of verifyProof(parsed.items, { shown, checks, readFile, before, changed, changedNow })) {
    if (!answers.has(it.n)) answers.set(it.n, it);
  }

  const repeat = Array.isArray(previous);
  const prev = new Map();
  if (repeat) for (const p of previous) if (isObj(p) && !prev.has(p.n)) prev.set(p.n, p);
  const changedSet = new Set(Array.isArray(changed) ? changed.map(normPath) : []);

  const items = ns.map((n) => {
    const fresh = answers.get(n);
    if (!repeat) return fresh || blank(n);
    const old = prev.get(n);
    if (old && old.status === 'fail') {
      // The file changed: the new answer decides (none -> unclear).
      if (changedSet.has(normPath(old.file))) return fresh || blank(n);
      // The file did not change: the proven fail stays, unless a proven pass comes.
      if (fresh && fresh.status === 'pass' && fresh.proven === true) return fresh;
      return { ...old, status: 'fail', proven: true };
    }
    if (!fresh) return old ? { ...old } : blank(n);
    if (fresh.status === 'fail' && !changedSet.has(normPath(fresh.file))) return old ? { ...old } : blank(n);
    return fresh;
  });

  const sideEffects = [];
  for (const b of parsed.broken) {
    const file = normPath(b.file);
    if (repeat && !changedSet.has(file)) continue;
    const q = pr.quoteIn(file, b.quote);
    if (!q) continue;
    sideEffects.push(`${file}:${q.line} ${b.note}`.trim());
  }

  return { items, sideEffects, error: null };
}

module.exports = { CHECKER_SYSTEM, checkerInput, parseCheckerReply, verifyProof, judge };
