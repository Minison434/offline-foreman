'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createVad, rmsOf } = require('../src/renderer/voice');

const FRAME = 320; // 20 мс при 16 кГц

function silence(n) {
  return Array.from({ length: n }, () => new Float32Array(FRAME));
}

// синус амплитуды amp, n кадров подряд, фаза сквозная
function sine(n, amp = 0.3, startSample = 0) {
  const out = [];
  let s = startSample;
  for (let k = 0; k < n; k++) {
    const f = new Float32Array(FRAME);
    for (let i = 0; i < FRAME; i++, s++) f[i] = amp * Math.sin((2 * Math.PI * 200 * s) / 16000);
    out.push(f);
  }
  return out;
}

// прогон кадров, собрать все события
function run(vad, frames) {
  const events = [];
  for (const f of frames) {
    const ev = vad.push(f);
    if (ev) events.push(ev);
  }
  return events;
}

test('тишина → только null, событий нет', () => {
  const vad = createVad();
  assert.deepStrictEqual(run(vad, silence(200)), []);
});

test('1 с речи + 800 мс тишины → один start и один segment ≈1 с, pcm Int16', () => {
  const vad = createVad();
  const events = run(vad, [...sine(50), ...silence(40)]);
  assert.deepStrictEqual(events.map((e) => e.type), ['start', 'segment']);
  const seg = events[1];
  assert.strictEqual(seg.reason, 'pause');
  assert.ok(seg.pcm instanceof Int16Array);
  assert.ok(Math.abs(seg.durationMs - 1000) <= 20, `durationMs=${seg.durationMs}`);
  assert.strictEqual(seg.pcm.length, 16000);
});

test('щелчок 100 мс → ничего не отдаёт', () => {
  const vad = createVad();
  const events = run(vad, [...sine(5), ...silence(60)]);
  // start на старте речи возвращается всегда, а сегмента после щелчка нет
  assert.deepStrictEqual(events.map((e) => e.type), ['start']);
});

test('пауза 500 мс внутри фразы не режет', () => {
  const vad = createVad();
  const events = run(vad, [...sine(30), ...silence(25), ...sine(30, 0.3, 30 * FRAME), ...silence(40)]);
  const segs = events.filter((e) => e.type === 'segment');
  assert.strictEqual(segs.length, 1);
  // 30 + 25 + 30 кадров = 85 кадров по 20 мс, хвост тишины отрезан
  assert.ok(Math.abs(segs[0].durationMs - 1700) <= 20, `durationMs=${segs[0].durationMs}`);
});

test('пауза 700 мс режет фразу на два сегмента', () => {
  const vad = createVad();
  const events = run(vad, [...sine(30), ...silence(35), ...sine(30, 0.3, 30 * FRAME), ...silence(40)]);
  const segs = events.filter((e) => e.type === 'segment');
  assert.strictEqual(segs.length, 2);
});

test('20 с непрерывной речи → первый segment reason max ≈15000 мс', () => {
  const vad = createVad();
  const events = run(vad, sine(1000));
  const segs = events.filter((e) => e.type === 'segment');
  assert.ok(segs.length >= 1);
  assert.strictEqual(segs[0].reason, 'max');
  assert.ok(Math.abs(segs[0].durationMs - 15000) <= 20, `durationMs=${segs[0].durationMs}`);
});

test('reset сбрасывает незавершённый сегмент', () => {
  const vad = createVad();
  run(vad, sine(30)); // речь начата, сегмент не закрыт
  vad.reset();
  // после reset тишина — ничего, а новая речь даёт новый start
  assert.deepStrictEqual(run(vad, silence(100)), []);
  const events = run(vad, sine(5));
  assert.deepStrictEqual(events.map((e) => e.type), ['start']);
});

test('rmsOf: синус амплитуды 0.3 ≈ 0.3/√2', () => {
  const r = rmsOf(sine(1)[0]);
  assert.ok(Math.abs(r - 0.3 / Math.SQRT2) < 0.01, `rms=${r}`);
  assert.strictEqual(rmsOf(new Float32Array(0)), 0);
});
