'use strict';
// two tables that count the same thing per day, and the day from which they differ.
// Pure code: no reads, no model calls. columnDays comes from datarules.js (passed in: no require cycle).

const DAY_MS = 86400000;
// rows that are totals are not days
const TOTAL_RE = /^(итого|всего|всього|разом|total|totals|subtotal|grand total|итог|підсумок)(\s+(за|for)\s.*)?\s*:?$/i;
// headers that are ids, years, ports, codes and so on: not counts
const HEADER_EXCL_RE = /(^|[^\p{L}])(id|uid|year|port|zip|phone)($|[^\p{L}])|_id$|№|номер|код|год|рік|телефон|порт/iu;
const CAMEL_ID_RE = /[a-z]Id$/;
// 1,000 or 12,345,000 and 1.000 or 12.345.000: thousands or a decimal separator, cannot tell
const AMBIG_RE = /^\d{1,3}(,\d{3})+$|^\d{1,3}(\.\d{3})+$/; // one separator kind only, no mixing
const INT_RE = /^\d+(?:[.,]\d+)?$/;
const SPACE_RE = /[\s\u00a0\u202f]/g;
const MAX_COUNT_COLS = 8;
const EVENT_ROWS_PER_DAY = 1.2;
const MAX_PAIR_DAYS = 1000;
const MIN_PAIR_DAYS = 14;
const MAX_FACTS = 3;
const MEAN_MAX = 100000;
// the thresholds from the spec, as logs
const LN_125 = Math.log(1.25);
const LN_08 = Math.log(0.8);
const LN_12 = Math.log(1.2);
const LN_13 = Math.log(1.3);
const RATIO_MIN = 1.4;

/** Integer value of a cell: 'amb' for 1,000 style, a number for a non-negative integer, null otherwise. */
function cellInt(v) {
  const s = v.replace(SPACE_RE, '');
  if (AMBIG_RE.test(s)) return 'amb';
  if (!INT_RE.test(s)) return null;
  const n = Number(s.replace(',', '.'));
  return Number.isInteger(n) ? n : null;
}

function median(arr) {
  const s = arr.slice().sort((p, q) => p - q);
  const m = s.length;
  return m % 2 ? s[(m - 1) / 2] : (s[m / 2 - 1] + s[m / 2]) / 2;
}

/** A count column: the rules from the spec. Returns { name, j } or null. */
function countColumn(name, rows, j) {
  if (HEADER_EXCL_RE.test(name) || CAMEL_ID_RE.test(name)) return null;
  let nonEmpty = 0;
  let ok = 0;
  let sum = 0;
  const vals = []; // parsed values in row order
  for (const r of rows) {
    const c = (r[j] ?? '').trim();
    if (c === '') continue;
    nonEmpty += 1;
    const v = cellInt(c);
    if (v === 'amb') return null;
    if (v === null) continue;
    ok += 1;
    sum += v;
    vals.push(v);
  }
  if (!nonEmpty || 10 * ok < 9 * nonEmpty) return null;
  if (sum / ok > MEAN_MAX) return null;
  if (new Set(vals).size < 2) return null; // constant
  let increasing = true; // row numbers: every value bigger than the one before
  for (let i = 1; i < vals.length; i += 1) {
    if (vals[i] <= vals[i - 1]) { increasing = false; break; }
  }
  if (increasing) return null;
  return { name, j };
}

/** Daily series of one table: [{ rel, name, map: day -> value, days: sorted days }]. */
function tableSeries(t, columnDays) {
  const rows = (Array.isArray(t.data) ? t.data : [])
    .map((r) => r.map((v) => String(v ?? '').trim()))
    .filter((r) => !r.some((c) => TOTAL_RE.test(c)));
  const n = rows.length;
  if (!n) return [];
  const width = t.header.length;
  // the date column: the first one with days for at least 90% of the rows
  const dateLike = new Array(width).fill(false);
  let dateDays = null;
  for (let j = 0; j < width; j += 1) {
    const days = columnDays(rows.map((r) => r[j] ?? ''));
    if (!days) continue;
    let withDay = 0;
    for (const d of days) if (d !== null) withDay += 1;
    if (10 * withDay < 9 * n) continue;
    dateLike[j] = true;
    if (dateDays === null) dateDays = days;
  }
  if (dateDays === null) return [];
  const rowsWithDay = [];
  for (let i = 0; i < n; i += 1) if (dateDays[i] !== null) rowsWithDay.push(i);
  // count columns
  const counts = [];
  for (let j = 0; j < width && counts.length < MAX_COUNT_COLS; j += 1) {
    if (dateLike[j]) continue;
    const c = countColumn(String(t.header[j] ?? '').trim(), rows, j);
    if (c) counts.push(c);
  }
  const out = [];
  const finish = (name, map) => {
    if (!map.size) return;
    const days = [...map.keys()].sort((p, q) => p - q);
    out.push({ rel: t.rel, name, map, days });
  };
  for (const c of counts) {
    // day value = sum of the parsed cells of that day; a day with no parsed cell has no value
    const map = new Map();
    for (const i of rowsWithDay) {
      const cell = rows[i][c.j] ?? '';
      if (cell === '') continue;
      const v = cellInt(cell);
      if (typeof v !== 'number') continue;
      const d = dateDays[i];
      map.set(d, (map.get(d) ?? 0) + v);
    }
    finish(c.name, map);
  }
  if (!counts.length && rowsWithDay.length) {
    // event table: rows per day
    const map = new Map();
    for (const i of rowsWithDay) {
      const d = dateDays[i];
      map.set(d, (map.get(d) ?? 0) + 1);
    }
    if (rowsWithDay.length > EVENT_ROWS_PER_DAY * map.size) finish('rows', map);
  }
  return out;
}

