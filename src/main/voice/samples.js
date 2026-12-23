'use strict';
// Сбор образцов голоса владельца. Чистая логика без electron.
// Аудио пишется на диск только после согласия (consent), только для id из плана и только в свою папку.

const fs = require('fs');
const path = require('path');
const DEFAULT_WAKE = require('./wake-words.json');

const SAMPLE_RATE = 16000;
const REPEATS = 15;
const SHORT_MAX_SEC = 15;
const BG_MAX_SEC = 30 * 60;
const MANIFEST = 'samples.json';

// Команды-образцы. Каждая обязана давать интент в quick/match.js (проверяет тест).
const COMMANDS = [
  'открой блокнот',
  'закрой калькулятор',
  'найди в интернете погоду в Киеве',
  'прокрути вниз',
  'прокрути вверх',
  'назад',
  'новая вкладка',
  'открой сайт github.com',
  'открой калькулятор',
  'закрой браузер',
  'прокрути вниз на две страницы',
  'пролистай вверх',
  'найди в гугле новости дня',
  'открой проводник',
  'запусти музыку',
  'закрой вкладку',
  'открой настройки',
  'включи телеграм',
  'вернись назад',
  'открой сайт википедия',
];

const LATIN = { 'дворецкий': 'dvoretsky', 'ассистент': 'assistent', 'джарвис': 'jarvis', 'моделька': 'modelka' };

function wakeList(wakeWords) {
  const src = wakeWords == null ? DEFAULT_WAKE : wakeWords;
  const arr = Array.isArray(src) ? src : (Array.isArray(src.words) ? src.words : []);
  return arr.map((w) => (typeof w === 'string' ? w : w && w.canon)).filter((w) => typeof w === 'string' && w);
}

/** План записи: 4 слова × 15 фраз «<слово>, <команда>», 20 команд, 1 фон. */
function buildPlan(wakeWords) {
  const words = wakeList(wakeWords);
  const plan = [];
  const pad = (n) => String(n).padStart(2, '0');
  words.forEach((word, i) => {
    const slug = LATIN[word] || `w${i + 1}`;
    for (let r = 0; r < REPEATS; r++) {
      const cmd = COMMANDS[(i * REPEATS + r) % COMMANDS.length];
      plan.push({ id: `wake-${slug}-${pad(r + 1)}`, kind: 'wake', text: `${word}, ${cmd}`, hint: '', maxSec: SHORT_MAX_SEC });
    }
  });
  COMMANDS.forEach((cmd, i) => {
    plan.push({ id: `cmd-${pad(i + 1)}`, kind: 'cmd', text: cmd, hint: '', maxSec: SHORT_MAX_SEC });
  });
  plan.push({ id: 'bg-01', kind: 'bg', text: '30 минут фона', hint: 'запись фона: тишина/музыка/разговор, без слов активации', maxSec: BG_MAX_SEC });
  return plan;
}

/** WAV (RIFF, PCM, моно, 16 бит) из int16 LE. */
function pcmToWav(pcm, sampleRate = SAMPLE_RATE) {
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

function createSamples({ dir, wakeWords } = {}) {
  if (!dir || typeof dir !== 'string') throw new Error('dir is required');
  const plan = buildPlan(wakeWords);
  const byId = new Map(plan.map((p) => [p.id, p]));
  let consent = false;

  const fileOf = (id) => path.join(dir, `${id}.wav`);

  function isDone(id) {
    try {
      return fs.statSync(fileOf(id)).isFile();
    } catch {
      return false;
    }
  }

  /** samples.json: эталонные тексты записанных образцов (для WER). */
  function writeManifest() {
    const done = plan.filter((p) => isDone(p.id)).map((p) => ({ id: p.id, text: p.text }));
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(done, null, 2), 'utf8');
  }

  function save(id, pcm) {
    if (!consent) throw new Error('no consent');
    const item = typeof id === 'string' ? byId.get(id) : undefined;
    if (!item) throw new Error('unknown sample id');
    if (!(pcm instanceof Uint8Array)) throw new Error('pcm must be a Buffer');
    if (pcm.length % 2 !== 0) throw new Error('pcm must be int16 LE');
    const sec = pcm.length / 2 / SAMPLE_RATE;
    if (sec > item.maxSec) throw new Error(`too long: ${sec.toFixed(1)} s, max ${item.maxSec} s`);
    fs.mkdirSync(dir, { recursive: true });
    const wav = pcmToWav(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), SAMPLE_RATE);
    fs.writeFileSync(fileOf(id), wav);
    writeManifest();
    return { id, bytes: wav.length };
  }

  function list() {
    return plan.map((p) => ({ id: p.id, done: isDone(p.id) }));
  }

  function count() {
    const l = list();
    return { done: l.filter((x) => x.done).length, total: l.length };
  }

  /** Удаляет только *.wav и samples.json прямо в dir; папку — только если она после этого пуста. */
  function deleteAll() {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let removed = 0;
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (!(e.name.endsWith('.wav') || e.name === MANIFEST)) continue;
      fs.unlinkSync(path.join(dir, e.name));
      removed++;
    }
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    return removed;
  }

  return {
    plan,
    grantConsent() { consent = true; },
    revokeConsent() { consent = false; },
    isOn: () => consent,
    save,
    list,
    count,
    deleteAll,
    writeManifest,
  };
}

module.exports = { buildPlan, pcmToWav, createSamples, COMMANDS, SAMPLE_RATE };
