'use strict';
// Контроллер голоса: микрофон (сайдкар + конвейер), горячие клавиши, статус окну. Без electron: всё приходит через deps.
// Ошибки любых deps не роняют рантайм: текст уходит в status.error.

const MODEL_FILES = { turbo: 'ggml-large-v3-turbo-q5_0.bin', small: 'ggml-small-q5_1.bin' };
const ONE_SHOT_MS = 12000; // страховка режима «одна команда»: без 'forced' за это время микрофон гаснет

/** Файл модели по имени настройки voiceSttModel. Неизвестное имя — turbo. */
function modelFile(name) {
  return MODEL_FILES[name] || MODEL_FILES.turbo;
}

function errText(e) {
  return (e && e.message) || String(e);
}

/**
 * deps: getSettings() -> values (voiceEnabled, voiceSttModel); makeSidecar(modelFile) -> {start, stop, transcribe};
 * makePipeline(pipelineDeps) -> pipeline; makeShortcuts({onForce, onStop, onFail}) -> {register, unregister};
 * send(channel, payload); stopTask(); setTimer/clearTimer (по умолчанию setTimeout); остальное пробрасывается в makePipeline.
 */
function createVoiceRuntime(deps = {}) {
  const {
    getSettings = () => ({}),
    makeSidecar,
    makePipeline,
    makeShortcuts,
    send = () => {},
    stopTask = () => {},
  } = deps;
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((id) => clearTimeout(id));

  let listening = false;
  let oneShot = false;
  let forcedSeen = false;
  let state = 'idle';
  let error = null;
  let sidecar = null;
  let pipeline = null;
  let shortcuts = null;
  let registered = false;
  let gen = 0; // растёт при каждом stop: отменяет идущий старт
  let pending = null; // Promise идущего старта
  let oneShotTimer = null;

  // Настройки читаем живьём: голос может выключиться в любой момент.
  function cfg() {
    try {
      return getSettings() || {};
    } catch (e) {
      error = errText(e);
      return {};
    }
  }

  function enabled() {
    return cfg().voiceEnabled === true;
  }

  function status() {
    return { enabled: enabled(), listening, state, error, oneShot };
  }

  function publish() {
    try {
      send('voice:status', status());
    } catch {
      /* окно закрыто — статус некому показать */
    }
  }

  function out(channel, payload) {
    try {
      send(channel, payload);
    } catch {
      /* окно закрыто */
    }
  }

  // Вызов deps, который может упасть синхронно или вернуть отказ Promise: текст в error, без падения.
  function callSafe(fn) {
    try {
      const r = fn();
      if (r && typeof r.then === 'function') r.then(undefined, (e) => { error = errText(e); publish(); });
    } catch (e) {
      error = errText(e);
    }
  }

  function clearOneShotTimer() {
    if (oneShotTimer != null) clearTimer(oneShotTimer);
    oneShotTimer = null;
  }

  function armOneShotTimer() {
    clearOneShotTimer();
    oneShotTimer = setTimer(() => {
      oneShotTimer = null;
      if (listening && oneShot && !forcedSeen) stop();
    }, ONE_SHOT_MS);
  }

  // Событие конвейера: слово активации — звук; forced — команда взведена и выполнена.
  function onEvent(ev) {
    if (!listening || !ev) return;
    if (ev.type === 'wake') out('voice:beep', 'wake');
    if (ev.type === 'forced' && oneShot) forcedSeen = true;
  }

  // Состояние конвейера. В режиме «одна команда» после forced и возврата в покой микрофон гаснет.
  function onState(s) {
    if (!listening) return;
    state = s;
    if (oneShot && forcedSeen && (s === 'listening' || s === 'idle')) {
      stop();
      return;
    }
    publish();
  }

  function applySettings(values) {
    const on = !!values && values.voiceEnabled === true;
    if (on) {
      if (!shortcuts) {
        shortcuts = makeShortcuts({
          onForce: () => { forceOnce(); },
          onStop: () => hardStop(),
          onFail: (msg) => { error = String(msg); publish(); },
        });
      }
      if (!registered) {
        callSafe(() => shortcuts.register());
        registered = true;
      }
    } else {
      stop();
      if (shortcuts && registered) callSafe(() => shortcuts.unregister());
      registered = false;
    }
    publish();
    return status();
  }

  // Поднять сайдкар и конвейер. Отмена (stop во время старта) — результат stopped, без 'start'.
  async function bootSession(token, oneShotMode) {
    const fail = () => {
      stop();
      error = 'Не удалось запустить распознавание';
      publish();
      return { ok: false, error };
    };
    let sc;
    try {
      sc = makeSidecar(modelFile(cfg().voiceSttModel));
      sidecar = sc; // stop() во время старта найдёт процесс и погасит его
      await sc.start();
    } catch {
      if (token !== gen) return { ok: false, error: 'stopped' };
      return fail();
    }
    if (token !== gen) return { ok: false, error: 'stopped' };
    try {
      pipeline = makePipeline({
        ...deps,
        transcribe: (pcm, o) => sc.transcribe(pcm, o),
        onState,
        onEvent,
      });
      pipeline.setActive(true);
    } catch {
      if (token !== gen) return { ok: false, error: 'stopped' };
      return fail();
    }
    error = null;
    if (state === 'idle') state = 'listening';
    if (oneShotMode) armOneShotTimer();
    out('voice:control', 'start');
    publish();
    return { ok: true };
  }

  async function start(opts = {}) {
    if (!enabled()) return { ok: false, error: 'voice-disabled' };
    if (listening) return pending || { ok: true };
    listening = true; // до запуска сайдкара: разрешение микрофона уже проходит
    oneShot = opts.oneShot === true;
    forcedSeen = false;
    const token = ++gen;
    const p = bootSession(token, oneShot);
    pending = p;
    try {
      return await p;
    } finally {
      if (pending === p) pending = null;
    }
  }

  function stop() {
    gen++; // отменяем идущий старт
    const was = listening;
    listening = false;
    oneShot = false;
    forcedSeen = false;
    pending = null;
    clearOneShotTimer();
    if (!was) {
      publish();
      return;
    }
    const pl = pipeline;
    const sc = sidecar;
    pipeline = null;
    sidecar = null;
    if (pl) callSafe(() => pl.setActive(false));
    if (sc) callSafe(() => sc.stop());
    out('voice:control', 'stop');
    state = 'idle';
    publish();
  }

  function onSegment(buf, ms) {
    if (!listening || !pipeline) return;
    callSafe(() => pipeline.onSegment(buf, ms));
  }

  // Shift+Alt+Z: микрофон уже открыт — взвод; закрыт — открыть на одну команду и взвести.
  async function forceOnce() {
    try {
      if (!enabled()) {
        error = 'Голос выключен';
        publish();
        return { ok: false, error };
      }
      if (!listening) {
        const r = await start({ oneShot: true });
        if (!r.ok) return r;
      } else if (pending) {
        const r = await pending;
        if (!r.ok) return r;
      }
      if (!listening || !pipeline) return { ok: false, error: 'stopped' };
      callSafe(() => pipeline.armForce());
      out('voice:beep', 'forced');
      return { ok: true };
    } catch (e) {
      error = errText(e);
      publish();
      return { ok: false, error };
    }
  }

  // Ctrl+Alt+Backspace / Esc дважды: стоп задачи модели, микрофон остаётся открытым.
  function hardStop() {
    callSafe(() => stopTask());
    out('voice:beep', 'stop');
    publish();
  }

  function micAllowed() {
    return enabled() && listening;
  }

  return {
    applySettings,
    start,
    stop,
    forceOnce,
    hardStop,
    onSegment,
    micAllowed,
    status,
  };
}

module.exports = { createVoiceRuntime, modelFile };
