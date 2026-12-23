const test = require('node:test');
const assert = require('node:assert');
const { SPEC_SCHEMA, SPEC_SYSTEM, specContext, namedFiles, parseSpec, quoteInText, filterSpec } = require('../src/main/spec');

const TASK = 'The function parse must throw RangeError when the input is empty.\nKeep the output format as JSON.';

test('quoteInText: case, line breaks, quote marks and apostrophes do not matter', () => {
  assert.strictEqual(quoteInText('THE FUNCTION PARSE', TASK), true);
  assert.strictEqual(quoteInText('must throw RangeError\nwhen the input', TASK), true);
  assert.strictEqual(quoteInText('must throw   RangeError when', TASK), true);
  const t = 'Name the “default” value and the user’s file.';
  assert.strictEqual(quoteInText('name the "default" value', t), true);
  assert.strictEqual(quoteInText('the user\'s file', t), true);
  assert.strictEqual(quoteInText('«default» value', t), true);
});

test('quoteInText: a quote shorter than 8 characters is rejected, an invented one too', () => {
  assert.strictEqual(quoteInText('parse', TASK), false);
  assert.strictEqual(quoteInText('the function must explode', TASK), false);
  assert.strictEqual(quoteInText('', TASK), false);
});

test('filterSpec: a quote not in the text is dropped', () => {
  const r = filterSpec({ requirements: [{ quote: 'the function must explode', kind: 'behaviour', test: 'x', limit: null }], taskText: TASK, max: 10 });
  assert.deepStrictEqual(r.kept, []);
  assert.strictEqual(r.dropped.quote, 1);
});

test('filterSpec: behaviour/preserve without a test become other, dropped.empty counts them', () => {
  const r = filterSpec({
    requirements: [
      { quote: 'must throw RangeError', kind: 'behaviour', test: '   ', limit: null },
      { quote: 'Keep the output format', kind: 'preserve', test: '', limit: null },
    ],
    taskText: TASK,
    max: 10,
  });
  assert.strictEqual(r.dropped.empty, 2);
  assert.deepStrictEqual(r.kept.map((x) => x.kind), ['other', 'other']);
  assert.deepStrictEqual(r.kept[0].test, '');
  assert.strictEqual(r.kept[0].limit, null);
});

test('filterSpec: a limit kind without a valid limit becomes other, a valid one stays', () => {
  const text = 'The file src/parse.js must stay under 200 lines of code.';
  const bad = [
    { quote: 'under 200 lines of code', kind: 'limit', test: '', limit: null },
    { quote: 'under 200 lines of code', kind: 'limit', test: '', limit: { path: '', metric: 'codeLines', max: 200 } },
    { quote: 'under 200 lines of code', kind: 'limit', test: '', limit: { path: 'src/parse.js', metric: 'tokens', max: 200 } },
    { quote: 'under 200 lines of code', kind: 'limit', test: '', limit: { path: 'src/parse.js', metric: 'bytes', max: 0 } },
  ];
  for (const req of bad) {
    const r = filterSpec({ requirements: [req], taskText: text, max: 10 });
    assert.strictEqual(r.dropped.empty, 1);
    assert.strictEqual(r.kept[0].kind, 'other');
  }
  const good = filterSpec({
    requirements: [{ quote: 'under 200 lines of code', kind: 'limit', test: '', limit: { path: 'src/parse.js', metric: 'codeLines', max: 200 } }],
    taskText: text,
    max: 10,
  });
  assert.strictEqual(good.dropped.empty, 0);
  assert.strictEqual(good.kept[0].kind, 'limit');
  assert.deepStrictEqual(good.kept[0].limit, { path: 'src/parse.js', metric: 'codeLines', max: 200 });
});

test('filterSpec: duplicates by normalized quote are dropped, the first stays', () => {
  const r = filterSpec({
    requirements: [
      { quote: 'must throw RangeError', kind: 'behaviour', test: 'a', limit: null },
      { quote: 'MUST THROW   RangeError', kind: 'behaviour', test: 'b', limit: null },
    ],
    taskText: TASK,
    max: 10,
  });
  assert.strictEqual(r.dropped.dup, 1);
  assert.strictEqual(r.kept.length, 1);
  assert.strictEqual(r.kept[0].test, 'a');
});

