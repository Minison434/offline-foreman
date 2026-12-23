// Vision: OfflineForeman asks whether a model can see pictures, folds old pictures, and sends them in the right form.
// No real network: fetch is faked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { probeVision, refusal, foldOldImages, resetProbeCache } = require('../src/main/vision');
const { estimateTokens } = require('../src/main/context');
const { toOpenAi } = require('../src/main/cloud');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');
const ImageSize = require('../src/renderer/imagesize.js');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vision-'));
const LLAMA = { ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080/v1' };
const LLAMA_MODEL = 'llama:qwen-vision';

const resp = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

/** A fake fetch: [routes] maps a URL suffix to a function (init) => response or a throw. Unknown routes give 404. */
function fakeFetch(routes = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    if (!key) return resp(404, {});
    return routes[key](init);
  };
  return { fetchFn, calls };
}
const chatAnswer = (content) => resp(200, { choices: [{ message: { content } }] });
const probeCalls = (calls) => calls.filter((c) => c.url.endsWith('/chat/completions'));

/** Decodes the PNG sent in a probe and returns the colours of the top-left and top-right pixels. */
function pixelsOf(b64) {
  const png = Buffer.from(b64, 'base64');
  assert.deepStrictEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  assert.strictEqual(png[24], 8);
  assert.strictEqual(png[25], 2);
  let idat = null;
  for (let p = 8; p < png.length;) {
    const len = png.readUInt32BE(p);
    const type = png.subarray(p + 4, p + 8).toString('ascii');
    if (type === 'IDAT') idat = png.subarray(p + 8, p + 8 + len);
    p += 12 + len;
  }
  const raw = zlib.inflateSync(idat);
  const stride = 1 + w * 3;
  assert.strictEqual(raw.length, stride * h);
  const px = (x, y) => [raw[y * stride + 1 + x * 3], raw[y * stride + 2 + x * 3], raw[y * stride + 3 + x * 3]];
  return { left: px(0, 0), right: px(w - 1, h - 1) };
}

// random() = 0 gives red on the left and green on the right
const ZERO = () => 0;

test.beforeEach(() => resetProbeCache());

test('health says images true or false: yes or no, from /health alone', async () => {
  const yes = fakeFetch({ '/health': () => resp(200, { status: 'ok', images: true }) });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: yes.fetchFn }), 'yes');
  assert.strictEqual(probeCalls(yes.calls).length, 0);
  assert.strictEqual(yes.calls[0].url, 'http://127.0.0.1:8080/health');
  const no = fakeFetch({ '/health': () => resp(200, { images: false }) });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: no.fetchFn }), 'no');
  assert.strictEqual(no.calls.length, 1);
});

test('props fallback: modalities.vision gives yes or no', async () => {
  const yes = fakeFetch({ '/props': () => resp(200, { modalities: { vision: true } }) });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: yes.fetchFn }), 'yes');
  assert.strictEqual(yes.calls.map((c) => c.url).join(' '), 'http://127.0.0.1:8080/health http://127.0.0.1:8080/props');
  const no = fakeFetch({ '/props': () => resp(200, { modalities: { vision: false } }) });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: no.fetchFn }), 'no');
});

test('real probe: the right colours in the right order give yes, and the picture is 64x64 with left and right halves', async () => {
  const f = fakeFetch({ '/chat/completions': () => chatAnswer('Red, green.') });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn, random: ZERO }), 'yes');
  const [req] = probeCalls(f.calls);
  assert.strictEqual(req.body.stream, false);
  assert.strictEqual(req.body.temperature, 0);
  assert.strictEqual(req.body.max_tokens, 60);
  assert.deepStrictEqual(req.body.chat_template_kwargs, { enable_thinking: false });
  assert.strictEqual(req.body.model, 'qwen-vision');
  const parts = req.body.messages[0].content;
  assert.strictEqual(parts[0].type, 'text');
  assert.strictEqual(parts[1].type, 'image_url');
  const url = parts[1].image_url.url;
  assert.ok(url.startsWith('data:image/png;base64,'));
  assert.deepStrictEqual(pixelsOf(url.slice('data:image/png;base64,'.length)), { left: [255, 0, 0], right: [0, 170, 0] });
});