const isoDay = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** The break in one pair of series, or null. p and q are series of different tables. */
function pairFact(p, q) {
  const days = [];
  const aAll = [];
  const bAll = [];
  for (const d of p.days) {
    const b = q.map.get(d);
    if (b === undefined) continue;
    days.push(d);
    aAll.push(p.map.get(d));
    bAll.push(b);
  }
  const start = Math.max(0, days.length - MAX_PAIR_DAYS); // keep the last 1000 common days
  const dd = days.slice(start);
  const av = aAll.slice(start);
  const bv = bAll.slice(start);
  const n = dd.length;
  if (n < MIN_PAIR_DAYS) return null;
  const x = av.map((a, i) => {
    const v = Math.log((a + 0.5) / (bv[i] + 0.5));
    return Math.min(2, Math.max(-2, v));
  });
  // quick reject: the first 5 days already agree
  if (Math.abs(median(x.slice(0, 5))) > LN_125) return null;
  // prefix sums of x and x*x
  const P = new Array(n + 1).fill(0);
  const Q = new Array(n + 1).fill(0);
  const SA = new Array(n + 1).fill(0);
  const SB = new Array(n + 1).fill(0);
  for (let i = 0; i < n; i += 1) {
    P[i + 1] = P[i] + x[i];
    Q[i + 1] = Q[i] + x[i] * x[i];
    SA[i + 1] = SA[i] + av[i];
    SB[i + 1] = SB[i] + bv[i];
  }
  // the cut: smallest sum of squared deviations on both sides
  let bestK = -1;
  let bestSse = Infinity;
  for (let k = 5; k <= n - 5; k += 1) {
    const m = n - k;
    const sseB = Q[k] - (P[k] * P[k]) / k;
    const sseA = (Q[n] - Q[k]) - ((P[n] - P[k]) * (P[n] - P[k])) / m;
    const sse = sseB + sseA;
    if (sse < bestSse) { bestSse = sse; bestK = k; }
  }
  if (bestK < 0) return null;
  const k = bestK;
  const xb = x.slice(0, k);
  const medB = median(xb);
  // a) the level before the cut is about equal
  if (medB < LN_08 || medB > LN_125) return null;
  // b) most days before are within 1.25, or differ by one: with 2-4 events a day one late event is no difference
  let within = 0;
  xb.forEach((v, i) => { if (Math.abs(v) <= LN_125 || Math.abs(av[i] - bv[i]) <= 1) within += 1; });
  if (5 * within < 4 * k) return null;
  // c) the ratio of the sums changes a lot
  const sAb = SA[k];
  const sBb = SB[k];
  const sAa = SA[n] - SA[k];
  const sBa = SB[n] - SB[k];
  if (!(sAb > 0 && sBb > 0 && sAa > 0 && sBa > 0)) return null;
  const rb = sAb / sBb;
  const ra = sAa / sBa;
  const ratio = Math.max(ra / rb, rb / ra);
  if (!(ratio >= RATIO_MIN)) return null;
  // d) after the cut the days are on the new side
  const s = ra > rb ? 1 : -1;
  let beyond = 0;
  for (let i = k; i < n; i += 1) if (s * (x[i] - medB) > LN_12) beyond += 1;
  if (5 * beyond < 4 * (n - k)) return null;
  // e) a step, not a slow trend
  const jump = s * (median(x.slice(k, k + 5)) - median(x.slice(k - 5, k)));
  if (!(jump >= LN_13)) return null;
  return {
    fileA: p.rel, colA: p.name, fileB: q.rel, colB: q.name, date: isoDay(dd[k]),
    a1: sAb, b1: sBb, a2: sAa, b2: sBa, ratio,
  };
}

/** At most 3 facts; each series is used in at most one. Input: tables (rel, header, data), columnDays. */
function twoSources(tables, columnDays) {
  const series = [];
  for (const t of Array.isArray(tables) ? tables : []) {
    for (const s of tableSeries(t, columnDays)) series.push(s);
  }
  const cands = [];
  for (let i = 0; i < series.length; i += 1) {
    for (let j = i + 1; j < series.length; j += 1) {
      if (series[i].rel === series[j].rel) continue; // only different tables
      const f = pairFact(series[i], series[j]);
      if (f) cands.push({ f, i, j });
    }
  }
  cands.sort((p, q) => q.f.ratio - p.f.ratio);
  const used = new Set();
  const out = [];
  for (const c of cands) {
    if (out.length >= MAX_FACTS) break;
    if (used.has(c.i) || used.has(c.j)) continue;
    used.add(c.i);
    used.add(c.j);
    const { ratio, ...fact } = c.f;
    out.push(fact);
  }
  return out;
}

module.exports = { twoSources };
