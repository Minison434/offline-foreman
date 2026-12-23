'use strict';
// Тесты набора проверок зрения. Сервер поднимается внутри теста (node:http), SSE-ответы как у OpenAI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'tools', 'visionbench');
const CASES = require(path.join(ROOT, 'cases.js'));
const IMG_DIR = path.join(ROOT, 'images');
const { score, parseAnswer } = require(path.join(ROOT, 'score.js'));
const { run, parseArgs, verdictOf } = require(path.join(ROOT, 'run.js'));

const PREFIX = 'data:image/png;base64,';

// base64 картинки -> id кейса
function imageMap() {
  const map = new Map();
  for (const c of CASES) {
    for (const name of c.images) {
      map.set(fs.readFileSync(path.join(IMG_DIR, name)).toString('base64'), c.id);
    }
  }
  return map;
}

function wrongOf(expect) {
  const keys = Object.keys(expect);
  const out = { ...expect };
  const k = keys[0];
  const v = expect[k];
  if (typeof v === 'number') out[k] = v + 1;
  else if (Array.isArray(v)) out[k] = ['НЕВЕРНО'];
  else out[k] = 'НЕВЕРНО';
  return out;
}

// Фейковый OpenAI-сервер.
// opts.answers: 'correct' | 'wrong' | 'prose'; opts.chat500: true -> HTTP 500 на chat;
// opts.images: значение images в /health; opts.cache: 'report' (prompt_tokens_details.cached_tokens) | 'none'.
function startFake(opts = {}) {
  const map = imageMap();
  const state = { chatCount: 0, seenSystem: new Set() };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const body = { status: 'ok' };
      if (opts.images !== undefined) body.images = opts.images;
      res.end(JSON.stringify(body));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end('no');
      return;
    }
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      state.chatCount++;
      if (opts.chat500) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
        return;
      }
      const body = JSON.parse(raw);
      assert.equal(body.stream, true);
      assert.deepEqual(body.stream_options, { include_usage: true });
      assert.equal(body.temperature, 0);
      assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
      const msgs = body.messages;
      let images = 0;
      let chars = 0;
      let caseId = null;
      for (const m of msgs) {
        const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
        for (const p of parts) {
          if (p.type === 'image_url') {
            images++;
            const b64 = p.image_url.url.slice(PREFIX.length);
            if (!caseId) caseId = map.get(b64) || null;
          } else if (p.type === 'text') chars += p.text.length;
        }
        if (typeof m.content === 'string') chars += m.content.length;
      }
      let answer = 'ok';
      if (images > 0 && caseId) {
        const c = CASES.find((x) => x.id === caseId);
        if (opts.answers === 'prose') answer = 'Не могу разобрать, это, похоже, интерфейс без ответа.';
        else if (opts.answers === 'wrong') answer = JSON.stringify(wrongOf(c.expect));
        else answer = JSON.stringify(c.expect);
      }
      const promptTokens = Math.ceil(chars / 4) + 1000 * images;
      let usage = { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 };
      if (opts.cache === 'report') {
        const sys = msgs[0] && msgs[0].role === 'system' ? JSON.stringify(msgs[0].content) : null;
        const cached = sys && state.seenSystem.has(sys) ? Math.floor(promptTokens * 0.9) : 0;
        if (sys) state.seenSystem.add(sys);
        usage = { ...usage, prompt_tokens_details: { cached_tokens: cached } };
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      const half = Math.ceil(answer.length / 2);
      const base = { id: 'x', object: 'chat.completion.chunk', model: 'fake' };
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: answer.slice(0, half) }, finish_reason: null }] });
      send({ ...base, choices: [{ index: 0, delta: { content: answer.slice(half) }, finish_reason: null }] });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      send({ ...base, choices: [], usage });
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        state,
        stop: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ---------- score() ----------

const C = (expect, ci = []) => ({ id: 'x', category: 'x', expect, ci });

test('score: 441-B/22 against 441/8022 fails', () => {
  const r = score(C({ code: '441-B/22' }), '{"code": "441/8022"}');
  assert.equal(r.pass, false);
  assert.equal(r.fields.code.pass, false);
});

test('score: string "8022" vs number 8022', () => {
  assert.equal(score(C({ n: 8022 }), '{"n": "8022"}').pass, true);
  assert.equal(score(C({ n: 8022 }), '{"n": 8022}').pass, true);
  assert.equal(score(C({ n: 8022 }), '{"n": "8 022"}').pass, true);
  assert.equal(score(C({ n: 8022 }), '{"n": "8\u00a0022"}').pass, true);
  assert.equal(score(C({ n: 8022 }), '{"n": "8023"}').pass, false);
  assert.equal(score(C({ n: 8022 }), '{"n": "8022 шт"}').pass, false);
  // строковое поле: число не принимаем
  assert.equal(score(C({ code: '8022' }), '{"code": 8022}').pass, false);
  assert.equal(score(C({ code: '8022' }), '{"code": "8022"}').pass, true);
});

