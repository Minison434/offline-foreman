'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { floatToInt16, rmsOf, segmentToBuffer } = require('../src/renderer/voice');

test('floatToInt16: края и клип', () => {
  const out = floatToInt16(new Float32Array([0, 1, -1, 2, -2, 0.5]));
  assert.ok(out instanceof Int16Array);
  assert.strictEqual(out[0], 0);
  assert.strictEqual(out[1], 32767);
  assert.strictEqual(out[2], -32768);
  assert.strictEqual(out[3], 32767); // клип сверху
  assert.strictEqual(out[4], -32768); // клип снизу
  assert.strictEqual(out[5], Math.round(0.5 * 0x7fff));
});

test('floatToInt16: NaN → 0', () => {
  assert.strictEqual(floatToInt16(new Float32Array([NaN]))[0], 0);
});

test('segmentToBuffer: длина = 2*N байт', () => {
  const buf = segmentToBuffer(new Int16Array(160));
  assert.ok(buf instanceof ArrayBuffer);
  assert.strictEqual(buf.byteLength, 2 * 160);
});

test('segmentToBuffer: копия, а не вид на чужой буфер', () => {
  const big = new Int16Array([1, 2, 3, 4, 5]);
  const view = big.subarray(1, 3); // 2, 3
  const buf = segmentToBuffer(view);
  assert.strictEqual(buf.byteLength, 4);
  assert.deepStrictEqual(Array.from(new Int16Array(buf)), [2, 3]);
});

test('rmsOf: пусто и тишина', () => {
  assert.strictEqual(rmsOf(new Float32Array(0)), 0);
  assert.strictEqual(rmsOf(new Float32Array(320)), 0);
  assert.ok(Math.abs(rmsOf(new Float32Array([1, -1, 1, -1])) - 1) < 1e-9);
});

test('worklet режет вход на кадры по 320 сэмплов', () => {
  const posted = [];
  const registered = {};
  global.AudioWorkletProcessor = class {
    constructor() {
      this.port = { postMessage: (m) => posted.push(m) };
    }
  };
  global.registerProcessor = (name, cls) => {
    registered[name] = cls;
  };
  global.sampleRate = 16000;
  const modPath = require.resolve('../src/renderer/voice-worklet.js');
  delete require.cache[modPath];
  let mod;
  try {
    mod = require(modPath);
  } finally {
    delete global.AudioWorkletProcessor;
    delete global.registerProcessor;
    delete global.sampleRate;
  }
  assert.ok(registered['voice-capture'], 'processor зарегистрирован');
  assert.strictEqual(registered['voice-capture'], mod.VoiceCaptureProcessor);

  const p = new mod.VoiceCaptureProcessor();
  const chunk = new Float32Array(128).fill(0.5);
  for (let i = 0; i < 5; i++) p.process([[chunk]], [[]], {}); // 640 сэмплов
  assert.strictEqual(posted.length, 2);
  for (const m of posted) {
    assert.ok(m instanceof Float32Array);
    assert.strictEqual(m.length, 320);
    assert.strictEqual(m[0], 0.5);
  }
  // без входа process не падает
  assert.strictEqual(p.process([], [], {}), true);
});

test('worklet без registerProcessor и AudioWorkletProcessor — модуль грузится', () => {
  const modPath = require.resolve('../src/renderer/voice-worklet.js');
  delete require.cache[modPath];
  assert.strictEqual(typeof globalThis.registerProcessor, 'undefined');
  const mod = require(modPath);
  assert.strictEqual(typeof mod.VoiceCaptureProcessor, 'function');
});
