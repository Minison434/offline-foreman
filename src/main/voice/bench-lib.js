'use strict';
// Чистые функции бенча STT: нормализация, WER/CER, разбор вывода whisper, нарезка фона, агрегаты.
// Без fs и без зависимостей. Wake-проверку делает voice-bench.js (detectWake из wake.js).

const WER_MAX = 0.15;
const WAKE_MIN = 0.9;

/** Нижний регистр, ё→е, пунктуация в пробел, одиночные пробелы. */
function normText(s) {
  if (typeof s !== 'string') return '';
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Левенштейн по массивам (слова или символы). */
function levDist(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Пустой эталон: 0, если гипотеза тоже пуста, иначе 1.
function rate(refTokens, hypTokens) {
  if (refTokens.length === 0) return hypTokens.length === 0 ? 0 : 1;
  return levDist(refTokens, hypTokens) / refTokens.length;
}

const wordsOf = (t) => {
  const n = normText(t);
  return n ? n.split(' ') : [];
};
// Для CER пробелы не считаем.
const charsOf = (t) => Array.from(normText(t).replace(/ /g, ''));

function wer(ref, hyp) {
  return rate(wordsOf(ref), wordsOf(hyp));
}

function cer(ref, hyp) {
  return rate(charsOf(ref), charsOf(hyp));
}

// Строка вида "[00:00:00.000 --> 00:00:02.480]   текст"
const TS_LINE = /^\[\d{1,2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[.,]\d{3}\]\s*(.*)$/;
const SKIP_PREFIX = /^(whisper_|system_info:|main:)/;
// Служебные метки целиком в скобках: [BLANK_AUDIO], [МУЗЫКА].
const WHOLE_BRACKET = /^\[[^\]]*\]$/;

/** Разбор stdout whisper-cli: таймстамп-строки и голый текст (при -nt). */
function parseWhisperOutput(stdout) {
  if (typeof stdout !== 'string') return '';
  const parts = [];
  for (const raw of stdout.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || SKIP_PREFIX.test(line)) continue;
    const m = TS_LINE.exec(line);
    if (m) line = m[1].trim();
    if (!line || WHOLE_BRACKET.test(line)) continue;
    parts.push(line);
  }
  return parts.join(' ').trim();
}

/** Ответ сервера whisper: {"text": "..."}. Иначе ''. */
function parseWhisperJson(body) {
  if (typeof body !== 'string') return '';
  try {
    const o = JSON.parse(body);
    return o && typeof o.text === 'string' ? o.text.trim() : '';
  } catch {
    return '';
  }
}

/** Нарезка фона на куски. Хвост короче 1 с отбрасывается. */
function sliceBackground(pcm, { sampleRate = 16000, chunkSec = 3, hopSec = 3 } = {}) {
  if (!Buffer.isBuffer(pcm)) throw new TypeError('pcm должен быть Buffer');
  const chunk = Math.round(chunkSec * sampleRate) * 2;
  const hop = Math.round(hopSec * sampleRate) * 2;
  if (!(chunk > 0) || !(hop > 0)) throw new Error('chunkSec и hopSec должны быть > 0');
  const minLen = sampleRate * 2; // 1 с в байтах
  const out = [];
  for (let start = 0; start < pcm.length; start += hop) {
    const end = Math.min(start + chunk, pcm.length);
    if (end - start < minLen) break;
    out.push(pcm.subarray(start, end));
    if (end === pcm.length) break;
  }
  return out;
}

/** WAV → {sampleRate, pcm}. Нужен PCM16 моно, иначе throw. */
function readWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('не WAV');
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, Math.min(body + size, buf.length));
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt) throw new Error('нет чанка fmt');
  if (!data) throw new Error('нет чанка data');
  if (fmt.format !== 1 || fmt.channels !== 1 || fmt.bits !== 16) {
    throw new Error(`нужен PCM16 моно: format=${fmt.format} channels=${fmt.channels} bits=${fmt.bits}`);
  }
  return { sampleRate: fmt.sampleRate, pcm: data };
}

function sortedNums(arr) {
  return (Array.isArray(arr) ? arr : []).filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
}

function median(arr) {
  const a = sortedNums(arr);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Перцентиль, метод ближайшего ранга. */
function percentile(arr, p) {
  const a = sortedNums(arr);
  if (!a.length) return null;
  const idx = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[idx];
}

/**
 * Агрегаты по записям одного прогона. Запись: {kind:'wake'|'cmd'|'bg', wer, cer, ms, rssMb, wakeMatched, error?, timeout?}.
 */
function summarize(results) {
  const list = Array.isArray(results) ? results : [];
  const cmd = list.filter((r) => r.kind === 'cmd');
  const wake = list.filter((r) => r.kind === 'wake');
  const bg = list.filter((r) => r.kind === 'bg');
  const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  const lat = list.filter((r) => !r.error && !r.timeout && typeof r.ms === 'number').map((r) => r.ms);
  const rss = list.map((r) => r.rssMb).filter((x) => typeof x === 'number');
  return {
    calls: list.length,
    errors: list.filter((r) => r.error).length,
    timeouts: list.filter((r) => r.timeout).length,
    werAvg: avg(cmd.map((r) => r.wer)),
    cerAvg: avg(cmd.map((r) => r.cer)),
    wakeRate: wake.length ? wake.filter((r) => r.wakeMatched).length / wake.length : null,
    falseWake: bg.filter((r) => r.wakeMatched).length,
    bgChunks: bg.length,
    latencyMedianMs: median(lat),
    latencyP95Ms: percentile(lat, 95),
    rssPeakMb: rss.length ? Math.max(...rss) : null,
  };
}

/** Проходит пороги ТЗ: WER ≤ 15%, wake ≥ 90%. */
function passes(summary) {
  return summary.werAvg != null && summary.wakeRate != null && summary.werAvg <= WER_MAX && summary.wakeRate >= WAKE_MIN;
}

const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
const num = (x) => (x == null ? '—' : String(Math.round(x)));

/** report: {note, runs: [{model, threads, summary}]}. Markdown-таблица + строка порога на прогон. */
function toMarkdown(report) {
  const runs = Array.isArray(report.runs) ? report.runs : [];
  const lines = ['# Бенч STT', ''];
  if (report.note) lines.push(`Заметка: ${report.note}`, '');
  lines.push(
    '| модель | потоки | WER | CER | wake% | ложные/кусков | задержка med/p95 мс | RAM МБ |',
    '|---|---|---|---|---|---|---|---|',
  );
  for (const run of runs) {
    const s = run.summary || summarize(run.records || []);
    lines.push(
      `| ${run.model} | ${run.threads} | ${pct(s.werAvg)} | ${pct(s.cerAvg)} | ${pct(s.wakeRate)} | ${s.falseWake}/${s.bgChunks} | ${num(s.latencyMedianMs)}/${num(s.latencyP95Ms)} | ${num(s.rssPeakMb)} |`,
    );
  }
  lines.push('');
  for (const run of runs) {
    const s = run.summary || summarize(run.records || []);
    lines.push(`- ${run.model} ×${run.threads}: ${passes(s) ? 'проходит' : 'нет'} (WER ≤15%, wake ≥90%)`);
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  normText,
  levDist,
  wer,
  cer,
  parseWhisperOutput,
  parseWhisperJson,
  sliceBackground,
  readWav,
  median,
  percentile,
  summarize,
  passes,
  toMarkdown,
  WER_MAX,
  WAKE_MIN,
};