test('score: arrays are set-equal, order does not matter, length must match', () => {
  const c = C({ red: ['Кэш сессий', 'Шлюз платежей', 'Хранилище файлов'] });
  assert.equal(score(c, '{"red": ["Хранилище файлов", "Кэш сессий", "Шлюз платежей"]}').pass, true);
  assert.equal(score(c, '{"red": ["кэш сессий", "шлюз платежей", "хранилище файлов"]}').pass, true);
  assert.equal(score(c, '{"red": ["Хранилище файлов", "Кэш сессий"]}').pass, false);
  assert.equal(score(c, '{"red": ["Хранилище файлов", "Кэш сессий", "Шлюз платежей", "Поиск"]}').pass, false);
  assert.equal(score(c, '{"red": ["Хранилище файлов", "Кэш сессий", "Поиск"]}').pass, false);
});

test('score: extra spaces are collapsed and trimmed', () => {
  const c = C({ name: 'Шлюз платежей' });
  assert.equal(score(c, '{"name": "   Шлюз    платежей  "}').pass, true);
  assert.equal(score(c, '{"name": "Шлюз\\nплатежей"}').pass, true);
  assert.equal(score(c, '{"name": "Шлюзплатежей"}').pass, false);
});

test('score: error code wrong case fails, ci field passes', () => {
  assert.equal(score(C({ code: 'ERR_PAYLOAD_7F3A' }), '{"code": "err_payload_7f3a"}').pass, false);
  assert.equal(score(C({ code: 'ERR_PAYLOAD_7F3A' }, ['code']), '{"code": "err_payload_7f3a"}').pass, true);
  assert.equal(score(C({ code: 'ERR_PAYLOAD_7F3A' }), '{"code": "ERR_PAYLOAD_7F3A"}').pass, true);
});

test('score: NFC normalisation of strings', () => {
  const decomposed = 'Ё'.normalize('NFD');
  assert.equal(score(C({ t: 'Ёж' }), `{"t": "${decomposed}ж"}`).pass, true);
});

test('score: no JSON gives no-json; missing field fails', () => {
  const r = score(C({ code: 'A' }), 'Я думаю, это ошибка номер А.');
  assert.equal(r.pass, false);
  assert.equal(r.reason, 'no-json');
  const m = score(C({ code: 'A', line: 3 }), '{"code": "A"}');
  assert.equal(m.pass, false);
  assert.equal(m.fields.line.pass, false);
});

test('parseAnswer: fences stripped, last parseable object wins', () => {
  assert.deepEqual(parseAnswer('```json\n{"code": "X"}\n```'), { code: 'X' });
  assert.deepEqual(parseAnswer('{"a": 1} и потом {"code": "Y"}'), { code: 'Y' });
  assert.deepEqual(parseAnswer('текст {"s": "}{"} конец {"ok": true}'), { ok: true });
  assert.equal(parseAnswer('нет скобок'), null);
  assert.equal(parseAnswer('{не json}'), null);
  assert.equal(parseAnswer('[1, 2]'), null);
});

test('verdictOf: unknown, reused, not-reused', () => {
  assert.equal(verdictOf({ cachedTokens: null }, { promptTokens: 100 }), 'unknown');
  assert.equal(verdictOf({ cachedTokens: 60 }, { promptTokens: 100 }), 'reused');
  assert.equal(verdictOf({ cachedTokens: 49 }, { promptTokens: 100 }), 'not-reused');
});

test('parseArgs: bad arguments are rejected', () => {
  assert.throws(() => parseArgs([]), /--url is required/);
  assert.throws(() => parseArgs(['--url', 'ftp://x/v1']), /protocol/);
  assert.throws(() => parseArgs(['--url', 'http://x/v1', '--repeat', '0']), /repeat/);
  assert.throws(() => parseArgs(['--url', 'http://x/v1', '--only', 'nope']), /unknown case id/);
  assert.throws(() => parseArgs(['--url', 'http://x/v1', '--bogus']), /unknown argument/);
  const o = parseArgs(['--url', 'http://127.0.0.1:8080/v1', '--only', 'big-en,big-ru', '--min-pass', '5']);
  assert.deepEqual(o.only, ['big-en', 'big-ru']);
  assert.equal(o.minPass, 5);
});

// ---------- набор ----------

test('every case has PNG files of the declared size and one html per image', () => {
  const ids = new Set();
  for (const c of CASES) {
    assert.ok(!ids.has(c.id), `duplicate id ${c.id}`);
    ids.add(c.id);
    assert.equal(c.html.length, c.images.length, `${c.id}: html count`);
    for (const name of c.images) {
      const file = path.join(IMG_DIR, name);
      assert.ok(fs.existsSync(file), `missing ${file}`);
      const buf = fs.readFileSync(file);
      assert.equal(buf.toString('hex', 1, 4), '504e47', `${name} is not PNG`);
      assert.equal(buf.readUInt32BE(16), c.width, `${name} width`);
      assert.equal(buf.readUInt32BE(20), c.height, `${name} height`);
    }
  }
  assert.equal(CASES.length, 20);
});

