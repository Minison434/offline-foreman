'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../src/main/voice/bench-lib');
const { pcmToWav } = require('../src/main/voice/samples');
const { runBench } = require('../tools/voice-bench');

const FIXTURE = path.join(__dirname, 'fixtures', 'whisper-cli-out.txt');

async function withTmp(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vbench-test-'));
  try {
    return await fn(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function pcmSec(sec) {
  return Buffer.alloc(Math.round(sec * 16000) * 2);
}

test('normText: регистр, ё→е, пунктуация, пробелы', () => {
  assert.strictEqual(lib.normText('  Ёлка,  РАСТЁТ!  '), 'елка растет');
  assert.strictEqual(lib.normText('кто-то: 3 штуки'), 'кто то 3 штуки');
  assert.strictEqual(lib.normText(null), '');
});

test('wer: готовые пары', () => {
  assert.strictEqual(lib.wer('открой блокнот', 'Открой, блокнот.'), 0);
  assert.strictEqual(lib.wer('ёлка растёт', 'елка растет'), 0);
  assert.strictEqual(lib.wer('открой блокнот', 'открой'), 0.5); // удаление
  assert.strictEqual(lib.wer('открой блокнот', 'открой блокнот сейчас'), 0.5); // вставка
  assert.strictEqual(lib.wer('открой блокнот', 'открой калькулятор'), 0.5); // замена
  assert.strictEqual(lib.wer('', ''), 0);
  assert.strictEqual(lib.wer('', 'что-то'), 1);
  assert.strictEqual(lib.wer('назад', ''), 1);
});

test('cer: готовые пары', () => {
  assert.strictEqual(lib.cer('назад', 'назад'), 0);
  assert.strictEqual(lib.cer('кот', 'кит'), 1 / 3); // замена
  assert.strictEqual(lib.cer('кот', 'кодт'), 1 / 3); // вставка
  assert.strictEqual(lib.cer('кот', 'ко'), 1 / 3); // удаление
  assert.strictEqual(lib.cer('', ''), 0);
  assert.strictEqual(lib.cer('', 'а'), 1);
});

test('sliceBackground: длина, число кусков, хвост < 1 с отброшен', () => {
  const chunks = lib.sliceBackground(pcmSec(9.5), { sampleRate: 16000, chunkSec: 3, hopSec: 3 });
  assert.strictEqual(chunks.length, 3);
  for (const c of chunks) assert.strictEqual(c.length, 3 * 16000 * 2);
  const four = lib.sliceBackground(pcmSec(12), { sampleRate: 16000, chunkSec: 3, hopSec: 3 });
  assert.strictEqual(four.length, 4);
  // хвост 9..10.5 с = 1.5 с, не короче 1 с — остаётся
  const tail = lib.sliceBackground(pcmSec(10.5), { sampleRate: 16000, chunkSec: 3, hopSec: 3 });
  assert.strictEqual(tail.length, 4);
  assert.strictEqual(tail[3].length, Math.round(1.5 * 16000) * 2);
});

test('readWav / pcmToWav: круг сохраняет PCM и частоту', () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const wav = pcmToWav(pcm, 16000);
  const { sampleRate, pcm: back } = lib.readWav(wav);
  assert.strictEqual(sampleRate, 16000);
  assert.deepStrictEqual(Buffer.from(back), pcm);
});

test('readWav: не моно/не PCM16 — throw', () => {
  const wav = pcmToWav(Buffer.alloc(4), 16000);
  wav.writeUInt16LE(2, 22); // стерео
  assert.throws(() => lib.readWav(wav), /PCM16 моно/);
  assert.throws(() => lib.readWav(Buffer.from('nope')), /не WAV/);
});

test('parseWhisperOutput: фикстура whisper-cli', () => {
  const out = fs.readFileSync(FIXTURE, 'utf8');
  assert.strictEqual(lib.parseWhisperOutput(out), 'эй, открой блокнот ёлка растёт');
});

test('parseWhisperOutput: голые строки при -nt, служебные строки отброшены', () => {
  assert.strictEqual(lib.parseWhisperOutput('whisper_print_timings: x\nПривет мир\n[BLANK_AUDIO]\n\n'), 'Привет мир');
  assert.strictEqual(lib.parseWhisperOutput(''), '');
});

test('parseWhisperJson: {"text"} и мусор', () => {
  assert.strictEqual(lib.parseWhisperJson('{"text":"  открой блокнот  "}'), 'открой блокнот');
  assert.strictEqual(lib.parseWhisperJson('{"text":5}'), '');
  assert.strictEqual(lib.parseWhisperJson('не json'), '');
});

test('median / percentile', () => {
  assert.strictEqual(lib.median([3, 1, 2]), 2);
  assert.strictEqual(lib.median([1, 2, 3, 4]), 2.5);
  assert.strictEqual(lib.median([]), null);
  assert.strictEqual(lib.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.strictEqual(lib.percentile([], 95), null);
});

test('runBench с поддельным runner: агрегаты и markdown', () => withTmp(async (base) => {
  const samplesDir = path.join(base, 'samples');
  const dir = path.join(base, 'voice');
  fs.mkdirSync(samplesDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'whisper'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'whisper', 'whisper-cli.exe'), '');
  fs.writeFileSync(path.join(dir, 'ggml-test.bin'), 'x');
  fs.writeFileSync(path.join(samplesDir, 'samples.json'), JSON.stringify([
    { id: 'wake-dvoretsky-01', text: 'дворецкий, открой блокнот' },
    { id: 'cmd-01', text: 'открой блокнот' },
    { id: 'bg-01', text: '30 минут фона' },
  ]));
  fs.writeFileSync(path.join(samplesDir, 'wake-dvoretsky-01.wav'), pcmToWav(pcmSec(1)));
  fs.writeFileSync(path.join(samplesDir, 'cmd-01.wav'), pcmToWav(pcmSec(1)));
  fs.writeFileSync(path.join(samplesDir, 'bg-01.wav'), pcmToWav(pcmSec(12)));
  const manifest = {
    items: [{ name: 'ggml-test', file: 'ggml-test.bin', url: 'https://huggingface.co/x/y', size: null, sha256: '', license: 'MIT', source: '', kind: 'model', note: '' }],
  };
  const calls = [];
  const runner = async (cmd, args) => {
    const wav = path.basename(args[args.indexOf('-f') + 1]);
    calls.push(wav);
    let text = '';
    if (wav === 'wake-dvoretsky-01.wav') text = '[00:00:00.000 --> 00:00:02.000]   дворецкий, открой блокнот';
    else if (wav === 'cmd-01.wav') text = 'открой блокнот';
    else if (wav === 'bg-01-chunk-2.wav') text = 'дворецкий открой';
    else text = '[BLANK_AUDIO]';
    return { stdout: text, code: 0, ms: 100, rssMb: null, timedOut: false };
  };
  const rep = await runBench({ samplesDir, dir, threads: [4], manifest, runner, bgChunkSec: 3 });
  assert.strictEqual(rep.runs.length, 1);
  const s = rep.runs[0].summary;
  assert.strictEqual(s.werAvg, 0);
  assert.strictEqual(s.cerAvg, 0);
  assert.strictEqual(s.wakeRate, 1);
  assert.strictEqual(s.bgChunks, 4);
  assert.strictEqual(s.falseWake, 1);
  assert.strictEqual(s.latencyMedianMs, 100);
  assert.strictEqual(s.rssPeakMb, null);
  const md = lib.toMarkdown({ note: 'тест', runs: rep.runs });
  assert.match(md, /\| модель \| потоки \| WER/);
  assert.match(md, /\| ggml-test \| 4 \| 0\.0% \| 0\.0% \| 100\.0% \| 1\/4 \|/);
  assert.match(md, /ggml-test ×4: проходит/);
  assert.match(md, /Заметка: тест/);
  // временный каталог с кусками должен быть удалён (в runBench его нет в результате)
  assert.strictEqual(calls.length, 2 + 4);
}));

test('runBench: таймаут пишется как timeout, ошибка кода не роняет прогон', () => withTmp(async (base) => {
  const samplesDir = path.join(base, 'samples');
  const dir = path.join(base, 'voice');
  fs.mkdirSync(samplesDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'whisper'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'whisper', 'whisper-cli.exe'), '');
  fs.writeFileSync(path.join(dir, 'ggml-test.bin'), 'x');
  fs.writeFileSync(path.join(samplesDir, 'samples.json'), JSON.stringify([
    { id: 'cmd-01', text: 'назад' },
    { id: 'cmd-02', text: 'назад' },
  ]));
  fs.writeFileSync(path.join(samplesDir, 'cmd-01.wav'), pcmToWav(pcmSec(1)));
  fs.writeFileSync(path.join(samplesDir, 'cmd-02.wav'), pcmToWav(pcmSec(1)));
  const manifest = {
    items: [{ name: 'ggml-test', file: 'ggml-test.bin', url: 'https://huggingface.co/x/y', size: null, sha256: '', license: 'MIT', source: '', kind: 'model', note: '' }],
  };
  const runner = async (cmd, args) => {
    const wav = path.basename(args[args.indexOf('-f') + 1]);
    if (wav === 'cmd-01.wav') return { stdout: '', code: null, ms: 60000, rssMb: null, timedOut: true };
    return { stdout: '', code: 3, ms: 5, rssMb: null, timedOut: false };
  };
  const rep = await runBench({ samplesDir, dir, threads: [8], manifest, runner });
  const recs = rep.runs[0].records;
  assert.strictEqual(recs[0].timeout, true);
  assert.strictEqual(recs[1].error, 'код 3');
  assert.strictEqual(rep.runs[0].summary.timeouts, 1);
  assert.strictEqual(rep.runs[0].summary.errors, 2);
}));
