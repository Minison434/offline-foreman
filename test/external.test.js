const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readExternal, stopExternal } = require('../src/main/external');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
const put = (dir, id, o) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, owner: 'x', model: 'm', purpose: 'p', ...o }));

test('live requests are listed, old finished ones and junk are not', () => {
  const dir = tmp();
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  put(dir, '1-10', { status: 'running', startedAt: iso(now - 30000), runStartedAt: iso(now - 29000), lastActivityAt: iso(now - 25000), updatedAt: iso(now) });
  put(dir, '2-11', { status: 'done', startedAt: iso(now - 90000), updatedAt: iso(now - 80000) });
  put(dir, '3-12', { status: 'failed', startedAt: iso(now - 20000), updatedAt: iso(now - 10000), reason: 'boom' });
  fs.writeFileSync(path.join(dir, 'broken.json'), '{nope');
  put(dir, 'evil', { status: 'running' });
  const list = readExternal(dir, now);
  assert.deepStrictEqual(list.map((r) => r.id), ['1-10', '3-12']);
  assert.strictEqual(list[0].quietSec, 25);
  assert.strictEqual(list[1].reason, 'boom');
});

test('missing folder or empty setting gives an empty list', () => {
  assert.deepStrictEqual(readExternal(''), []);
  assert.deepStrictEqual(readExternal(path.join(tmp(), 'nope')), []);
});

test('stop writes the abort file only for a known, well-formed id', () => {
  const dir = tmp();
  put(dir, '5-6', { status: 'running' });
  assert.strictEqual(stopExternal(dir, '5-6').ok, true);
  assert.ok(fs.existsSync(path.join(dir, '5-6.abort')));
  assert.strictEqual(stopExternal(dir, '../x').ok, false);
  assert.strictEqual(stopExternal(dir, '9-9').ok, false);
  assert.strictEqual(stopExternal('', '5-6').ok, false);
});

const { readEvents } = require('../src/main/external');

test('guard events: recent warnings and errors only, newest last, junk and big files handled', () => {
  const dir = tmp();
  const file = path.join(dir, 'events.jsonl');
  const now = Date.now();
  const ev = (ms, level, guard, msg) => JSON.stringify({ t: new Date(now - ms).toISOString(), level, guard, owner: 'o', model: 'm', msg });
  fs.writeFileSync(file, [ev(30 * 60000, 'error', 'stall', 'too old'), ev(5 * 60000, 'info', 'watchdog', 'started'), 'garbage', ev(4 * 60000, 'warn', 'vram', 'low memory'), ev(1000, 'error', 'stall', 'no output for 90 s')].join('\n') + '\n');
  const list = readEvents(file, now);
  assert.deepStrictEqual(list.map((e) => e.guard), ['vram', 'stall']);
  assert.strictEqual(list.at(-1).msg, 'no output for 90 s');
  assert.deepStrictEqual(readEvents('', now), []);
  assert.deepStrictEqual(readEvents(path.join(dir, 'missing'), now), []);
  // a file much bigger than the tail still yields the newest events
  fs.writeFileSync(file, ('x'.repeat(100000) + '\n') + ev(500, 'error', 'overrun', 'ran too long') + '\n');
  assert.deepStrictEqual(readEvents(file, now).map((e) => e.guard), ['overrun']);
});
