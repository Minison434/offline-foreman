const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepareAttachments, cleanName, MAX_TEXT_CHARS } = require('../src/main/attachments');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'att-'));
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('text files become blocks, pictures are kept as data, names are cleaned', () => {
  const r = prepareAttachments([{ name: 'C:\\Users\\me\\notes.md', kind: 'text', text: 'hello' }, { name: 'shot.png', kind: 'image', data: PNG }]);
  assert.deepStrictEqual(r.names, ['notes.md', 'shot.png']);
  assert.match(r.text, /\[Attached file: notes\.md\]\nhello\n\[End of file notes\.md\]/);
  assert.match(r.text, /\[Attached picture 1: shot\.png\]/);
  assert.deepStrictEqual(r.images, [PNG]);
  assert.strictEqual(cleanName('../../a<b>.txt'), 'a_b_.txt');
});

test('bad attachments are refused as a whole; a huge text file is cut with a note', () => {
  assert.match(prepareAttachments([{ name: 'a.exe', kind: 'binary', data: 'xx' }]).error, /not a text file or a picture/);
  assert.match(prepareAttachments([{ name: 'a.png', kind: 'image', data: 'not base64!!' }]).error, /not a text file/);
  assert.match(prepareAttachments(Array.from({ length: 7 }, () => ({ name: 'a.txt', kind: 'text', text: 'x' }))).error, /no more than 6/);
  assert.match(prepareAttachments(Array.from({ length: 5 }, (_, i) => ({ name: `p${i}.png`, kind: 'image', data: PNG }))).error, /no more than 4 pictures/);
  const cut = prepareAttachments([{ name: 'big.txt', kind: 'text', text: 'x'.repeat(MAX_TEXT_CHARS + 10) }]);
  assert.match(cut.text, /10 more characters were cut/);
  assert.deepStrictEqual(prepareAttachments([]), { text: '', images: [], names: [] });
});

function build(over = {}) {
  const seen = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, allowTestRun: false, ...over }),
    dataDir: tmp(),
    chat: async (req) => {
      seen.push(req);
      if (req.format && req.format.properties && req.format.properties.ready) return { content: JSON.stringify({ reply: 'ok', ready: false, more_steps: false, plan_steps: [], suggestions: [], task: {} }) };
      return { content: 'a description' };
    },
  });
  return { eng, seen };
}
const task = { title: 'Describe', role: 'general', goal: 'Describe the picture', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };

test('the manager sees the picture and the file text; the history keeps no picture data', async () => {
  const { eng, seen } = build();
  await eng.send('What is this?', { attachments: [{ name: 'a.txt', kind: 'text', text: 'FILE BODY' }, { name: 'a.png', kind: 'image', data: PNG }] });
  const last = seen.at(-1).messages.at(-1);
  assert.match(last.content, /What is this\?[\s\S]*FILE BODY/);
  assert.deepStrictEqual(last.images, [PNG]);
  await eng.send('and now?');
  const again = seen.at(-1).messages;
  assert.ok(again.every((m) => !m.images), 'old pictures are not sent again');
});

test('a task after a picture goes to the vision model, with the picture on the worker message', async () => {
  const { eng, seen } = build({ visionModel: 'seeing-model' });
  await eng.send('What is this?', { attachments: [{ name: 'a.png', kind: 'image', data: PNG }] });
  await eng.run(task, () => {});
  const work = seen.filter((r) => !r.format).at(-1);
  assert.strictEqual(work.model, 'seeing-model');
  assert.deepStrictEqual(work.messages.at(-1).images, [PNG]);
  await eng.send('thanks'); // a message without pictures clears them
  await eng.run(task, () => {});
  const plain = seen.filter((r) => !r.format).at(-1);
  assert.notStrictEqual(plain.model, 'seeing-model');
  assert.ok(!plain.messages.at(-1).images);
});

test('secrets inside an attached file are found like secrets in the message', async () => {
  const { eng } = build();
  const r = await eng.send('read this', { attachments: [{ name: 'k.txt', kind: 'text', text: 'key: AKIAIOSFODNN7EXAMPLE' }] });
  assert.ok(r.secrets, 'the scan covers the file');
});

test('the answer language follows the words of the person, not the language of an attached file', async () => {
  const { eng, seen } = build();
  const english = 'The quarterly report says that revenue grew and the risk is delayed deliveries from the supplier.';
  await eng.send('Перескажи кратко, о чём этот документ', { attachments: [{ name: 'r.txt', kind: 'text', text: english.repeat(5) }] });
  const system = seen.at(-1).messages[0].content;
  assert.match(system, /The person writes in Russian/);
});
