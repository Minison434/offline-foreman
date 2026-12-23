// two tables that count the same thing per day, and the day from which they differ.
// The expected sums are computed here, not by the module.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { twoSources } = require('../src/main/twosources');
const { createDataRules, readTable, columnDays, RULES_PREFIX } = require('../src/main/datarules');

const DAY = 86400000;
const D0 = Date.UTC(2026, 2, 1); // 2026-03-01
const pad2 = (n) => String(n).padStart(2, '0');
const iso = (i) => new Date(D0 + i * DAY).toISOString().slice(0, 10);
const dmy = (i) => {
  const d = new Date(D0 + i * DAY);
  return `${pad2(d.getUTCDate())}.${pad2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
};
const GOAL = 'Look at the data and tell me: shall we switch off the reminder letters?';

/** Table object as readTable makes it: { rel, header, data } with trimmed strings. */
const table = (rel, header, rows) => ({ rel, header, data: rows.map((r) => r.map((v) => String(v))) });
const sum = (arr) => arr.reduce((p, q) => p + q, 0);

/** Deterministic noise in [-1, 1) for index i and salt k. */
const noise = (i, k) => ((((i + 1) * (37 + k * 11)) % 101) / 50) - 1;

/** Two tables, daily counts: A, and B = A with ±6% noise before the break, about A/2 from the break on. */
function stepPair({ n = 40, brk = 20 } = {}) {
  const A = [];
  const B = [];
  for (let i = 0; i < n; i += 1) {
    const a = Math.round(300 + 50 * (noise(i, 0) + 1));
    A.push(a);
    B.push(i < brk
      ? Math.round(a * (1 + 0.06 * noise(i, 1)))
      : Math.round(a * 0.5 * (1 + 0.06 * noise(i, 2))));
  }
  return { A, B };
}

/** A project folder with the files, for createDataRules. */
function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'twosources-proj-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

test('exact break date and exact sums on a noisy pair of tables with different delimiters and date formats', () => {
  const { A, B } = stepPair();
  // orders.csv: ';' and DD.MM.YYYY; shipments.csv: ',' and ISO dates
  const ordersText = `date;orders\n${A.map((a, i) => `${dmy(i)};${a}`).join('\n')}\n`;
  const shipText = `day,shipped\n${B.map((b, i) => `${iso(i)},${b}`).join('\n')}\n`;
  const root = project({ 'orders.csv': ordersText, 'shipments.csv': shipText });
  const t1 = readTable(path.join(root, 'orders.csv'), 'orders.csv');
  const t2 = readTable(path.join(root, 'shipments.csv'), 'shipments.csv');
  const facts = twoSources([t1, t2], columnDays);
  assert.strictEqual(facts.length, 1, JSON.stringify(facts));
  const brk = 20;
  assert.deepStrictEqual(facts[0], {
    fileA: 'orders.csv',
    colA: 'orders',
    fileB: 'shipments.csv',
    colB: 'shipped',
    date: iso(brk),
    a1: sum(A.slice(0, brk)),
    b1: sum(B.slice(0, brk)),
    a2: sum(A.slice(brk)),
    b2: sum(B.slice(brk)),
  });
});

test('a total row does not spoil the sums', () => {
  const { A, B } = stepPair();
  const ordersRows = A.map((a, i) => `${dmy(i)};${a}`);
  ordersRows.splice(5, 0, 'Итого;99999'); // total row in the middle
  ordersRows.push('Итого за месяц;88888'); // and at the end
  const root = project({
    'orders.csv': `date;orders\n${ordersRows.join('\n')}\n`,
    'shipments.csv': `day,shipped\n${B.map((b, i) => `${iso(i)},${b}`).join('\n')}\n`,
  });
  const facts = twoSources([
    readTable(path.join(root, 'orders.csv'), 'orders.csv'),
    readTable(path.join(root, 'shipments.csv'), 'shipments.csv'),
  ], columnDays);
  assert.strictEqual(facts.length, 1, JSON.stringify(facts));
  assert.strictEqual(facts[0].date, iso(20));
  assert.strictEqual(facts[0].a1, sum(A.slice(0, 20)));
  assert.strictEqual(facts[0].a2, sum(A.slice(20)));
  assert.strictEqual(facts[0].b1, sum(B.slice(0, 20)));
  assert.strictEqual(facts[0].b2, sum(B.slice(20)));
});

test('an event table (one row per event) against a daily table gives a fact with rows per day', () => {
  const n = 40;
  const events = []; // one row per event, 1..3 per day, 2 on average
  const daily = [];
  const ev = [];
  for (let i = 0; i < n; i += 1) {
    const e = 1 + ((i * 7) % 3);
    for (let k = 0; k < e; k += 1) ev.push([iso(i), `customer${i}_${k}`]);
    events.push(e);
    daily.push(i < 20 ? e : 2 * e);
  }
  const eventsTable = table('events.csv', ['date', 'customer'], ev);
  const dailyTable = table('daily.csv', ['date', 'orders'], daily.map((v, i) => [iso(i), v]));
  const facts = twoSources([eventsTable, dailyTable], columnDays);
  assert.strictEqual(facts.length, 1, JSON.stringify(facts));
  assert.deepStrictEqual(facts[0], {
    fileA: 'events.csv',
    colA: 'rows',
    fileB: 'daily.csv',
    colB: 'orders',
    date: iso(20),
    a1: sum(events.slice(0, 20)),
    b1: sum(daily.slice(0, 20)),
    a2: sum(events.slice(20)),
    b2: sum(daily.slice(20)),
  });
});

test('series that agree the whole period give nothing', () => {
  const A = [];
  const B = [];
  for (let i = 0; i < 60; i += 1) {
    const a = Math.round(200 + 80 * (noise(i, 3) + 1));
    A.push(a);
    B.push(Math.round(a * (1 + 0.05 * noise(i, 4))));
  }
  const facts = twoSources([
    table('a.csv', ['date', 'n'], A.map((v, i) => [iso(i), v])),
    table('b.csv', ['date', 'n'], B.map((v, i) => [iso(i), v])),
  ], columnDays);
  assert.deepStrictEqual(facts, []);
});

test('series that differ 2x the whole period give nothing', () => {
  const A = [];
  const B = [];
  for (let i = 0; i < 60; i += 1) {
    const a = Math.round(200 + 80 * (noise(i, 5) + 1));
    A.push(a);
    B.push(2 * a);
  }
  const facts = twoSources([
    table('a.csv', ['date', 'n'], A.map((v, i) => [iso(i), v])),
    table('b.csv', ['date', 'n'], B.map((v, i) => [iso(i), v])),
  ], columnDays);
  assert.deepStrictEqual(facts, []);
});

test('one table gives nothing', () => {
  const { A, B } = stepPair();
  const one = table('both.csv', ['date', 'orders', 'shipped'], A.map((a, i) => [iso(i), a, B[i]]));
  assert.deepStrictEqual(twoSources([one], columnDays), []);
});

/** Seeded generator (mulberry32): the same numbers on every run. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('200 random pairs of series that do not break: at most 2 false facts', () => {
  let falseFacts = 0;
  for (let p = 0; p < 200; p += 1) {
    const r = rng(1000 + p);
    const level = 5 + r() * 495;
    const days = 30 + Math.floor(r() * 171);
    const wide = r() < 0.5; // noise: up to ±30% or small 5%
    const amp = wide ? 0.3 : 0.05;
    // a linear trend over the whole period, from -50% to +100% for each table
    const gA = -0.5 + r() * 1.5;
    const gB = -0.5 + r() * 1.5;
    const A = [];
    const B = [];
    for (let i = 0; i < days; i += 1) {
      const weekend = (i % 7) >= 5 ? 0.7 : 1; // common weekend dip
      const t = days > 1 ? i / (days - 1) : 0;
      const na = 1 + amp * (2 * r() - 1);
      const nb = 1 + amp * (2 * r() - 1);
      A.push(Math.max(0, Math.round(level * (1 + gA * t) * weekend * na)));
      B.push(Math.max(0, Math.round(level * (1 + gB * t) * weekend * nb)));
    }
    const facts = twoSources([
      table('a.csv', ['date', 'n'], A.map((v, i) => [iso(i), v])),
      table('b.csv', ['date', 'n'], B.map((v, i) => [iso(i), v])),
    ], columnDays);
    falseFacts += facts.length;
  }
  console.log(`false facts: ${falseFacts} of 200`);
  assert.ok(falseFacts <= 2, `false facts ${falseFacts}`);
});

test('a column of dot-thousands values (300.000 style) is ambiguous, so it is no count column: no fact', () => {
  const { A, B } = stepPair();
  // orders.csv: the count column uses dots as thousands separators (300.000 = 300 or 300000)
  const ordersText = `date;orders\n${A.map((a, i) => `${dmy(i)};${a}.000`).join('\n')}\n`;
  const shipText = `date;shipped\n${B.map((b, i) => `${iso(i)};${b}`).join('\n')}\n`;
  const root = project({ 'orders.csv': ordersText, 'shipments.csv': shipText });
  const t1 = readTable(path.join(root, 'orders.csv'), 'orders.csv');
  const t2 = readTable(path.join(root, 'shipments.csv'), 'shipments.csv');
  assert.deepStrictEqual(twoSources([t1, t2], columnDays), []);
});

/** Seeded pairs with one injected break in A (A * factor from day b on). Returns counts of the outcomes. */
function detectionRun(factor, seedBase) {
  const out = { exact: 0, otherDate: 0, nothing: 0, several: 0 };
  for (let p = 0; p < 100; p += 1) {
    const r = rng(seedBase + p);
    const level = 20 + r() * 480;
    const days = 40 + Math.floor(r() * 161);
    const g = -0.5 + r() * 1.5; // common linear trend for both tables
    const brk = 10 + Math.floor(r() * (days - 20)); // at least 10 days from both ends
    const A = [];
    const B = [];
    for (let i = 0; i < days; i += 1) {
      const weekend = (i % 7) >= 5 ? 0.7 : 1; // common weekend dip
      const t = i / (days - 1);
      const na = 1 + 0.1 * (2 * r() - 1); // independent noise up to ±10%
      const nb = 1 + 0.1 * (2 * r() - 1);
      const k = i >= brk ? factor : 1;
      A.push(Math.max(0, Math.round(level * (1 + g * t) * weekend * na * k)));
      B.push(Math.max(0, Math.round(level * (1 + g * t) * weekend * nb)));
    }
    const facts = twoSources([
      table('a.csv', ['date', 'n'], A.map((v, i) => [iso(i), v])),
      table('b.csv', ['date', 'n'], B.map((v, i) => [iso(i), v])),
    ], columnDays);
    if (facts.length === 0) out.nothing += 1;
    else if (facts.length > 1) out.several += 1;
    else if (facts[0].date === iso(brk)) out.exact += 1;
    else out.otherDate += 1;
  }
  return out;
}

test('detection of an injected break: factor 2 finds the exact date in at least 80 of 100 pairs', () => {
  const r2 = detectionRun(2, 5000);
  console.log(`factor 2: exact date ${r2.exact}, other date ${r2.otherDate}, nothing ${r2.nothing}, several ${r2.several} (of 100)`);
  const r15 = detectionRun(1.5, 7000);
  console.log(`factor 1.5: exact date ${r15.exact}, other date ${r15.otherDate}, nothing ${r15.nothing}, several ${r15.several} (of 100)`);
  assert.ok(r2.exact >= 80, `exact ${r2.exact} of 100`);
});

test('the rules message has the two-source line and the warning, and stays at most 2600 characters', () => {
  const { A, B } = stepPair();
  const root = project({
    'orders.csv': `date;orders\n${A.map((a, i) => `${dmy(i)};${a}`).join('\n')}\n`,
    'shipments.csv': `day,shipped\n${B.map((b, i) => `${iso(i)},${b}`).join('\n')}\n`,
  });
  const text = createDataRules({ root: () => root, taskText: () => GOAL, priorFiles: [] }).rules();
  assert.ok(text.startsWith(RULES_PREFIX));
  assert.ok(text.length <= 2600, `length ${text.length}`);
  assert.match(text, /orders\.csv: column orders and shipments\.csv: column shipped count about the same per day until 2026-03-21 \(sums \d+ and \d+\); from 2026-03-21 they differ \(sums \d+ and \d+\)\./);
  assert.match(text, /One of them may be counting wrongly from that day; find out which before you use its numbers/);
});

test('two tables of 20000 rows each: createDataRules and rules() take under 1 second of CPU', () => {
  const lines1 = ['date,amount'];
  const lines2 = ['day,amount'];
  for (let i = 0; i < 20000; i += 1) {
    lines1.push(`${dmy(i % 600)},${1 + ((i * 7) % 50)}`);
    lines2.push(`${iso((i * 3) % 600)},${1 + ((i * 11) % 50)}`);
  }
  const root = project({ 'a.csv': `${lines1.join('\n')}\n`, 'b.csv': `${lines2.join('\n')}\n` });
  const c0 = process.cpuUsage(); // CPU time, not the clock
  const text = createDataRules({ root: () => root, taskText: () => GOAL, priorFiles: [] }).rules();
  const cpu = process.cpuUsage(c0);
  const ms = (cpu.user + cpu.system) / 1000;
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.ok(text.startsWith(RULES_PREFIX));
});

test('a few events a day: the break is found, independent small counts and common ones give no false facts', () => {
  const facts = (A, B) => twoSources([
    table('a.csv', ['date', 'n'], A.map((v, i) => [iso(i), v])), table('b.csv', ['date', 'n'], B.map((v, i) => [iso(i), v])),
  ], columnDays);
  // each event is counted twice from day 12 on; some days the second system gets one event late
  const b = [2, 3, 2, 2, 3, 3, 3, 1, 2, 4, 4, 2, 2, 2, 1, 2, 3, 1, 2, 3, 1, 2, 3, 2, 1, 2, 2, 1];
  const a = [2, 3, 1, 2, 3, 2, 3, 1, 2, 4, 3, 2, 4, 4, 2, 4, 6, 2, 4, 4, 2, 4, 6, 4, 2, 4, 2, 2];
  assert.deepStrictEqual(facts(a, b).map((f) => [f.date, f.a1, f.b1, f.a2, f.b2]), [[iso(12), 28, 31, 56, 30]]);
  let independent = 0;
  let common = 0;
  for (let p = 0; p < 300; p += 1) {
    const r = rng(9000 + p);
    const n = 28 + Math.floor(r() * 60);
    const mean = 1 + r() * 5;
    const poisson = () => { let k = 0; let q = r(); while (q > Math.exp(-mean)) { k += 1; q *= r(); } return k; };
    const A = Array.from({ length: n }, poisson);
    independent += facts(A, Array.from({ length: n }, poisson)).length;
    common += facts(A, A.map((v) => Math.max(0, v + (r() < 0.2 ? -1 : r() < 0.2 ? 1 : 0)))).length;
  }
  console.log(`small counts, false facts of 300: independent ${independent}, common ${common}`);
  assert.ok(independent <= 3 && common <= 3, `independent ${independent}, common ${common}`);
});
