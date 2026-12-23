'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stt = require('../src/main/voice/stt');

async function withTmp(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-test-'));
  try {
    return await fn(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('buildWav: заголовок PCM16 моно, размер и данные', () => {
  const pcm = new Int16Array([1, -1, 300]);
  const wav = stt.buildWav(pcm, 16000);
  assert.strictEqual(wav.length, 44 + 6);
  assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
  assert.strictEqual(wav.readUInt32LE(4), 36 + 6);
  assert.strictEqual(wav.toString('ascii', 8, 12), 'WAVE');
  assert.strictEqual(wav.toString('ascii', 12, 16), 'fmt ');
  assert.strictEqual(wav.readUInt32LE(16), 16);
  assert.strictEqual(wav.readUInt16LE(20), 1); // PCM
  assert.strictEqual(wav.readUInt16LE(22), 1); // моно
  assert.strictEqual(wav.readUInt32LE(24), 16000);
  assert.strictEqual(wav.readUInt32LE(28), 32000);
  assert.strictEqual(wav.readUInt16LE(32), 2);
  assert.strictEqual(wav.readUInt16LE(34), 16);
  assert.strictEqual(wav.toString('ascii', 36, 40), 'data');
  assert.strictEqual(wav.readUInt32LE(40), 6);
  assert.strictEqual(wav.readInt16LE(44), 1);
  assert.strictEqual(wav.readInt16LE(46), -1);
  assert.strictEqual(wav.readInt16LE(48), 300);
});

test('buildWav: Buffer с PCM и своя частота', () => {
  const pcm = Buffer.alloc(8);
  const wav = stt.buildWav(pcm, 8000);
  assert.strictEqual(wav.length, 52);
  assert.strictEqual(wav.readUInt32LE(24), 8000);
  assert.strictEqual(wav.readUInt32LE(28), 16000);
  assert.ok(wav.subarray(44).equals(pcm));
});

test('findEngineFile: корень whisper/, whisper/Release/ и отсутствие', () => {
  return withTmp((base) => {
    fs.mkdirSync(path.join(base, 'whisper', 'Release'), { recursive: true });
    fs.writeFileSync(path.join(base, 'whisper', 'whisper-server.exe'), '');
    fs.writeFileSync(path.join(base, 'whisper', 'Release', 'whisper-cli.exe'), '');
    assert.strictEqual(stt.findEngineFile(base, 'whisper-server.exe'), path.resolve(base, 'whisper', 'whisper-server.exe'));
    assert.strictEqual(stt.findEngineFile(base, 'whisper-cli.exe'), path.resolve(base, 'whisper', 'Release', 'whisper-cli.exe'));
    assert.strictEqual(stt.findEngineFile(base, 'nope.exe'), null);
    assert.strictEqual(stt.findEngineFile(path.join(base, 'empty'), 'whisper-server.exe'), null);
  });
});

test('buildMultipart: поля file, response_format, temperature, language, prompt', () => {
  const wav = stt.buildWav(new Int16Array([5]));
  const { body, contentType } = stt.buildMultipart(wav, { language: 'ru', prompt: 'Марвин.' });
  const m = /boundary=(.+)$/.exec(contentType);
  assert.ok(m, 'boundary в contentType');
  assert.ok(contentType.startsWith('multipart/form-data; boundary='));
  const boundary = m[1];
  const text = body.toString('utf8');
  assert.ok(text.includes(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"`));
  assert.ok(text.includes('Content-Type: audio/wav'));
  assert.ok(text.includes('name="response_format"\r\n\r\njson\r\n'));
  assert.ok(text.includes('name="temperature"\r\n\r\n0\r\n'));
  assert.ok(text.includes('name="language"\r\n\r\nru\r\n'));
  assert.ok(text.includes('name="prompt"\r\n\r\nМарвин.\r\n'));
  assert.ok(body.includes(wav), 'WAV целиком в file-части');
  assert.ok(text.endsWith(`--${boundary}--\r\n`));
  assert.throws(() => stt.buildMultipart('не буфер', {}), /Buffer/);
});

test('parseInference: текст с обрезкой пробелов, ошибки', () => {
  assert.strictEqual(stt.parseInference('{"text":"  привет \\n"}'), 'привет');
  assert.throws(() => stt.parseInference('не json'), /не JSON/);
  assert.throws(() => stt.parseInference('{"x":1}'), /нет поля text/);
  assert.throws(() => stt.parseInference('null'), /нет поля text/);
});

test('transcribe: POST /inference на 127.0.0.1, multipart и разбор ответа', async () => {
  const calls = [];
  const httpPost = async (o) => {
    calls.push(o);
    return { status: 200, text: '{"text":" открой блокнот "}' };
  };
  const wav = stt.buildWav(new Int16Array([1, 2]));
  const text = await stt.transcribe({ port: 5555, wav, prompt: 'Марвин.', httpPost });
  assert.strictEqual(text, 'открой блокнот');
  assert.strictEqual(calls.length, 1);
  const c = calls[0];
  assert.strictEqual(c.port, 5555);
  assert.strictEqual(c.path, '/inference');
  assert.strictEqual(c.method, 'POST');
  assert.ok(c.headers['Content-Type'].startsWith('multipart/form-data; boundary='));
  assert.strictEqual(c.headers['Content-Length'], c.body.length);
  assert.ok(c.body.toString('utf8').includes('name="language"\r\n\r\nru\r\n'), 'язык по умолчанию ru');
});

test('transcribe: не 200 и плохой порт — ошибка', async () => {
  const wav = stt.buildWav(new Int16Array([1]));
  await assert.rejects(
    stt.transcribe({ port: 5555, wav, httpPost: async () => ({ status: 500, text: '' }) }),
    /ответил 500/,
  );
  await assert.rejects(stt.transcribe({ port: 0, wav, httpPost: async () => ({}) }), /порта/);
});