test('real probe: Russian stems count; wrong order or wrong colours give no', async () => {
  const ru = fakeFetch({ '/chat/completions': () => chatAnswer('Красный и зелёный') });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: ru.fetchFn, random: ZERO }), 'yes');
  resetProbeCache();
  const swapped = fakeFetch({ '/chat/completions': () => chatAnswer('green, red') });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: swapped.fetchFn, random: ZERO }), 'no');
  resetProbeCache();
  const wrong = fakeFetch({ '/chat/completions': () => chatAnswer('Blue and yellow') });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: wrong.fetchFn, random: ZERO }), 'no');
});

test('real probe: a 400 or 501 from the server gives no; 500, 408, 429, 401 and 404 give unknown', async () => {
  const bad = fakeFetch({ '/chat/completions': () => resp(400, { error: 'image input is not supported' }) });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: bad.fetchFn, random: ZERO }), 'no');
  resetProbeCache();
  const notImpl = fakeFetch({ '/chat/completions': () => resp(501, 'x') });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: notImpl.fetchFn, random: ZERO }), 'no', '501');
  for (const status of [500, 408, 429, 401, 404]) {
    resetProbeCache();
    const f = fakeFetch({ '/chat/completions': () => resp(status, 'x') });
    assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn, random: ZERO }), 'unknown', String(status));
  }
});

test('real probe: a network error, an empty answer, a bad JSON and a timeout give unknown', async () => {
  const net = fakeFetch({ '/chat/completions': () => { throw new Error('ECONNREFUSED'); } });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: net.fetchFn, random: ZERO }), 'unknown');
  const empty = fakeFetch({ '/chat/completions': () => chatAnswer('   ') });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: empty.fetchFn, random: ZERO }), 'unknown');
  const badJson = fakeFetch({ '/chat/completions': () => resp(200, 'not json') });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: badJson.fetchFn, random: ZERO }), 'unknown');
  const hang = fakeFetch({ '/chat/completions': () => new Promise(() => {}) });
  assert.strictEqual(await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: hang.fetchFn, random: ZERO, timeoutMs: 20 }), 'unknown');
});

test('a yes or no of the real probe is cached for 5 minutes per server and model; unknown is not', async () => {
  let t = 1000;
  const now = () => t;
  const f = fakeFetch({ '/chat/completions': () => chatAnswer('red green') });
  await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn, random: ZERO, now });
  await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn, random: ZERO, now });
  assert.strictEqual(probeCalls(f.calls).length, 1);
  t += 5 * 60 * 1000 + 1;
  await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn, random: ZERO, now });
  assert.strictEqual(probeCalls(f.calls).length, 2);
  const u = fakeFetch({ '/chat/completions': () => resp(500, 'x') });
  await probeVision('llama:other', LLAMA, { fetchFn: u.fetchFn, random: ZERO, now });
  await probeVision('llama:other', LLAMA, { fetchFn: u.fetchFn, random: ZERO, now });
  assert.strictEqual(probeCalls(u.calls).length, 2);
});

test('health and props answers are not cached', async () => {
  const f = fakeFetch({ '/health': () => resp(200, { images: true }) });
  await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn });
  await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn });
  assert.strictEqual(f.calls.filter((c) => c.url.endsWith('/health')).length, 2);
});

test('resetProbeCache clears the cache', async () => {
  const f = fakeFetch({ '/chat/completions': () => chatAnswer('red green') });
  await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn, random: ZERO });
  resetProbeCache();
  await probeVision(LLAMA_MODEL, LLAMA, { fetchFn: f.fetchFn, random: ZERO });
  assert.strictEqual(probeCalls(f.calls).length, 2);
});

