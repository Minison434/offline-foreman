const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spill, safe } = require('../src/main/bigresult');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wsb-'));

test('spill: a short text comes back as it is, with no file', () => {
  const dir = tmp();
  const r = spill({ dir, run: 'r1', step: 1, tool: 'ws_read', text: 'short text' });
  assert.deepStrictEqual(r, { text: 'short text', file: null });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('spill: a long text is saved in full, and the answer has head, tail and the hint', () => {
  const dir = tmp();
  const text = Array.from({ length: 2000 }, (_, i) => `row${i}`).join('\n'); // about 14000 characters
  const r = spill({ dir, run: 'run/one', step: 3, tool: 'ws_search', text });
  const file = path.join(dir, 'run_one', '3-ws_search.txt');
  assert.strictEqual(r.file, file);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
  assert.ok(r.text.startsWith(text.slice(0, 2500) + '\n...['));
  const omitted = text.length - 2500 - 2000;
  assert.ok(r.text.includes(`\n...[${omitted} characters omitted]...\n`));
  assert.ok(r.text.includes(text.slice(text.length - 2000)));
  assert.ok(r.text.endsWith(`(full result saved: ${file}. Read more with ws_read_result(path="${file}", start=<number>).)`));
});

test('spill: a write that fails gives the shortened text without a file', () => {
  const dir = tmp();
  const blocker = path.join(dir, 'file-not-folder');
  fs.writeFileSync(blocker, 'x');
  const text = 'a'.repeat(7000);
  const r = spill({ dir: blocker, run: 'r', step: 1, tool: 'ws_read', text });
  assert.strictEqual(r.file, null);
  assert.ok(r.text.includes('characters omitted'));
  assert.ok(!r.text.includes('full result saved'));
});

test('safe: only letters, digits, "_", "." and "-" stay', () => {
  assert.strictEqual(safe('a/b c..\\d-1'), 'a_b_c.._d-1');
});
