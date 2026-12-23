'use strict';
// Контроллер голоса на подменах: сайдкар, конвейер, шорткаты, отправка окну и таймеры. Electron не нужен.
const test = require('node:test');
const assert = require('node:assert');
const { createVoiceRuntime, modelFile } = require('../src/main/voice/runtime');

// Сайдкар: start можно удерживать (hold) и завершить вручную.
function fakeSidecar(file, opts = {}) {
  const sc = {
    file,
    stopped: 0,
    transcribed: [],
    startCalls: 0,
    resolveStart: null,
    rejectStart: null,
    start() {
      sc.startCalls++;
      if (opts.fail) return Promise.reject(new Error('boom'));
      if (opts.hold) {
        return new Promise((res, rej) => { sc.resolveStart = res; sc.rejectStart = rej; });
      }
      return Promise.resolve();
    },
    stop() { sc.stopped++; },
    async transcribe(pcm, o) { sc.transcribed.push([pcm, o]); return 'текст'; },
  };
  return sc;
}

function fakePipeline(pd) {
  const p = {
    pd,
    active: null,
    armed: 0,
    segments: [],
    setActive(on) { p.active = !!on; },
    armForce() { p.armed++; },
    onSegment(buf, ms) { p.segments.push([buf, ms]); },
    state: () => 'idle',
    fireState(s) { pd.onState(s); },
    fireEvent(ev) { pd.onEvent(ev); },
  };
  return p;
}

function fakeShortcuts(cb) {
  return {
    cb,
    registers: 0,
    unregisters: 0,
    register() { this.registers++; return { force: true, stop: true }; },
    unregister() { this.unregisters++; },
  };
}