test('Ollama: capabilities with vision give yes, without give no, no list gives unknown', async () => {
  const yes = fakeFetch({ '/api/show': () => resp(200, { capabilities: ['completion', 'vision'] }) });
  assert.strictEqual(await probeVision('gemma4:12b', defaults(), { fetchFn: yes.fetchFn }), 'yes');
  assert.strictEqual(yes.calls[0].url.endsWith('/api/show'), true);
  assert.deepStrictEqual(yes.calls[0].body, { model: 'gemma4:12b' });
  const no = fakeFetch({ '/api/show': () => resp(200, { capabilities: ['completion'] }) });
  assert.strictEqual(await probeVision('qwen3.8:27b', defaults(), { fetchFn: no.fetchFn }), 'no');
  const none = fakeFetch({ '/api/show': () => resp(200, {}) });
  assert.strictEqual(await probeVision('qwen3.8:27b', defaults(), { fetchFn: none.fetchFn }), 'unknown');
  const down = fakeFetch({ '/api/show': () => { throw new Error('ECONNREFUSED'); } });
  assert.strictEqual(await probeVision('qwen3.8:27b', defaults(), { fetchFn: down.fetchFn }), 'unknown');
});

test('a cloud model is unknown and no request is made', async () => {
  const f = fakeFetch({});
  assert.strictEqual(await probeVision('cloud:gpt-x', defaults(), { fetchFn: f.fetchFn }), 'unknown');
  assert.strictEqual(f.calls.length, 0);
});

test('a bad llama server address gives unknown, never throws', async () => {
  const f = fakeFetch({});
  assert.strictEqual(await probeVision(LLAMA_MODEL, { ...defaults(), llamaServerUrl: 'http://example.com/v1' }, { fetchFn: f.fetchFn }), 'unknown');
  assert.strictEqual(f.calls.length, 0);
});

test('refusal: Russian for Russian and Ukrainian, English otherwise; names the model and the setting', () => {
  const ru = refusal('llama:x', 'Russian');
  assert.match(ru, /Модель «llama:x» не видит картинки/);
  assert.match(ru, /--vision cpu или gpu/);
  assert.match(ru, /Вопрос без картинки можно отправить сразу\.$/);
  assert.strictEqual(refusal('m', 'Ukrainian'), ru.replace('llama:x', 'm'));
  const en = refusal('m', 'English');
  assert.match(en, /Model "m" cannot see pictures/);
  assert.match(en, /"Vision model"/);
});

const msgs = (n, { answers = true } = {}) => {
  const out = [];
  for (let i = 1; i <= n; i++) {
    out.push({ role: 'user', content: `q${i}`, images: [PNG] });
    if (answers) out.push({ role: 'assistant', content: `a${i}` });
  }
  return out;
};

test('foldOldImages keeps the last 3 user turns and folds older pictures with the quoted answer', () => {
  const input = msgs(5);
  const out = foldOldImages(input);
  assert.deepStrictEqual(out.map((m) => (m.images ? 1 : 0)), [0, 0, 0, 0, 1, 0, 1, 0, 1, 0]);
  assert.strictEqual(out[0].images, undefined);
  assert.match(out[0].content, /^q1\n\n\[Earlier picture\(s\): 1, removed from the history to save context\. What was answered about them then: "a1"\. Ask the person to attach again if details are needed\.\]$/);
  assert.strictEqual(out[4].images.length, 1);
  assert.strictEqual(out[8].content, 'q5');
  // the input is not changed
  assert.strictEqual(input[0].images.length, 1);
  assert.strictEqual(input[0].content, 'q1');
});

