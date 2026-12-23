const test = require('node:test');
const assert = require('node:assert');
const { createRepeatGuard } = require('../src/main/repeatguard');

// A small stand-in for the agent loop: asks the guard first, records what ran.
function rig() {
  const sigs = {};
  const messages = [];
  const guard = createRepeatGuard({ fileSig: (p) => sigs[p] || '' });
  let step = 0;
  const go = (name, args = {}, r = {}) => {
    step += 1;
    const stop = guard.check(name, args, messages);
    if (stop) return stop;
    const full = { ok: true, result: `${name} result`, ...r };
    const sent = `${full.result} #${step}`;
    messages.push({ role: 'tool', content: sent });
    guard.record(name, args, step, full, sent);
    return null;
  };
  return { guard, go, sigs, messages };
}
const wrote = (extra = {}) => ({ edit: { path: 'a.js', created: false, added: 1, removed: 1, ...extra } });

test('a repeated call is blocked with the step, the ok of the first result and a hint', () => {
  const { go } = rig();
  assert.strictEqual(go('ws_search', { query: 'x', path: 'src' }), null);
  const b = go('ws_search', { path: 'src', query: 'x' }); // key order does not matter
  assert.strictEqual(b.ok, true);
  assert.match(b.result, /^Not run: this exact call was already done at step 1 and nothing has changed since/);
  assert.match(b.result, /Do something different: \S/);
});

test('test after an edit runs again, without an edit it does not', () => {
  const { go } = rig();
  go('ws_test');
  assert.match(go('ws_test').result, /change/i);
  go('ws_edit', { path: 'a.js', old_text: '1', new_text: '2' }, wrote());
  assert.strictEqual(go('ws_test'), null);
});

test('the same write right again is blocked; A, B, A runs', () => {
  const { go } = rig();
  const a = { path: 'a.js', content: 'A' };
  const b = { path: 'a.js', content: 'B' };
  assert.strictEqual(go('ws_write', a, wrote({ created: true, added: 0, removed: 0 })), null);
  assert.match(go('ws_write', a).result, /already has this content/);
  assert.strictEqual(go('ws_write', b, wrote()), null);
  assert.strictEqual(go('ws_write', a, wrote()), null);
});

test('a delete counts as a change; an edit that changed nothing does not', () => {
  const { go } = rig();
  go('ws_tree');
  go('ws_edit', { path: 'a.js' }, wrote({ added: 0, removed: 0 }));
  assert.ok(go('ws_tree'));
  go('ws_delete', { path: 'a.js' }, wrote({ deleted: true, added: 0, removed: 0 }));
  assert.strictEqual(go('ws_tree'), null);
});

test('read after the file changed (fileSig) runs', () => {
  const { go, sigs } = rig();
  sigs['a.js'] = '1:1';
  sigs['b.js'] = '1:1';
  const many = { reads: [{ path: 'a.js' }, { path: 'b.js' }] };
  const text = { reads: JSON.stringify([{ path: 'b.js' }]) };
  go('ws_read', { path: 'a.js' });
  go('ws_read', many);
  go('ws_read', text);
  assert.ok(go('ws_read', { path: 'a.js' }));
  assert.ok(go('ws_read', many));
  assert.ok(go('ws_read', text));
  sigs['b.js'] = '2:5';
  assert.ok(go('ws_read', { path: 'a.js' }));
  assert.strictEqual(go('ws_read', many), null);
  assert.strictEqual(go('ws_read', text), null);
});

test('read after the history was condensed runs; a write stays blocked', () => {
  const { go, messages } = rig();
  go('ws_read', { path: 'a.js' });
  go('ws_write', { path: 'c.js', content: '' });
  messages.length = 0;
  assert.ok(go('ws_write', { path: 'c.js', content: '' }));
  assert.strictEqual(go('ws_read', { path: 'a.js' }), null);
});

