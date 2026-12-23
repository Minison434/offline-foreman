'use strict';
// Бенч STT-моделей на образцах голоса: whisper-cli, замер времени, WER/CER, wake, фон.
// CLI: node tools/voice-bench.js --samples DIR [--dir DIR] [--threads 4,8] [--timeout MS] [--out F.json] [--md F.md] [--only NAME] [--bg-chunk SEC] [--note TEXT]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const lib = require('../src/main/voice/bench-lib');
const { pcmToWav } = require('../src/main/voice/samples');
const { detectWake } = require('../src/main/voice/wake');
const { findEngineFile } = require('../src/main/voice/stt');
const { defaultDir, DEFAULT_MANIFEST } = require('./voice-fetch');

/** Запуск процесса. Таймаут — child.kill() по PID, тогда timedOut: true. rssMb не меряем (null). */
function defaultRunner(cmd, args, { timeout }) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.resume();
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: out, code, ms: Date.now() - t0, rssMb: null, timedOut });
    });
  });
}

/** Один вызов whisper-cli. Ошибки не бросает — пишет в error. */
async function callStt(runner, { bin, model, wav, threads, timeoutMs }) {
  const args = ['-m', model, '-f', wav, '-l', 'ru', '-nt', '-t', String(threads)];
  let r;
  try {
    r = await runner(bin, args, { timeout: timeoutMs });
  } catch (e) {
    return { hypText: '', ms: 0, rssMb: null, error: String((e && e.message) || e) };
  }
  if (r.timedOut) return { hypText: '', ms: r.ms ?? timeoutMs, rssMb: r.rssMb ?? null, error: 'timeout', timeout: true };
  if (r.code !== 0) return { hypText: '', ms: r.ms ?? 0, rssMb: r.rssMb ?? null, error: `код ${r.code}` };
  return { hypText: lib.parseWhisperOutput(r.stdout), ms: r.ms, rssMb: r.rssMb ?? null };
}

function makeRecord(base, text, call) {
  const rec = {
    ...base,
    text,
    hypText: call.hypText,
    ms: call.ms,
    rssMb: call.rssMb,
    wer: lib.wer(text, call.hypText),
    cer: lib.cer(text, call.hypText),
    wakeMatched: !!detectWake(call.hypText).matched,
  };
  if (call.error) rec.error = call.error;
  if (call.timeout) rec.timeout = true;
  return rec;
}

function makeBgRecord(base, chunk, call) {
  const rec = {
    ...base,
    kind: 'bg',
    chunk,
    text: '',
    hypText: call.hypText,
    ms: call.ms,
    rssMb: call.rssMb,
    wer: null,
    cer: null,
    wakeMatched: !!detectWake(call.hypText).matched,
  };
  if (call.error) rec.error = call.error;
  if (call.timeout) rec.timeout = true;
  return rec;
}

/** Все образцы одной модели × потоки. items: [{id, kind, text, wav}]. */
async function benchCandidate({ model, modelPath, threads, bin, items, timeoutMs, runner, bgChunkSec, tmpRoot }) {
  const records = [];
  const base = { model, threads };
  for (const it of items) {
    if (it.kind !== 'bg') {
      const call = await callStt(runner, { bin, model: modelPath, wav: it.wav, threads, timeoutMs });
      records.push(makeRecord({ ...base, id: it.id, kind: it.kind }, it.text, call));
      continue;
    }
    const { sampleRate, pcm } = lib.readWav(fs.readFileSync(it.wav));
    const chunks = lib.sliceBackground(pcm, { sampleRate, chunkSec: bgChunkSec, hopSec: bgChunkSec });
    for (let i = 0; i < chunks.length; i++) {
      const wav = path.join(tmpRoot, `${it.id}-chunk-${i}.wav`);
      fs.writeFileSync(wav, pcmToWav(chunks[i], sampleRate));
      try {
        const call = await callStt(runner, { bin, model: modelPath, wav, threads, timeoutMs });
        records.push(makeBgRecord({ ...base, id: it.id }, i, call));
      } finally {
        fs.rmSync(wav, { force: true });
      }
    }
  }
  return records;
}

/**
 * Бенч всех моделей из манифеста (kind model, файл есть в dir) × потоки.
 * Возвращает {note, createdAt, skipped, runs:[{model, threads, summary, records}]}.
 */