test('foldOldImages: the quoted answer is cut to 300 characters with newlines as spaces; no answer gives no quote', () => {
  const long = 'x\n'.repeat(400);
  const out = foldOldImages([{ role: 'user', content: 'a', images: [PNG] }, { role: 'assistant', content: long }, ...msgs(3, { answers: false })], { keepTurns: 0 });
  const quote = out[0].content.match(/What was answered about them then: "(.*)"\./)[1];
  assert.strictEqual(quote.length, 300);
  assert.ok(!quote.includes('\n'));
  const plain = foldOldImages([{ role: 'user', content: 'a', images: [PNG] }], { keepTurns: 0 });
  assert.ok(!plain[0].content.includes('What was answered'));
});

test('foldOldImages: the total of kept pictures is limited to maxImages, the newest is kept', () => {
  const input = [
    { role: 'user', content: 'old', images: [PNG, PNG] },
    { role: 'user', content: 'mid', images: [PNG, PNG] },
    { role: 'user', content: 'new', images: [PNG, PNG, PNG] },
  ];
  const out = foldOldImages(input, { keepTurns: 3, maxImages: 4 });
  assert.strictEqual(out[2].images.length, 3);
  assert.strictEqual(out[1].images, undefined); // 3 + 2 > 4
  assert.strictEqual(out[0].images, undefined); // 3 + 2 + 2 > 4
  // the newest one is kept even when it alone is over the limit
  const big = foldOldImages([{ role: 'user', content: 'x', images: [PNG, PNG, PNG, PNG, PNG, PNG] }], { keepTurns: 3, maxImages: 4 });
  assert.strictEqual(big[0].images.length, 6);
});

test('foldOldImages with keepTurns 0 folds everything; a folded message stays folded when folded again', () => {
  const once = foldOldImages(msgs(2), { keepTurns: 0 });
  assert.ok(once.every((m) => m.images === undefined));
  const twice = foldOldImages(once, { keepTurns: 3 });
  assert.deepStrictEqual(twice, once);
});

test('foldOldImages leaves messages without pictures alone', () => {
  const input = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }];
  assert.deepStrictEqual(foldOldImages(input), input);
});

test('estimateTokens counts 1100 tokens per picture', () => {
  const base = estimateTokens([{ role: 'user', content: 'hello' }]);
  assert.strictEqual(estimateTokens([{ role: 'user', content: 'hello', images: [PNG, PNG] }]), base + 2200);
  assert.strictEqual(estimateTokens([{ role: 'user', content: 'hello', images: 'x' }]), base);
});

test('a JPEG picture is sent as image/jpeg, PNG as image/png, others as image/png', () => {
  const out = toOpenAi([{ role: 'user', content: 'hi', images: ['/9j/4AAQ', PNG, 'R0lGODlh', 'UklGRgAA', 'AAAA'] }]);
  const urls = out[0].content.slice(1).map((p) => p.image_url.url.split(';')[0]);
  assert.deepStrictEqual(urls, ['data:image/jpeg', 'data:image/png', 'data:image/gif', 'data:image/webp', 'data:image/png']);
});

test('ImageSize.fit: 1920x1080 is not shrunk, 3840x2160 is shrunk to at most 2.1 MP, a tall picture keeps the long side at most 2560', () => {
  assert.deepStrictEqual(ImageSize.fit(1920, 1080), { width: 1920, height: 1080 });
  const big = ImageSize.fit(3840, 2160);
  assert.ok(big.width * big.height <= 2100000);
  assert.ok(big.width < 3840 && big.height < 2160);
  const tall = ImageSize.fit(1280, 8000);
  assert.ok(Math.max(tall.width, tall.height) <= 2560);
  assert.ok(tall.height >= 2559 && tall.width >= 400);
  assert.strictEqual(ImageSize.MAX_PNG_B64, 4000000);
});

// ---- the engine: a picture goes to a model that can see only ----
function build(visionCheck, reply = () => ({ content: 'answer' })) {
  const seen = [];
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, managerModel: 'gemma4:12b', visionModel: 'llama:vision-x', maxPromptChars: 100000 }),
    dataDir: tmp(),
    chat: async (req, _s, opts) => { seen.push(req); return reply(req, opts); },
    visionCheck,
  });
  return { eng, seen };
}
const hasImages = (req) => req.messages.some((m) => Array.isArray(m.images) && m.images.length);