test('ws_run is blocked the third time with the same result, and a new result counts as a change', () => {
  const { go } = rig();
  const cmd = { command: 'npm test' };
  go('ws_tree');
  assert.strictEqual(go('ws_run', cmd, { result: 'r1' }), null);
  assert.strictEqual(go('ws_tree'), null, 'the first run of a command is a change');
  assert.strictEqual(go('ws_run', cmd, { result: 'r1' }), null);
  assert.ok(go('ws_tree'));
  assert.ok(go('ws_run', cmd));
  go('ws_edit', { path: 'a.js' }, wrote());
  assert.strictEqual(go('ws_run', cmd, { result: 'r1' }), null);
  assert.strictEqual(go('ws_run', cmd, { result: 'r2' }), null);
  assert.strictEqual(go('ws_run', cmd, { result: 'r2' }), null);
  assert.ok(go('ws_run', cmd));
});

test('a waiting or polling command is never blocked', () => {
  const { go } = rig();
  for (const command of ['sleep 5', 'git status', 'curl localhost', 'node poll.js', 'tail -n 5 log']) {
    for (let i = 0; i < 4; i += 1) assert.strictEqual(go('ws_run', { command }), null, command);
  }
});

test('an identical failing call is blocked with ok:false; denied calls are not recorded', () => {
  const { go } = rig();
  go('ws_edit', { path: 'a.js', old_text: 'no' }, { ok: false, result: 'not found' });
  const b = go('ws_edit', { path: 'a.js', old_text: 'no' });
  assert.strictEqual(b.ok, false);
  assert.doesNotMatch(b.result, /already has this content/);
  go('ws_write', { path: 'a.js' }, { ok: false, denied: true });
  assert.strictEqual(go('ws_write', { path: 'a.js' }), null);
});

test('alternating two identical searches both get blocked', () => {
  const { go } = rig();
  go('ws_search', { query: 'a' });
  go('ws_search', { query: 'b' });
  assert.ok(go('ws_search', { query: 'a' }));
  assert.ok(go('ws_search', { query: 'b' }));
});

test('notes are blocked for good, a plan only right after itself, other tools never', () => {
  const { go, guard } = rig();
  go('ws_note', { text: 'found  the\nbug' });
  guard.changed();
  assert.ok(go('ws_note', { text: ' found the bug ' }));
  const p1 = { items: ['a', 'b'] };
  go('ws_plan', p1);
  guard.changed();
  assert.ok(go('ws_plan', p1));
  go('ws_plan', { update: 1, status: 'done' });
  assert.strictEqual(go('ws_plan', p1), null);
  for (const name of ['ws_check', 'ws_dispute', 'ws_evidence', 'ws_remember']) {
    go(name, { x: 1 });
    assert.strictEqual(go(name, { x: 1 }), null, name);
  }
});

test('changed() lets calls run again', () => {
  const { go, guard } = rig();
  go('ws_find', { pattern: '*' });
  guard.changed();
  assert.strictEqual(go('ws_find', { pattern: '*' }), null);
});

test('from the third blocked call in a row the model is told to report; a run resets that', () => {
  const { go } = rig();
  const tail = /If the work is finished, reply with your report and call no tool\./;
  go('ws_tree');
  assert.doesNotMatch(go('ws_tree').result, tail);
  assert.doesNotMatch(go('ws_tree').result, tail);
  assert.match(go('ws_tree').result, tail);
  assert.match(go('ws_tree').result, tail);
  go('ws_find', { pattern: 'z' });
  assert.doesNotMatch(go('ws_tree').result, tail);
});

test('ws_run: durations are not news, a changed count is', () => {
  const { go } = rig();
  const npm = (ms, secs, pass = 3) => ({ result: `ok 1 - adds (${ms}ms)\n# pass ${pass}\n# duration_ms ${ms}\nTime: ${secs} s\nDuration: ${secs}s, ${ms} seconds` });
  const args = { command: 'npm test' };
  assert.strictEqual(go('ws_run', args, npm(12.3, 0.5)), null);
  assert.strictEqual(go('ws_run', args, npm(4.2, 0.7)), null);
  assert.ok(go('ws_run', args, npm(5, 0.9)), 'the third time with the same output is refused');
  const other = { command: 'npm run t' };
  assert.strictEqual(go('ws_run', other, npm(1, 1, 3)), null);
  assert.strictEqual(go('ws_run', other, npm(1, 1, 4)), null);
  assert.strictEqual(go('ws_run', other, npm(1, 1, 5)), null);
});