async function runBench(opt = {}) {
  if (!opt.samplesDir) throw new Error('нужен samplesDir');
  const dir = opt.dir || defaultDir();
  const threads = Array.isArray(opt.threads) && opt.threads.length ? opt.threads : [4, 8];
  const timeoutMs = opt.timeoutMs || 60000;
  const runner = opt.runner || defaultRunner;
  const manifest = opt.manifest || JSON.parse(fs.readFileSync(DEFAULT_MANIFEST, 'utf8'));
  const bgChunkSec = opt.bgChunkSec || 3;
  const bin = findEngineFile(dir, 'whisper-cli.exe') || path.join(dir, 'whisper', 'whisper-cli.exe');

  const list = JSON.parse(fs.readFileSync(path.join(opt.samplesDir, 'samples.json'), 'utf8'));
  if (!Array.isArray(list)) throw new Error('samples.json: ожидался массив');
  const items = [];
  const skipped = [];
  for (const s of list) {
    if (!s || typeof s.id !== 'string') continue;
    const wav = path.join(opt.samplesDir, `${s.id}.wav`);
    if (!fs.existsSync(wav)) {
      skipped.push(`${s.id}: нет wav`);
      continue;
    }
    const kind = s.id.startsWith('wake-') ? 'wake' : s.id.startsWith('cmd-') ? 'cmd' : s.id.startsWith('bg-') ? 'bg' : null;
    if (!kind) {
      skipped.push(`${s.id}: неизвестный вид`);
      continue;
    }
    items.push({ id: s.id, kind, text: typeof s.text === 'string' ? s.text : '', wav });
  }
  if (!items.length) throw new Error('нет образцов с wav');

  const models = (manifest.items || []).filter(
    (it) => it.kind === 'model' && (!opt.only || it.name === opt.only) && it.file && fs.existsSync(path.join(dir, it.file)),
  );
  if (!models.length) throw new Error(`нет моделей в ${dir} (сначала voice-fetch)`);
  if (!fs.existsSync(bin)) throw new Error(`нет whisper-cli.exe: ${bin} (распакуй whisper-bin-x64.zip)`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vbench-'));
  const runs = [];
  try {
    for (const m of models) {
      for (const t of threads) {
        const records = await benchCandidate({
          model: m.name,
          modelPath: path.join(dir, m.file),
          threads: t,
          bin,
          items,
          timeoutMs,
          runner,
          bgChunkSec,
          tmpRoot,
        });
        runs.push({ model: m.name, threads: t, summary: lib.summarize(records), records });
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  return { note: opt.note || null, createdAt: new Date().toISOString(), skipped, runs };
}

function parseArgs(argv) {
  const o = { samples: null, dir: null, threads: [4, 8], timeout: 60000, out: null, md: null, only: null, bgChunk: 3, note: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === '--samples') o.samples = v();
    else if (a === '--dir') o.dir = v();
    else if (a === '--threads') o.threads = v().split(',').map(Number).filter((n) => n > 0);
    else if (a === '--timeout') o.timeout = Number(v());
    else if (a === '--out') o.out = v();
    else if (a === '--md') o.md = v();
    else if (a === '--only') o.only = v();
    else if (a === '--bg-chunk') o.bgChunk = Number(v());
    else if (a === '--note') o.note = v();
    else throw new Error(`неизвестный аргумент: ${a}`);
  }
  if (!o.samples) throw new Error('нужен --samples DIR');
  return o;
}

async function main(argv) {
  const o = parseArgs(argv);
  const report = await runBench({
    samplesDir: o.samples,
    dir: o.dir,
    threads: o.threads,
    timeoutMs: o.timeout,
    only: o.only,
    bgChunkSec: o.bgChunk,
    note: o.note,
  });
  if (o.out) fs.writeFileSync(o.out, JSON.stringify(report, null, 2), 'utf8');
  const md = lib.toMarkdown(report);
  if (o.md) fs.writeFileSync(o.md, md, 'utf8');
  process.stdout.write(md);
  if (report.skipped.length) process.stdout.write(`пропущено: ${report.skipped.join('; ')}\n`);
  return 0;
}

module.exports = { runBench, benchCandidate, callStt, defaultRunner, makeRecord, makeBgRecord, parseArgs };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(`ошибка: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
