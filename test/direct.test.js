const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dir-'));
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function build(reply = (req, n) => ({ content: 'answer ' + n }), settings = {}) {
  const seen = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, ...settings }),
    dataDir: tmp(),
    chat: async (req, _s, opts) => {
      seen.push(req);
      const r = await reply(req, seen.length, opts);
      if (r.tokens) for (const tk of r.tokens) opts?.onToken?.({ content: tk, thinking: '' });
      return r;
    },
  });
  return { eng, seen };
}

test('a message goes to the chosen model with the earlier turns, and the answer is returned', async () => {
  const { eng, seen } = build();
  const events = [];
  const a = await eng.direct({ model: 'dolphin-mistral', text: 'first' }, (e) => events.push(e));
  const b = await eng.direct({ model: 'dolphin-mistral', text: 'second' }, (e) => events.push(e));
  assert.deepStrictEqual([a.content, b.content], ['answer 1', 'answer 2']);
  assert.strictEqual(seen[1].model, 'dolphin-mistral');
  assert.deepStrictEqual(seen[1].messages.slice(1).map((m) => m.role + ':' + m.content), ['user:first', 'assistant:answer 1', 'user:second']);
  assert.ok(!seen[0].tools && !seen[0].format, 'no tools, no schema: the plain model');
  assert.deepStrictEqual(events.filter((e) => e.type === 'direct-done').map((e) => e.model), ['dolphin-mistral', 'dolphin-mistral']);
});

test('the answer streams as events, and a new chat forgets the direct conversation', async () => {
  const { eng, seen } = build(() => ({ content: 'Hello there', tokens: ['Hello', ' there'] }));
  const events = [];
  await eng.direct({ model: 'm', text: 'hi' }, (e) => events.push(e));
  assert.deepStrictEqual(events.filter((e) => e.type === 'direct-token').map((e) => e.content), ['Hello', ' there']);
  eng.reset();
  await eng.direct({ model: 'm', text: 'again' }, () => {});
  assert.strictEqual(seen.at(-1).messages.length, 2, 'system and the new message only');
});

test('guards: no model, empty text, secrets, bad attachments, a failing model leaves no half turn', async () => {
  const { eng } = build((req, n) => { if (n === 1) throw new Error('model crashed'); return { content: 'ok' }; });
  assert.match((await eng.direct({ text: 'x' })).error, /no model/);
  assert.match((await eng.direct({ model: 'm', text: '  ' })).error, /empty/);
  const s = await eng.direct({ model: 'm', text: 'key AKIAIOSFODNN7EXAMPLE' });
  assert.ok(s.secrets);
  assert.match((await eng.direct({ model: 'm', text: 'x', attachments: [{ name: 'a.exe', kind: 'binary' }] })).error, /not a text file/);
  const bad = await eng.direct({ model: 'm', text: 'first' });
  assert.match(bad.error, /model crashed/);
  const good = await eng.direct({ model: 'm', text: 'second' });
  assert.strictEqual(good.content, 'ok');
});

test('files and pictures are attached; a stop keeps what had arrived', async () => {
  const { eng, seen } = build();
  await eng.direct({ model: 'm', text: 'look', attachments: [{ name: 'n.txt', kind: 'text', text: 'FILE BODY' }, { name: 'p.png', kind: 'image', data: PNG }] }, () => {});
  const last = seen[0].messages.at(-1);
  assert.match(last.content, /look[\s\S]*FILE BODY/);
  assert.deepStrictEqual(last.images, [PNG]);
  const ac = new AbortController();
  const stopper = build(async (req, n, opts) => { opts.onToken({ content: 'partial text', thinking: '' }); ac.abort(); throw new Error('aborted'); });
  const events = [];
  const r = await stopper.eng.direct({ model: 'm', text: 'long' }, (e) => events.push(e), ac.signal);
  assert.deepStrictEqual([r.stopped, r.content], [true, 'partial text']);
  assert.ok(events.some((e) => e.type === 'direct-done' && e.stopped));
});

test('/model is a command and the old turns leave first when the window is short', async () => {
  const Commands = require('../src/renderer/commands');
  assert.deepStrictEqual(Commands.parse('/model dolphin'), { name: 'model', arg: 'dolphin' });
  assert.strictEqual(Commands.parse('/model').missing, true);
  const { eng, seen } = build((req, n) => ({ content: 'x'.repeat(3000) }), { contextTokens: 8192, maxAnswerTokens: 2000 });
  for (let i = 0; i < 8; i++) await eng.direct({ model: 'm', text: 'question ' + i + ' ' + 'y'.repeat(2000) }, () => {});
  const sent = seen.at(-1).messages;
  assert.ok(sent.length < 17, 'the history was trimmed');
  assert.match(sent.at(-1).content, /question 7/);
});