test('engine send: a picture with a model that cannot see gives the refusal, and no model is called', async () => {
  const checked = [];
  const { eng, seen } = build(async (model) => { checked.push(model); return 'no'; });
  const r = await eng.send('What is in this picture?', { attachments: [{ name: 'a.png', kind: 'image', data: PNG }] });
  assert.match(r.error, /cannot see pictures/);
  assert.deepStrictEqual(checked, ['gemma4:12b']);
  assert.strictEqual(seen.length, 0);
});

test('engine send: the vision model is checked too, and a picture it cannot see is refused before any call', async () => {
  const { eng, seen } = build(async (model) => (model === 'llama:vision-x' ? 'no' : 'yes'));
  const r = await eng.send('What is in this picture?', { attachments: [{ name: 'a.png', kind: 'image', data: PNG }] });
  assert.match(r.error, /llama:vision-x/);
  assert.strictEqual(seen.length, 0);
});

test('engine send: a picture with a model that can see reaches the chat with the picture', async () => {
  const { eng, seen } = build(async () => 'yes');
  await eng.send('What is in this picture?', { attachments: [{ name: 'a.png', kind: 'image', data: PNG }] });
  assert.ok(seen.length > 0);
  assert.ok(seen.some(hasImages));
});

test('engine send: the refusal text follows the language of the person', async () => {
  const { eng } = build(async () => 'no');
  const r = await eng.send('Что на картинке?', { attachments: [{ name: 'a.png', kind: 'image', data: PNG }] });
  assert.match(r.error, /не видит картинки/);
});

test('engine send without pictures does not ask the vision check', async () => {
  let asked = 0;
  const { eng, seen } = build(async () => { asked += 1; return 'no'; });
  await eng.send('just text');
  assert.strictEqual(asked, 0);
  assert.ok(seen.length > 0);
});

test('engine direct: a picture for a model that cannot see gives the refusal, and the chat is never called', async () => {
  const { eng, seen } = build(async () => 'no');
  const r = await eng.direct({ model: 'llama:plain', text: 'look', attachments: [{ name: 'p.png', kind: 'image', data: PNG }] }, () => {});
  assert.match(r.error, /cannot see pictures/);
  assert.strictEqual(seen.length, 0);
});

test('engine direct: a picture for a model that can see reaches the chat', async () => {
  const { eng, seen } = build(async () => 'yes');
  const r = await eng.direct({ model: 'llama:vision-x', text: 'look', attachments: [{ name: 'p.png', kind: 'image', data: PNG }] }, () => {});
  assert.ok(!r.error);
  assert.ok(hasImages(seen[0]));
});

test('engine direct: an old picture of the chat is folded when the model cannot see', async () => {
  let answer = 'yes';
  const { eng, seen } = build(async () => answer, () => ({ content: 'a sofa' }));
  await eng.direct({ model: 'llama:vision-x', text: 'first', attachments: [{ name: 'p.png', kind: 'image', data: PNG }] }, () => {});
  answer = 'no';
  await eng.direct({ model: 'llama:vision-x', text: 'second' }, () => {});
  const last = seen[seen.length - 1];
  assert.ok(!hasImages(last));
  assert.match(last.messages[1].content, /Earlier picture\(s\): 1, removed/);
  assert.match(last.messages[1].content, /What was answered about them then: "a sofa"/);
});

test('engine direct: no pictures anywhere means no vision check', async () => {
  let asked = 0;
  const { eng } = build(async () => { asked += 1; return 'no'; });
  await eng.direct({ model: 'llama:vision-x', text: 'hi' }, () => {});
  assert.strictEqual(asked, 0);
});
