'use strict';
// STT через whisper-server (whisper.cpp). WAV и multipart собираются в памяти, на диск аудио не пишется.
// Ходим только на 127.0.0.1.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

/** WAV PCM16 моно: 44-байтный заголовок + данные (LE int16). */
function buildWav(pcm, sampleRate = 16000) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // моно
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // бит
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Ищет файл движка: dir/whisper/name, потом dir/whisper/Release/name (zip распаковывается с Release\). */
function findEngineFile(dir, name) {
  const roots = [path.join(dir, 'whisper'), path.join(dir, 'whisper', 'Release')];
  for (const root of roots) {
    const f = path.join(root, name);
    try {
      if (fs.statSync(f).isFile()) return path.resolve(f);
    } catch {
      /* нет в этой папке — дальше */
    }
  }
  return null;
}

/** multipart для POST /inference: file=audio.wav + response_format, temperature, language, prompt. */
function buildMultipart(wavBuf, fields = {}) {
  if (!Buffer.isBuffer(wavBuf)) throw new Error('wav должен быть Buffer');
  const boundary = `----hubstt${crypto.randomBytes(12).toString('hex')}`;
  const head = (name, extra = '') => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n`;
  const parts = [
    Buffer.from(`${head('file', '; filename="audio.wav"')}Content-Type: audio/wav\r\n\r\n`, 'utf8'),
    wavBuf,
    Buffer.from('\r\n', 'utf8'),
  ];
  const text = [
    ['response_format', 'json'],
    ['temperature', '0'],
    ['language', fields.language ?? ''],
    ['prompt', fields.prompt ?? ''],
  ];
  for (const [k, v] of text) parts.push(Buffer.from(`${head(k)}\r\n${String(v)}\r\n`, 'utf8'));
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Разбор ответа whisper-server: берём text, обрезаем пробелы. */
function parseInference(jsonText) {
  let obj;
  try {
    obj = JSON.parse(jsonText);
  } catch {
    throw new Error('ответ whisper-server не JSON');
  }
  if (!obj || typeof obj.text !== 'string') throw new Error('в ответе whisper-server нет поля text');
  return obj.text.trim();
}

/** HTTP на 127.0.0.1. Резолвит {status, text}; ошибка сети или таймаут — reject. */
function httpRequest({ port, path: p = '/', method = 'GET', headers = {}, body = null, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('таймаут запроса к whisper-server')));
    if (body) req.write(body);
    req.end();
  });
}

/** Расшифровка WAV-буфера через whisper-server на порту port. Возвращает строку текста. */
async function transcribe({ port, wav, prompt = '', language = 'ru', httpPost = httpRequest, timeoutMs = 30000 }) {
  if (!Number.isInteger(port) || port <= 0) throw new Error('нет порта whisper-server');
  const { body, contentType } = buildMultipart(wav, { language, prompt });
  const res = await httpPost({
    port,
    path: '/inference',
    method: 'POST',
    headers: { 'Content-Type': contentType, 'Content-Length': body.length },
    body,
    timeoutMs,
  });
  if (!res || res.status !== 200) throw new Error(`whisper-server ответил ${res ? res.status : 'пусто'}`);
  return parseInference(res.text);
}

module.exports = { buildWav, findEngineFile, buildMultipart, parseInference, transcribe, httpRequest };
