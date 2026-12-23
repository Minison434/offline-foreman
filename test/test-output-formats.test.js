'use strict';
// names of failed tests from recorded `node --test` output (Node 22.23 and 24.20, spec and TAP reporters).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { failedTestNames } = require('../src/main/cardcheck');
const { redNamesOf } = require('../src/main/swarm');
const Steps = require('../src/renderer/steps');

const sample = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', `${name}.txt`), 'utf8');
const FAILED = ['login trims', 'adds (two) numbers (slow)', 'inner (x)', 'outer'];

for (const name of ['node22-spec', 'node22-tap', 'node24-spec', 'node24-tap']) {
  for (const [eol, out] of [['LF', sample(name).replace(/\r\n/g, '\n')], ['CRLF', sample(name).replace(/\r?\n/g, '\r\n')]]) {
    test(`${name} ${eol}: names without the time and without the header; nested and bracketed names; TODO and SKIP left out`, () => {
      assert.deepEqual([...failedTestNames(out)].sort(), [...FAILED].sort());
      const red = redNamesOf(out);
      assert.ok(red.includes('login trims') && red.includes('auth'), red.join(','));
      assert.deepEqual(Steps.testSummary(out).failed.map((f) => f.name).sort(), [...FAILED].sort());
    });
  }
}

test('spec: a Windows path on "test at" gives the file name; a TODO test there does not', () => {
  assert.ok(redNamesOf('✖ login trims (4.589ms)\n\ntest at test\\auth.test.js:2:1\n✖ login trims (4.589ms)\n').includes('auth'));
  assert.ok(!redNamesOf('test at test\\ui.test.js:2:1\n⚠ later (0.4ms) # TODO\n').includes('ui'));
});

test('TAP: an escaped "#" in a name is not a directive', () => {
  assert.deepEqual(failedTestNames('not ok 1 - issue \\#12 todo list'), ['issue #12 todo list']);
});
