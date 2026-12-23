'use strict';
// AudioWorklet для голосового захвата: режет входной моно-поток на кадры 20 мс и шлёт их в главный поток.
// Кадр = 320 сэмплов при 16 кГц. Работает только внутри AudioWorkletGlobalScope; в node модуль не падает.

// В worklet-скоупе AudioWorkletProcessor есть всегда; в node — заглушка, чтобы модуль грузился для тестов.
const WorkletBase = typeof AudioWorkletProcessor === 'function' ? AudioWorkletProcessor : class {};

const FRAME_MS = 20;

class VoiceCaptureProcessor extends WorkletBase {
  constructor() {
    super();
    const rate = typeof sampleRate === 'number' ? sampleRate : 16000;
    this._frameSize = Math.round((rate * FRAME_MS) / 1000);
    this._buf = new Float32Array(this._frameSize);
    this._fill = 0;
  }

  process(inputs) {
    const input = inputs && inputs[0] && inputs[0][0];
    if (!input) return true; // нет входа — ждём дальше
    let at = 0;
    while (at < input.length) {
      const take = Math.min(this._frameSize - this._fill, input.length - at);
      this._buf.set(input.subarray(at, at + take), this._fill);
      this._fill += take;
      at += take;
      if (this._fill === this._frameSize) {
        // отдаём копию, буфер переиспользуем
        this.port.postMessage(this._buf.slice(0));
        this._fill = 0;
      }
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') registerProcessor('voice-capture', VoiceCaptureProcessor);

if (typeof module !== 'undefined' && module.exports) module.exports = { VoiceCaptureProcessor };