test('a plan that failed is not held as the plan', () => {
  const { go } = rig();
  assert.strictEqual(go('ws_plan', { items: ['a'] }, { ok: false }), null);
  assert.strictEqual(go('ws_plan', { items: ['a'] }), null);
  assert.ok(go('ws_plan', { items: ['a'] }));
});

// a change call is a repeat only while the file signature is the one left by the call
test('a write whose file was changed since (a test or a command rewrote it) runs again', () => {
  const { go, sigs } = rig();
  const a = { path: 'a.js', content: 'A' };
  sigs['a.js'] = '1:1';
  assert.strictEqual(go('ws_write', a, wrote({ created: true, added: 0, removed: 0 })), null);
  assert.match(go('ws_write', a).result, /already has this content/, 'without a change it is still refused');
  sigs['a.js'] = '2:1';
  assert.strictEqual(go('ws_write', a), null, 'the file changed: not a repeat');
});

test('a failed edit is refused while the file is the same, and runs once the file changed', () => {
  const { go, sigs } = rig();
  const e = { path: 'a.js', old_text: 'no', new_text: 'yes' };
  sigs['a.js'] = '1:1';
  go('ws_edit', e, { ok: false, result: 'not found' });
  const b = go('ws_edit', e);
  assert.strictEqual(b.ok, false);
  assert.match(b.result, /^Not run: this exact call/);
  sigs['a.js'] = '2:1';
  assert.strictEqual(go('ws_edit', e, { ok: false, result: 'not found' }), null, 'the file changed: runs');
});

// the same change call on the same file content as last time, with no new reason, does not run.
// rigFiles keeps the file content; go(name, args, r, content) runs the call and, when content is given, the file holds it after.
function rigFiles() {
  const files = {};
  const sigs = {};
  const messages = [];
  let n = 0;
  let step = 0;
  const guard = createRepeatGuard({ fileSig: (p) => sigs[p] || '', contentOf: (p) => files[p] ?? '' });
  const go = (name, args = {}, r = {}, content) => {
    step += 1;
    const stop = guard.check(name, args, messages);
    if (stop) return stop;
    const full = { ok: true, result: `${name} result`, ...r };
    const sent = `${full.result} #${step}`;
    messages.push({ role: 'tool', content: sent });
    if (content !== undefined) { files[args.path] = content; sigs[args.path] = `s${++n}`; }
    guard.record(name, args, step, full, sent);
    return null;
  };
  const write = (path, content, edit = wrote()) => go('ws_write', { path, content }, edit, content);
  return { guard, go, write, files, sigs };
}
const refusedCircle = /^Not run: this exact call was already applied to the exact same file content at step \d+, and the file went back: you are going in circles; run the tests or do something different\./;

test('A, B, A, B of one file: the fourth write is refused', () => {
  const { write, files } = rigFiles();
  assert.strictEqual(write('a.js', 'A', wrote({ created: true })), null);
  assert.strictEqual(write('a.js', 'B'), null);
  assert.strictEqual(write('a.js', 'A'), null);
  const b = write('a.js', 'B');
  assert.strictEqual(b.ok, false);
  assert.match(b.result, refusedCircle);
  assert.match(b.result, /at step 2,/, 'the earlier application of B was at step 2');
  assert.strictEqual(files['a.js'], 'A', 'the refused call did not run');
});

test('A, B, A (own rollback) runs', () => {
  const { write } = rigFiles();
  assert.strictEqual(write('a.js', 'A', wrote({ created: true })), null);
  assert.strictEqual(write('a.js', 'B'), null);
  assert.strictEqual(write('a.js', 'A'), null);
});