function harness(opts = {}) {
  const settings = { voiceEnabled: true, voiceSttModel: 'turbo', ...(opts.settings || {}) };
  const sent = [];
  const timers = new Map();
  let tid = 0;
  const made = { sidecars: [], pipelines: [], shortcuts: [] };
  let tasksStopped = 0;
  const h = { settings, sent, timers, made, stopTasks: () => tasksStopped, sidecarOpts: opts.sidecar || {} };
  const deps = {
    getSettings: () => settings,
    makeSidecar: (file) => {
      const sc = fakeSidecar(file, h.sidecarOpts);
      made.sidecars.push(sc);
      return sc;
    },
    makePipeline: (pd) => {
      const p = fakePipeline(pd);
      made.pipelines.push(p);
      return p;
    },
    makeShortcuts: (cb) => {
      const s = fakeShortcuts(cb);
      made.shortcuts.push(s);
      return s;
    },
    send: (ch, payload) => {
      if (opts.sendThrows) throw new Error('окно закрыто');
      sent.push([ch, payload]);
    },
    stopTask: () => { tasksStopped++; },
    setTimer: (fn, ms) => { const id = ++tid; timers.set(id, { fn, ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    ...(opts.deps || {}),
  };
  h.rt = createVoiceRuntime(deps);
  h.fireTimers = () => {
    for (const [id, t] of [...timers.entries()]) {
      timers.delete(id);
      t.fn();
    }
  };
  h.sends = (ch) => sent.filter((x) => x[0] === ch).map((x) => x[1]);
  return h;
}

test('modelFile: turbo -> large-v3-turbo q5_0', () => {
  assert.strictEqual(modelFile('turbo'), 'ggml-large-v3-turbo-q5_0.bin');
});

test('modelFile: small -> small q5_1', () => {
  assert.strictEqual(modelFile('small'), 'ggml-small-q5_1.bin');
});

test('modelFile: без имени и неизвестное имя — turbo', () => {
  assert.strictEqual(modelFile(undefined), 'ggml-large-v3-turbo-q5_0.bin');
  assert.strictEqual(modelFile('huge'), 'ggml-large-v3-turbo-q5_0.bin');
});

test('applySettings(true) регистрирует шорткаты один раз', () => {
  const h = harness();
  h.rt.applySettings({ voiceEnabled: true });
  h.rt.applySettings({ voiceEnabled: true });
  assert.strictEqual(h.made.shortcuts.length, 1);
  assert.strictEqual(h.made.shortcuts[0].registers, 1);
});

test('applySettings(false) гасит микрофон и снимает шорткаты', async () => {
  const h = harness();
  h.rt.applySettings({ voiceEnabled: true });
  await h.rt.start();
  h.settings.voiceEnabled = false;
  h.rt.applySettings({ voiceEnabled: false });
  assert.strictEqual(h.made.sidecars[0].stopped, 1);
  assert.strictEqual(h.made.shortcuts[0].unregisters, 1);
  assert.strictEqual(h.rt.status().listening, false);
});

test('start без voiceEnabled — отказ, сайдкар не запущен', async () => {
  const h = harness({ settings: { voiceEnabled: false } });
  const r = await h.rt.start();
  assert.deepStrictEqual(r, { ok: false, error: 'voice-disabled' });
  assert.strictEqual(h.made.sidecars.length, 0);
});

test('start: микрофон уже listening во время sidecar.start', async () => {
  const h = harness({ sidecar: { hold: true } });
  const p = h.rt.start();
  assert.strictEqual(h.rt.micAllowed(), true);
  assert.strictEqual(h.rt.status().listening, true);
  h.made.sidecars[0].resolveStart();
  const r = await p;
  assert.deepStrictEqual(r, { ok: true });
});

test('start выбирает модель по voiceSttModel и шлёт start', async () => {
  const h = harness({ settings: { voiceSttModel: 'small' } });
  const r = await h.rt.start();
  assert.deepStrictEqual(r, { ok: true });
  assert.strictEqual(h.made.sidecars[0].file, 'ggml-small-q5_1.bin');
  assert.deepStrictEqual(h.sends('voice:control'), ['start']);
  assert.strictEqual(h.made.pipelines[0].active, true);
});

test('pipeline.transcribe идёт в сайдкар', async () => {
  const h = harness();
  await h.rt.start();
  const pd = h.made.pipelines[0].pd;
  const text = await pd.transcribe(new Int16Array(4), { language: 'ru' });
  assert.strictEqual(text, 'текст');
  assert.strictEqual(h.made.sidecars[0].transcribed.length, 1);
});

test('сбой sidecar.start — всё погашено, ошибка в status', async () => {
  const h = harness({ sidecar: { fail: true } });
  const r = await h.rt.start();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'Не удалось запустить распознавание');
  assert.strictEqual(h.made.sidecars[0].stopped, 1);
  assert.strictEqual(h.rt.status().listening, false);
  assert.strictEqual(h.rt.status().error, 'Не удалось запустить распознавание');
  assert.deepStrictEqual(h.sends('voice:control'), ['stop']);
});

test('stop гасит сайдкар, шлёт stop, идемпотентно', async () => {
  const h = harness();
  await h.rt.start();
  h.rt.stop();
  h.rt.stop();
  assert.strictEqual(h.made.sidecars[0].stopped, 1);
  assert.strictEqual(h.made.pipelines[0].active, false);
  assert.deepStrictEqual(h.sends('voice:control'), ['start', 'stop']);
  assert.strictEqual(h.rt.status().state, 'idle');
  assert.strictEqual(h.rt.status().listening, false);
});

test('stop во время старта отменяет: нет start, результат stopped', async () => {
  const h = harness({ sidecar: { hold: true } });
  const p = h.rt.start();
  h.rt.stop();
  h.made.sidecars[0].resolveStart();
  const r = await p;
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(h.sends('voice:control'), ['stop']);
  assert.strictEqual(h.made.pipelines.length, 0);
  assert.strictEqual(h.rt.micAllowed(), false);
});

test('onSegment при выключенном микрофоне не доходит до конвейера', async () => {
  const h = harness();
  await h.rt.start();
  h.rt.stop();
  h.rt.onSegment(new Int16Array(2), 100);
  assert.strictEqual(h.made.pipelines[0].segments.length, 0);
});

test('onSegment при открытом микрофоне уходит в конвейер', async () => {
  const h = harness();
  await h.rt.start();
  h.rt.onSegment(new Int16Array(2), 100);
  assert.strictEqual(h.made.pipelines[0].segments.length, 1);
});

test('forceOnce при выключенном голосе — ошибка и статус', async () => {
  const h = harness({ settings: { voiceEnabled: false } });
  const r = await h.rt.forceOnce();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(h.rt.status().error, 'Голос выключен');
  assert.strictEqual(h.made.sidecars.length, 0);
});

test('forceOnce при открытом микрофоне — armForce и beep forced', async () => {
  const h = harness();
  await h.rt.start();
  const r = await h.rt.forceOnce();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(h.made.pipelines[0].armed, 1);
  assert.deepStrictEqual(h.sends('voice:beep'), ['forced']);
  assert.strictEqual(h.rt.status().listening, true);
  assert.strictEqual(h.rt.status().oneShot, false);
});

test('forceOnce при закрытом микрофоне — oneShot, после forced и покоя микрофон гаснет', async () => {
  const h = harness();
  const r = await h.rt.forceOnce();
  assert.strictEqual(r.ok, true);
  const pl = h.made.pipelines[0];
  assert.strictEqual(pl.armed, 1);
  assert.strictEqual(h.rt.status().oneShot, true);
  pl.fireState('executing');
  pl.fireEvent({ type: 'forced' });
  assert.strictEqual(h.rt.micAllowed(), true);
  pl.fireState('listening');
  assert.strictEqual(h.rt.micAllowed(), false);
  assert.strictEqual(h.made.sidecars[0].stopped, 1);
  assert.deepStrictEqual(h.sends('voice:control'), ['start', 'stop']);
});

test('forceOnce oneShot: страховочный таймер 12 с гасит микрофон без forced', async () => {
  const h = harness();
  await h.rt.forceOnce();
  const t = [...h.timers.values()];
  assert.ok(t.some((x) => x.ms === 12000));
  h.fireTimers();
  assert.strictEqual(h.rt.micAllowed(), false);
  assert.strictEqual(h.made.sidecars[0].stopped, 1);
});

test('обычный start после stop: forced не гасит микрофон', async () => {
  const h = harness();
  await h.rt.start();
  h.rt.stop();
  await h.rt.start();
  h.made.pipelines[1].fireEvent({ type: 'forced' });
  h.made.pipelines[1].fireState('listening');
  assert.strictEqual(h.rt.micAllowed(), true);
});

test('hardStop: stopTask и beep stop, микрофон не гаснет', async () => {
  const h = harness();
  await h.rt.start();
  h.rt.hardStop();
  assert.strictEqual(h.stopTasks(), 1);
  assert.deepStrictEqual(h.sends('voice:beep'), ['stop']);
  assert.strictEqual(h.rt.micAllowed(), true);
  assert.strictEqual(h.made.sidecars[0].stopped, 0);
});

test('micAllowed: false при voiceEnabled false даже при listening', async () => {
  const h = harness();
  await h.rt.start();
  h.settings.voiceEnabled = false;
  assert.strictEqual(h.rt.status().listening, true);
  assert.strictEqual(h.rt.micAllowed(), false);
});

test('onFail шорткатов попадает в status.error без падения', () => {
  const h = harness();
  h.rt.applySettings({ voiceEnabled: true });
  assert.doesNotThrow(() => h.made.shortcuts[0].cb.onFail('Не удалось занять Shift+Alt+Z'));
  assert.strictEqual(h.rt.status().error, 'Не удалось занять Shift+Alt+Z');
  assert.ok(h.sends('voice:status').length >= 1);
});

test('событие wake шлёт beep wake', async () => {
  const h = harness();
  await h.rt.start();
  h.made.pipelines[0].fireEvent({ type: 'wake' });
  assert.deepStrictEqual(h.sends('voice:beep'), ['wake']);
});

test('forced без oneShot не гасит микрофон', async () => {
  const h = harness();
  await h.rt.start();
  h.made.pipelines[0].fireEvent({ type: 'forced' });
  h.made.pipelines[0].fireState('listening');
  assert.strictEqual(h.rt.micAllowed(), true);
});

test('статус публикуется при изменении', async () => {
  const h = harness();
  await h.rt.start();
  const st = h.sends('voice:status');
  assert.ok(st.length >= 1);
  assert.strictEqual(st[st.length - 1].listening, true);
  assert.strictEqual(st[st.length - 1].enabled, true);
});

test('падение send не роняет рантайм', async () => {
  const h = harness({ sendThrows: true });
  const r = await h.rt.start();
  assert.deepStrictEqual(r, { ok: true });
  assert.doesNotThrow(() => h.rt.stop());
});

test('ошибка deps.stopTask попадает в status.error', () => {
  const h = harness({ deps: { stopTask: () => { throw new Error('нет задачи'); } } });
  assert.doesNotThrow(() => h.rt.hardStop());
  assert.strictEqual(h.rt.status().error, 'нет задачи');
});

test('ошибка getSettings не роняет рантайм', () => {
  const h = harness({ deps: { getSettings: () => { throw new Error('settings'); } } });
  assert.strictEqual(h.rt.micAllowed(), false);
  assert.strictEqual(h.rt.status().enabled, false);
});

test('повторный start во время listening — ok без второго сайдкара', async () => {
  const h = harness();
  await h.rt.start();
  const r = await h.rt.start();
  assert.deepStrictEqual(r, { ok: true });
  assert.strictEqual(h.made.sidecars.length, 1);
});