test('filterSpec: testable kinds are capped by max, other is not', () => {
  const reqs = [
    { quote: 'must throw RangeError', kind: 'behaviour', test: 'a', limit: null },
    { quote: 'Keep the output format', kind: 'preserve', test: 'b', limit: null },
    { quote: 'Keep the output format as JSON', kind: 'other', test: '', limit: null },
    { quote: 'the function parse must', kind: 'behaviour', test: 'c', limit: null },
  ];
  const r = filterSpec({ requirements: reqs, taskText: TASK, max: 1 });
  assert.strictEqual(r.dropped.over, 2);
  assert.deepStrictEqual(r.kept.map((x) => x.kind), ['behaviour', 'other', 'other', 'other']);
});

test('filterSpec: an item over the cap stays in kept as other with reason over', () => {
  const reqs = [
    { quote: 'must throw RangeError', kind: 'behaviour', test: 'a()', limit: null },
    { quote: 'the function parse must', kind: 'behaviour', test: 'c()', limit: null },
  ];
  const r = filterSpec({ requirements: reqs, taskText: TASK, max: 1 });
  assert.strictEqual(r.dropped.over, 1);
  assert.deepStrictEqual(r.kept.map((x) => [x.quote, x.kind, x.reason, x.test, x.limit]), [
    ['must throw RangeError', 'behaviour', undefined, 'a()', null],
    ['the function parse must', 'other', 'over', '', null],
  ]);
  assert.strictEqual(r.droppedItems.length, 1);
  assert.strictEqual(r.droppedItems[0].why, 'over');
});

test('parseSpec: clean JSON is read without repair', () => {
  const text = JSON.stringify({ requirements: [{ quote: 'must throw RangeError', kind: 'behaviour', test: 'x()', limit: null }] });
  const r = parseSpec(text);
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.repaired, false);
  assert.deepStrictEqual(r.requirements, [{ quote: 'must throw RangeError', kind: 'behaviour', test: 'x()', limit: null }]);
});

test('parseSpec: a ```json fence is removed and counts as a repair', () => {
  const text = '```json\n{"requirements":[{"quote":"must throw RangeError","kind":"behaviour","test":"t"}]}\n```';
  const r = parseSpec(text);
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.repaired, true);
  assert.strictEqual(r.requirements.length, 1);
  assert.strictEqual(r.requirements[0].test, 't');
  assert.strictEqual(r.requirements[0].limit, null);
});

test('parseSpec: a cut answer keeps the complete requirements', () => {
  const full = '{"requirements":[{"quote":"must throw RangeError","kind":"behaviour","test":"one"},{"quote":"Keep the output format","kind":"preserve","test":"two"},{"quote":"the function parse must","kind":"beh';
  const r = parseSpec(full);
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.repaired, true);
  assert.deepStrictEqual(r.requirements.map((x) => x.test), ['one', 'two']);
});

test('parseSpec: items without quote or kind are dropped, bad kind dropped, bad limit becomes null', () => {
  const text = JSON.stringify({
    requirements: [
      { kind: 'behaviour', test: 'a' },
      { quote: 'q one here', test: 'b' },
      { quote: 'q two here', kind: 'strange', test: 'c' },
      { quote: 'q three here', kind: 'limit', limit: { path: 'a.js', metric: 'tokens', max: 3 } },
      { quote: '  q four here  ', kind: 'other' },
    ],
  });
  const r = parseSpec(text);
  assert.strictEqual(r.requirements.length, 2);
  assert.strictEqual(r.requirements[0].quote, 'q three here');
  assert.strictEqual(r.requirements[0].limit, null);
  assert.strictEqual(r.requirements[0].test, '');
  assert.strictEqual(r.requirements[1].quote, 'q four here');
});

test('parseSpec: garbage gives requirements [] and an error', () => {
  for (const text of ['', 'no json at all', '{"other": 1}', null]) {
    const r = parseSpec(text);
    assert.deepStrictEqual(r.requirements, []);
    assert.strictEqual(typeof r.error, 'string');
    assert.ok(r.error.length > 0);
  }
});

test('namedFiles: names from the text that exist in the project, unique, in text order, ./ and slashes normalized', () => {
  const text = 'Change src/parse.js and ./lib/util.mjs, then src\\parse.js again. Read package.json and ghost.js.';
  const all = ['./src/parse.js', 'lib/util.mjs', 'package.json', 'src/other.cjs'];
  assert.deepStrictEqual(namedFiles(text, all), ['./src/parse.js', 'lib/util.mjs', 'package.json']);
  assert.deepStrictEqual(namedFiles('nothing here', all), []);
});