test('no question contains an expected string value (except listed choices)', () => {
  for (const c of CASES) {
    const q = c.question.toLowerCase();
    for (const [field, want] of Object.entries(c.expect)) {
      const values = Array.isArray(want) ? want : [want];
      for (const v of values) {
        if (typeof v !== 'string') continue;
        const choices = (c.choices && c.choices[field]) || [];
        if (choices.some((x) => x.toLowerCase() === v.toLowerCase())) continue;
        assert.ok(!q.includes(v.toLowerCase()), `${c.id}: question contains expected "${v}"`);
      }
    }
  }
});

test('fake server: all-correct gives passed === total (20)', async () => {
  const fake = await startFake({ answers: 'correct', images: true });
  try {
    const res = await run({ url: fake.url, noCacheTest: true, timeoutSec: 30 });
    assert.equal(res.summary.total, 20);
    assert.equal(res.summary.passed, 20, JSON.stringify(res.summary.failed));
    assert.equal(res.exitCode, 0);
    assert.equal(fake.state.chatCount, 40, 'one image and one text-only request per case');
    assert.equal(res.health.body.images, true);
  } finally {
    await fake.stop();
  }
});

test('fake server: wrong answers give passed 0, exit 0 (server answered)', async () => {
  const fake = await startFake({ answers: 'wrong', images: true });
  try {
    const res = await run({ url: fake.url, noCacheTest: true, timeoutSec: 30, minPass: 1 });
    assert.equal(res.summary.passed, 0);
    assert.equal(res.summary.failed.length, 20);
    assert.equal(res.exitCode, 3, 'min-pass 1 not reached');
  } finally {
    await fake.stop();
  }
});

test('fake server: prose without JSON gives no-json for every case', async () => {
  const fake = await startFake({ answers: 'prose', images: true });
  try {
    const res = await run({ url: fake.url, noCacheTest: true, timeoutSec: 30 });
    assert.equal(res.summary.passed, 0);
    for (const c of res.cases) assert.equal(c.reason, 'no-json', c.id);
    assert.equal(res.exitCode, 0);
  } finally {
    await fake.stop();
  }
});

test('fake server: HTTP 500 fails every case and exit code is 1', async () => {
  const fake = await startFake({ chat500: true, images: true });
  try {
    const res = await run({ url: fake.url, noCacheTest: true, timeoutSec: 30 });
    assert.equal(res.summary.passed, 0);
    assert.equal(res.cases.length, 20);
    for (const c of res.cases) {
      assert.equal(c.errorKind, 'http', c.id);
      assert.match(c.reason, /http-500/);
    }
    assert.equal(res.exitCode, 1);
  } finally {
    await fake.stop();
  }
});

test('unreachable server: every case fails with request error, exit code 1', async () => {
  const fake = await startFake({ images: true });
  const url = fake.url;
  await fake.stop();
  const res = await run({ url, noCacheTest: true, timeoutSec: 5, only: ['big-en', 'big-ru'] });
  assert.equal(res.summary.passed, 0);
  for (const c of res.cases) assert.equal(c.errorKind, 'request', c.id);
  assert.equal(res.exitCode, 1);
});

test('health images:false stops with exit 2 and no chat requests', async () => {
  const fake = await startFake({ images: false });
  try {
    const res = await run({ url: fake.url, noCacheTest: true });
    assert.equal(res.exitCode, 2);
    assert.equal(res.error, 'no-vision');
    assert.equal(res.cases.length, 0);
    assert.equal(fake.state.chatCount, 0);
  } finally {
    await fake.stop();
  }
});

test('health images:false with force runs the cases', async () => {
  const fake = await startFake({ images: false, answers: 'correct' });
  try {
    const res = await run({ url: fake.url, noCacheTest: true, force: true, only: ['big-en'] });
    assert.equal(res.exitCode, 0);
    assert.equal(res.summary.passed, 1);
    assert.ok(fake.state.chatCount > 0);
  } finally {
    await fake.stop();
  }
});

test('cache verdicts: server that reports cached_tokens', async () => {
  const fake = await startFake({ images: true, answers: 'correct', cache: 'report' });
  try {
    const res = await run({ url: fake.url, only: ['big-en'], timeoutSec: 30 });
    const byName = Object.fromEntries(res.cache.map((s) => [s.name, s]));
    assert.equal(byName.warm.verdict, undefined);
    assert.equal(byName.image.verdict, undefined);
    assert.equal(byName.textControl.verdict, 'reused');
    assert.equal(byName.textAfterImage.verdict, 'reused');
    assert.equal(byName.followUp.verdict, 'reused');
    assert.equal(byName.folded.verdict, 'reused');
    assert.equal(res.exitCode, 0);
  } finally {
    await fake.stop();
  }
});

test('cache verdicts: server that does not report cached tokens gives unknown', async () => {
  const fake = await startFake({ images: true, answers: 'correct', cache: 'none' });
  try {
    const res = await run({ url: fake.url, only: ['big-en'], timeoutSec: 30 });
    const verdicts = res.cache.filter((s) => 'verdict' in s).map((s) => s.verdict);
    assert.equal(verdicts.length, 4);
    for (const v of verdicts) assert.equal(v, 'unknown');
    for (const s of res.cache) assert.equal(s.cachedTokens, null, s.name);
  } finally {
    await fake.stop();
  }
});
