'use strict';
// Голосовой захват: VAD по RMS, перевод во Int16 и упаковка сегмента для IPC.
// Чистая часть (module.exports) тестируется в node; DOM-часть — только в браузере (под typeof document).

const DEFAULTS = {
  frameMs: 20,
  threshold: 0.015, // RMS, с которого кадр считается речью
  minSpeechMs: 300, // короче — щелчок, отбрасываем
  endSilenceMs: 700, // тишина подряд, которая закрывает фразу
  maxSegmentMs: 15000, // потолок одного сегмента
  preRollMs: 200, // сколько тишины перед стартом речи добавлять в начало
};

const SAMPLE_RATE = 16000;

/** Float32 [-1..1] → Int16 с обрезкой за пределами диапазона. */
function floatToInt16(input) {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const x = Math.max(-1, Math.min(1, Number(input[i]) || 0));
    out[i] = x < 0 ? Math.round(x * 0x8000) : Math.round(x * 0x7fff);
  }
  return out;
}

/** RMS кадра. Пустой кадр → 0. */
function rmsOf(frame) {
  const n = frame ? frame.length : 0;
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const x = Number(frame[i]) || 0;
    s += x * x;
  }
  return Math.sqrt(s / n);
}

/** Int16Array → ArrayBuffer копией (для передачи через IPC). */
function segmentToBuffer(int16) {
  return int16.buffer.slice(int16.byteOffset, int16.byteOffset + int16.byteLength);
}

/** Склеивает куски Int16Array в один. */
function joinInt16(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Int16Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * VAD: кадры Float32 → события {type:'start'} и {type:'segment', pcm, durationMs, reason}.
 * reason: 'pause' — фраза закончилась паузой; 'max' — сегмент достиг maxSegmentMs.
 */
function createVad(opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const preRollFrames = Math.round(o.preRollMs / o.frameMs);
  const endSilenceFrames = Math.ceil(o.endSilenceMs / o.frameMs);
  const maxFrames = Math.floor(o.maxSegmentMs / o.frameMs);

  let state = 'silence'; // 'silence' | 'speech'
  let preroll = []; // Int16-кадры тишины перед речью (кольцо)
  let seg = []; // Int16-кадры текущего сегмента
  let voiced = 0; // число речевых кадров в сегменте
  let silenceRun = 0; // тишина подряд в конце сегмента

  function dropSegment() {
    state = 'silence';
    preroll = [];
    seg = [];
    voiced = 0;
    silenceRun = 0;
  }

  function makeSegment(frames, reason) {
    return {
      type: 'segment',
      pcm: joinInt16(frames),
      durationMs: frames.length * o.frameMs,
      reason,
    };
  }

  function push(frame) {
    const pcm = floatToInt16(frame);
    const loud = rmsOf(frame) >= o.threshold;

    if (state === 'silence') {
      if (!loud) {
        preroll.push(pcm);
        if (preroll.length > preRollFrames) preroll.shift();
        return null;
      }
      state = 'speech';
      seg = preroll.concat([pcm]);
      preroll = [];
      voiced = 1;
      silenceRun = 0;
      return { type: 'start' };
    }

    // речь
    seg.push(pcm);
    if (loud) {
      voiced++;
      silenceRun = 0;
    } else {
      silenceRun++;
    }

    if (seg.length >= maxFrames) {
      const out = makeSegment(seg, 'max');
      dropSegment();
      return out;
    }

    if (silenceRun >= endSilenceFrames) {
      const kept = seg.slice(0, seg.length - silenceRun); // хвост тишины режем
      const voicedMs = voiced * o.frameMs;
      dropSegment();
      if (voicedMs < o.minSpeechMs) return null; // щелчок
      return makeSegment(kept, 'pause');
    }
    return null;
  }

  function reset() {
    dropSegment();
  }

  return { push, reset };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createVad, floatToInt16, rmsOf, segmentToBuffer, joinInt16, DEFAULTS };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  // DOM: захват микрофона и отправка сегментов в main через hub.voice (кнопок в index.html нет).
  const VC = {
    rec: null, // { stream, ctx, node, vad, state }
  };

  function setState(rec, s) {
    if (rec.state === s) return;
    rec.state = s;
    hub.voice.state(s);
  }

  async function start() {
    if (VC.rec) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    try {
      await ctx.audioWorklet.addModule('voice-worklet.js');
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      ctx.close();
      throw e;
    }
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'voice-capture');
    // выход в нулевое усиление: чтобы граф worklet точно тянулся, звук в динамики не идёт
    const mute = ctx.createGain();
    mute.gain.value = 0;
    src.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);

    const rec = { stream, ctx, node, vad: createVad(), state: 'idle' };
    VC.rec = rec;
    node.port.onmessage = (e) => {
      if (VC.rec !== rec) return;
      const ev = rec.vad.push(e.data);
      if (!ev) return;
      if (ev.type === 'start') {
        setState(rec, 'speech');
      } else if (ev.type === 'segment') {
        hub.voice.segment(segmentToBuffer(ev.pcm), ev.durationMs);
        setState(rec, 'listening');
      }
    };
    setState(rec, 'listening');
  }

  function stop() {
    const rec = VC.rec;
    if (!rec) return;
    VC.rec = null;
    rec.node.port.onmessage = null;
    rec.stream.getTracks().forEach((t) => t.stop()); // значок микрофона гаснет
    try {
      rec.node.disconnect();
    } catch (_e) {
      // уже отключено
    }
    rec.ctx.close();
    hub.voice.state('idle');
  }

  window.voiceCapture = { start, stop };
}