test('specContext: sections, the example section is omitted when empty', () => {
  const ctx = specContext({ taskText: 'TASK BODY', tree: 'a.js\nb.js', files: [{ path: 'a.js', text: 'AAA' }], testExample: '' });
  assert.ok(ctx.startsWith('TASK:\nTASK BODY'));
  assert.ok(ctx.includes('PROJECT FILES:\na.js\nb.js'));
  assert.ok(ctx.includes('FILES NAMED IN THE TASK:\n--- a.js\nAAA'));
  assert.ok(!ctx.includes('HOW THE PROJECT'));
  const withEx = specContext({ taskText: 'T', tree: '', files: [], testExample: 'line1\nline2' });
  assert.ok(withEx.includes("HOW THE PROJECT'S TESTS LOAD MODULES (example):\nline1\nline2"));
});

test('specContext: at most 3 files, 6000 characters each, 12000 in all', () => {
  const big = 'x'.repeat(9000);
  const files = [1, 2, 3, 4].map((i) => ({ path: `f${i}.js`, text: big }));
  const ctx = specContext({ taskText: 'T', tree: '', files, testExample: '' });
  assert.ok(!ctx.includes('--- f4.js'));
  const body = ctx.slice(ctx.indexOf('FILES NAMED IN THE TASK:'));
  const texts = body.match(/x+/g) || [];
  const total = texts.reduce((n, s) => n + s.length, 0);
  assert.ok(texts.every((s) => s.length <= 6000));
  assert.ok(total <= 12000);
  assert.strictEqual(total, 12000);
});

test('specContext: the example is at most 40 lines', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `L${i}`).join('\n');
  const ctx = specContext({ taskText: 'T', tree: '', files: [], testExample: lines });
  assert.ok(ctx.includes('L39'));
  assert.ok(!ctx.includes('L40'));
});

test('SPEC_SCHEMA and SPEC_SYSTEM exist with the agreed shape', () => {
  assert.deepStrictEqual(SPEC_SCHEMA.required, ['requirements']);
  assert.deepStrictEqual(SPEC_SCHEMA.properties.requirements.items.required, ['quote', 'kind']);
  assert.ok(SPEC_SYSTEM.startsWith('You turn a task statement into checks.'));
  assert.ok(SPEC_SYSTEM.endsWith('Reply with JSON only.'));
});

test('normalizeRequirement: the quote is on one line and at most 300 characters; a blank quote is dropped', () => {
  const long = `must throw RangeError ${'x'.repeat(400)}`;
  const text = JSON.stringify({ requirements: [
    { quote: '  must throw\n   RangeError  when', kind: 'behaviour', test: 'x()', limit: null },
    { quote: long, kind: 'other', test: '', limit: null },
    { quote: ' \n  ', kind: 'other', test: '', limit: null },
  ] });
  const r = parseSpec(text);
  assert.strictEqual(r.requirements.length, 2);
  assert.strictEqual(r.requirements[0].quote, 'must throw RangeError when');
  assert.strictEqual(r.requirements[1].quote.length, 300);
  assert.strictEqual(r.requirements[1].quote, long.slice(0, 300).trim());
});

test('filterSpec: with a non-blank source the quote is checked only against it; a blank source means the task text', () => {
  const src = 'Keep the output format as JSON in the summary file.';
  const reqs = [
    { quote: 'Keep the output format', kind: 'preserve', test: 'a()', limit: null },
    { quote: 'must throw RangeError', kind: 'behaviour', test: 'b()', limit: null },
  ];
  const r = filterSpec({ requirements: reqs, taskText: TASK, source: src, max: 10 });
  assert.deepStrictEqual(r.kept.map((x) => x.quote), ['Keep the output format']);
  assert.strictEqual(r.dropped.quote, 1);
  const b = filterSpec({ requirements: reqs, taskText: TASK, source: '   ', max: 10 });
  assert.deepStrictEqual(b.kept.map((x) => x.quote), ['Keep the output format', 'must throw RangeError']);
  assert.strictEqual(b.dropped.quote, 0);
});