test('A, B, A, red ws_test, B runs', () => {
  const { go, write } = rigFiles();
  write('a.js', 'A', wrote({ created: true }));
  write('a.js', 'B');
  write('a.js', 'A');
  assert.strictEqual(go('ws_test', {}, { ok: false, result: '1 failing' }), null);
  assert.strictEqual(write('a.js', 'B'), null);
});

test('A, B, A, green ws_test, B is still refused', () => {
  const { go, write } = rigFiles();
  write('a.js', 'A', wrote({ created: true }));
  write('a.js', 'B');
  write('a.js', 'A');
  assert.strictEqual(go('ws_test', {}, { ok: true, result: 'all pass' }), null);
  assert.strictEqual(write('a.js', 'B').ok, false);
});

test('A, B, A, a change of another file, B runs', () => {
  const { write } = rigFiles();
  write('a.js', 'A', wrote({ created: true }));
  write('a.js', 'B');
  write('a.js', 'A');
  assert.strictEqual(write('c.js', 'x', wrote({ created: true })), null);
  assert.strictEqual(write('a.js', 'B'), null);
});

test('A, B, then the file changed from outside, then B runs', () => {
  const { write, files, sigs } = rigFiles();
  write('a.js', 'A', wrote({ created: true }));
  write('a.js', 'B');
  files['a.js'] = 'Z';
  sigs['a.js'] = 'ext';
  assert.strictEqual(write('a.js', 'B'), null);
});

test('the same for ws_edit: old->new, new->old, old->new on the same content is refused; a red test before it runs', () => {
  const { go, write } = rigFiles();
  const up = { path: 'a.js', old_text: 'one', new_text: 'two' };
  const down = { path: 'a.js', old_text: 'two', new_text: 'one' };
  write('a.js', 'one', wrote({ created: true }));
  assert.strictEqual(go('ws_edit', up, wrote(), 'two'), null);
  assert.strictEqual(go('ws_edit', down, wrote(), 'one'), null);
  const again = go('ws_edit', up, wrote(), 'two');
  assert.strictEqual(again.ok, false);
  assert.match(again.result, refusedCircle);
  assert.strictEqual(go('ws_test', {}, { ok: false, result: '1 failing' }), null);
  assert.strictEqual(go('ws_edit', up, wrote(), 'two'), null);
});

test('without contentOf the content rule is off: A, B, A, B all run', () => {
  const r = rig();
  const a = { path: 'a.js', content: 'A' };
  const b = { path: 'a.js', content: 'B' };
  assert.strictEqual(r.go('ws_write', a, wrote({ created: true })), null);
  assert.strictEqual(r.go('ws_write', b, wrote()), null);
  assert.strictEqual(r.go('ws_write', a, wrote()), null);
  assert.strictEqual(r.go('ws_write', b, wrote()), null);
});

// a reason from outside (a red test run by the system at a stop, a return from the reviewer, an owner's line) is news
test('A, B, A, reason() from outside, B runs', () => {
  const { guard, write } = rigFiles();
  write('a.js', 'A', wrote({ created: true }));
  write('a.js', 'B');
  write('a.js', 'A');
  guard.reason();
  assert.strictEqual(write('a.js', 'B'), null);
});

test('createRepeatLimit: polling is not limited, a new answer and a dropped history start again', () => {
  const { createRepeatLimit } = require('../src/main/repeatguard');
  const limit = createRepeatLimit();
  const args = { path: 'a.log' };
  for (let i = 0; i < 6; i += 1) {
    assert.strictEqual(limit.check('ws_read', args, []), null);
    assert.strictEqual(limit.record('ws_read', args, i, { ok: true, result: `line ${i}` }), '');
  }
  limit.record('ws_read', args, 7, { ok: true, result: 'line 5' });
  assert.ok(limit.check('ws_read', args, [{ role: 'tool', content: 'line 5' }]));
  assert.strictEqual(limit.check('ws_read', args, []), null, 'the answer was condensed away');
  assert.strictEqual(limit.check('ws_run', { command: 'curl x' }, []), null);
});

