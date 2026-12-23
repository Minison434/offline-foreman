const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs, readFiles } = require('../tools/hub');

test('parseArgs: command, text and options in any order', () => {
  const r = parseArgs(['ask', 'what', 'is', 'water', '--model', 'gemma4:12b', '--json', '--file', 'a.txt', '--file', 'b.txt']);
  assert.strictEqual(r.command, 'ask');
  assert.strictEqual(r.text, 'what is water');
  assert.deepStrictEqual(r.opts, { files: ['a.txt', 'b.txt'], model: 'gemma4:12b', json: true });
  assert.strictEqual(parseArgs(['--force', 'task', 'x']).opts.force, true);
});

test('parseArgs: bad options are reported', () => {
  assert.match(parseArgs(['ask', '--model']).error, /needs a value/);
  assert.match(parseArgs(['ask', '--model', '--json']).error, /needs a value/);
  assert.match(parseArgs(['ask', '--nope']).error, /unknown option/);
});

test('readFiles puts each file under its name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubcli-'));
  const f = path.join(dir, 'note.txt');
  fs.writeFileSync(f, 'hello');
  assert.strictEqual(readFiles([f]), '\n\n--- note.txt ---\nhello');
  assert.throws(() => readFiles([path.join(dir, 'missing.txt')]));
  fs.rmSync(dir, { recursive: true });
});