test('filterSpec: a limit on a path that is not in paths becomes other with reason limit-path; no paths means no path check', () => {
  const text = 'The file src/parse.js must stay under 200 lines of code.';
  const req = { quote: 'under 200 lines of code', kind: 'limit', test: '', limit: { path: 'src/other.js', metric: 'codeLines', max: 200 } };
  const r = filterSpec({ requirements: [req], taskText: text, max: 10, paths: ['src/parse.js'] });
  assert.strictEqual(r.dropped.limit, 1);
  assert.strictEqual(r.kept[0].kind, 'other');
  assert.strictEqual(r.kept[0].reason, 'limit-path');
  assert.strictEqual(r.kept[0].limit, null);
  const ok = filterSpec({ requirements: [{ ...req, limit: { ...req.limit, path: './src/parse.js' } }], taskText: text, max: 10, paths: ['src/parse.js'] });
  assert.strictEqual(ok.dropped.limit, 0);
  assert.strictEqual(ok.kept[0].kind, 'limit');
  const skip = filterSpec({ requirements: [req], taskText: text, max: 10 });
  assert.strictEqual(skip.dropped.limit, 0);
  assert.strictEqual(skip.kept[0].kind, 'limit');
});

test('filterSpec: a limit whose max is not a number of the text becomes other with reason limit-number', () => {
  const text = 'The file src/parse.js must stay under 200 lines of code.';
  const req = { quote: 'under 200 lines of code', kind: 'limit', test: '', limit: { path: 'src/parse.js', metric: 'codeLines', max: 150 } };
  const r = filterSpec({ requirements: [req], taskText: text, max: 10 });
  assert.strictEqual(r.dropped.limit, 1);
  assert.strictEqual(r.kept[0].kind, 'other');
  assert.strictEqual(r.kept[0].reason, 'limit-number');
  const t2 = 'Keep src/big.js under 10,000 lines of code.';
  const ok = filterSpec({ requirements: [{ quote: 'under 10,000 lines of code', kind: 'limit', test: '', limit: { path: 'src/big.js', metric: 'codeLines', max: 10000 } }], taskText: t2, max: 10 });
  assert.strictEqual(ok.dropped.limit, 0);
  assert.strictEqual(ok.kept[0].kind, 'limit');
  const fromSource = filterSpec({
    requirements: [{ quote: 'under 200 lines of code', kind: 'limit', test: '', limit: { path: 'src/parse.js', metric: 'codeLines', max: 200 } }],
    taskText: 'Limit the file to a size.',
    source: 'under 200 lines of code',
    max: 10,
  });
  assert.strictEqual(fromSource.dropped.limit, 0);
  assert.strictEqual(fromSource.kept[0].kind, 'limit');
});

test('filterSpec: an empty behaviour test becomes other with reason empty and is counted in dropped.empty', () => {
  const r = filterSpec({ requirements: [{ quote: 'must throw RangeError', kind: 'behaviour', test: '  ', limit: null }], taskText: TASK, max: 10 });
  assert.strictEqual(r.dropped.empty, 1);
  assert.strictEqual(r.kept[0].kind, 'other');
  assert.strictEqual(r.kept[0].reason, 'empty');
});

test('filterSpec: droppedItems lists the quote, dup and over items with their original kind and code', () => {
  const reqs = [
    { quote: 'must throw RangeError', kind: 'behaviour', test: 'a()', limit: null },
    { quote: 'must throw RangeError', kind: 'preserve', test: 'dup()', limit: null },
    { quote: 'the function parse must', kind: 'behaviour', test: 'c()', limit: null },
    { quote: 'invented requirement here', kind: 'behaviour', test: 'd()', limit: null },
  ];
  const r = filterSpec({ requirements: reqs, taskText: TASK, max: 1 });
  assert.deepStrictEqual(r.droppedItems, [
    { quote: 'invented requirement here', kind: 'behaviour', why: 'quote', code: 'd()', origNote: '' },
    { quote: 'must throw RangeError', kind: 'preserve', why: 'dup', code: 'dup()', origNote: '' },
    { quote: 'the function parse must', kind: 'behaviour', why: 'over', code: 'c()', origNote: '' },
  ]);
  assert.deepStrictEqual([r.dropped.quote, r.dropped.dup, r.dropped.over], [1, 1, 1]);
});
