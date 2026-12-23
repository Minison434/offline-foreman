const test = require('node:test');
const assert = require('node:assert');
const { changedList, namedInRules, factsText } = require('../src/main/auditfacts');

test('changedList: each path once, with its state', () => {
  const edits = [
    { path: 'a.js', created: false }, { path: 'n.js', created: true }, { path: 'n.js', created: false },
    { path: 'gone.js', created: true }, { path: 'gone.js', deleted: true }, { path: 'a.js' },
  ];
  assert.deepStrictEqual(changedList(edits, (p) => p !== 'gone.js'), [
    { path: 'a.js', state: 'changed' }, { path: 'n.js', state: 'created' }, { path: 'gone.js', state: 'deleted' },
  ]);
  assert.deepStrictEqual(changedList([], () => true), []);
});

test('namedInRules: existing files named in the rules, unique, at most 10', () => {
  const items = [
    { rule: 'Keep the API of src/a/b.js (see `./docs/api.md`), e.g. as before.' },
    { rule: 'src/a/b.js:12 and src\\c.ts must agree; not missing.js, /etc/x.conf, ../up.js or https://host.com/y.js' },
    { rule: undefined }, {},
  ];
  const have = new Set(['src/a/b.js', 'docs/api.md', 'src/c.ts', '/etc/x.conf', '../up.js', '//host.com/y.js']);
  assert.deepStrictEqual(namedInRules(items, (p) => have.has(p)), ['src/a/b.js', 'docs/api.md', 'src/c.ts']);
  const many = [{ rule: Array.from({ length: 15 }, (_, i) => `f${i}.js`).join(', ') }];
  assert.strictEqual(namedInRules(many, () => true).length, 10);
});

test('factsText: all changed files and the test run', () => {
  const changed = [{ path: 'a.js', state: 'changed' }, { path: 'n.js', state: 'created' }];
  const green = factsText({ changed, test: { ok: true, result: 'all good' } });
  assert.match(green, /^ALL CHANGED FILES \(complete list\):\n- a\.js \(changed\)\n- n\.js \(created\)\n/);
  assert.match(green, /TEST RUN \(made by the system just now\):\npassed\nall good/);
  const red = factsText({ changed, test: { ok: false, result: `HEAD${'x'.repeat(3000)}TAIL` } });
  assert.match(red, /\nFAILED\n/);
  assert.ok(red.includes('TAIL') && !red.includes('HEAD'));
  assert.match(factsText({ changed: [], test: null }), /\(none\)[\s\S]*TEST RUN[^\n]*\nnot available/);
});

test('factsText: a run stopped at the time limit is not called FAILED', () => {
  const text = factsText({ changed: [], test: { ok: false, timedOut: true, result: 'partial' } });
  assert.match(text, /did not finish in time/);
  assert.doesNotMatch(text, /FAILED/);
});
