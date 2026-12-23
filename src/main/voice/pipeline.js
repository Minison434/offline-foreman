'use strict';
// Автомат голосового конвейера: отрезки аудио → слово активации / взвод / пауза после слова → маршрут (quick или model).
// Чистая логика: расшифровка, маршрут, таймеры и задача модели приходят через deps. Голосовое «да» здесь ничего не подтверждает: пути к confirm нет.

const { detectWake, normWake } = require('./wake');

const FIRST_SAMPLES = 32000; // 2 с при 16 кГц: сколько первых сэмплов расшифровать для поиска слова активации
const SHORT_STOP_MS = 1500; // «стоп» распознаётся только в коротких отрезках
const WAIT_MS = 5000; // окно команды после слова активации
const FORCE_MS = 8000; // взвод команды без слова снимается через это время без отрезков
const MAX_PENDING = 4; // отрезков в ожидании очереди (сверх обрабатываемого)
const STOP_WORDS = new Set(['стоп', 'стой', 'хватит', 'отмена']);

/** Ошибка этапа, помеченная для журнала: 'stt' или 'route'. */
function stageError(stage, cause) {
  const e = new Error(stage);
  e.stage = stage;
  e.cause = cause;
  return e;
}

/**
 * deps: transcribe(int16, {language}) -> Promise<string>; wakeWords; route ({handle(text, opts)});
 * isBusy() -> bool; stopTask(); sendModel(text) (может быть async, конвейер не ждёт его для новых отрезков);
 * onState(state); onEvent({type, reply?}); log(entry); now(); setTimer(fn, ms)/clearTimer(id) (по умолчанию setTimeout);
 * detectWake (по умолчанию detectWake из ./wake); language (передаётся в transcribe, по умолчанию не задан).
 */
function createPipeline(deps = {}) {
  const {
    transcribe,
    wakeWords,
    route,
    isBusy = () => false,
    stopTask = () => {},
    sendModel = async () => {},
    onState = () => {},
    onEvent = () => {},
    log = () => {},
    now = () => Date.now(),
    language,
  } = deps;
  const detect = deps.detectWake || detectWake;
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((id) => clearTimeout(id));

  let active = false;
  let st = 'idle';
  let waiting = false;
  let waitTimer = null;
  let forceArmed = false;
  let forceTimer = null;
  let execCount = 0; // задач модели, которые ещё не завершились
  let processing = false;
  const queue = [];

  function safe(fn) {
    try { fn(); } catch { /* ошибки колбэков не ломают конвейер */ }
  }

  // Смена состояния вызывает onState только при реальном изменении. Неактивный конвейер — всегда idle.
  function setSt(s) {
    const next = active ? s : 'idle';
    if (next === st) return;
    st = next;
    safe(() => onState(st));
  }

  // Состояние покоя: выполняется задача модели → executing, ждём команду → waiting, иначе listening.
  function restState() {
    if (execCount > 0) return 'executing';
    if (waiting) return 'waiting';
    return 'listening';
  }

  function emit(ev) {
    safe(() => onEvent(ev));
  }

  // Журнал без текста отрезка: маршрут, время, этапы и (при ошибке) только имя этапа.
  function record(kind, t0, stages, extra) {
    const entry = { route: kind, ms: now() - t0, stages: { ...stages } };
    if (extra) Object.assign(entry, extra);
    safe(() => log(entry));
  }

  function zero(buf) {
    try { new Int16Array(buf).fill(0); } catch { /* не буфер — нечего обнулять */ }
  }

  function clearWait() {
    if (waitTimer != null) clearTimer(waitTimer);
    waitTimer = null;
    waiting = false;
  }

  function startWait() {
    clearWait();
    waiting = true;
    waitTimer = setTimer(() => {
      waitTimer = null;
      if (!waiting) return;
      waiting = false;
      emit({ type: 'dropped' });
      setSt(restState());
    }, WAIT_MS);
    setSt('waiting');
  }

  function armTimer() {
    if (forceTimer != null) clearTimer(forceTimer);
    forceTimer = setTimer(() => {
      forceTimer = null;
      forceArmed = false;
      setSt(restState());
    }, FORCE_MS);
  }

  function disarmForce() {
    forceArmed = false;
    if (forceTimer != null) clearTimer(forceTimer);
    forceTimer = null;
  }

  function setActive(on) {
    active = !!on;
    if (!active) {
      clearWait();
      disarmForce();
      while (queue.length) {
        const item = queue.shift();
        zero(item.buf);
      }
      if (st !== 'idle') {
        st = 'idle';
        safe(() => onState(st));
      }
      return;
    }
    setSt(restState());
  }

  function armForce() {
    forceArmed = true;
    armTimer();
  }

  // Расшифровка с меткой этапа. Ошибка transcribe — stageError('stt'), журнал не падает.
  async function stt(pcm, stages, key) {
    const t = now();
    let text;
    try {
      text = await transcribe(pcm, { language });
    } catch (e) {
      throw stageError('stt', e);
    }
    stages[key] = now() - t;
    return String(text ?? '');
  }

  // Маршрут: none → выброс, quick → reply, model → задача модели (конвейер её не ждёт).
  async function routeText(text, opts, stages, t0) {
    const tr = now();
    let r;
    try {
      r = opts ? await route.handle(text, opts) : await route.handle(text);
    } catch (e) {
      throw stageError('route', e);
    } finally {
      stages.route = now() - tr;
    }
    const kind = r && r.route;
    if (kind === 'quick') {
      emit({ type: 'reply', reply: r.reply });
      record('quick', t0, stages);
      if (r.reply === 'Слушаю.') startWait();
      return;
    }
    if (kind === 'model') {
      record('model', t0, stages);
      execCount++;
      setSt('executing');
      Promise.resolve()
        .then(() => sendModel(r.text))
        .catch(() => record('model', t0, {}, { error: 'send' }))
        .then(() => {
          execCount--;
          if (!processing) setSt(restState());
        });
      return;
    }
    record('dropped', t0, stages);
  }

  async function handleSegment(item) {
    const { buf, ms } = item;
    const pcm = new Int16Array(buf);
    const t0 = item.t0;
    const stages = {};
    let whole = null; // расшифровка всего отрезка; повторно не расшифровываем

    if (!active) return;
    setSt('recognizing');

    const getWhole = async () => {
      if (whole == null) whole = await stt(pcm, stages, 'stt2');
      return whole;
    };

    // a) стоп во время задачи: только короткие отрезки, и не при взводе команды
    if (isBusy() && ms <= SHORT_STOP_MS && !forceArmed) {
      whole = await stt(pcm, stages, 'stt1');
      if (!active) return;
      const d = detect(whole, wakeWords);
      const cand = normWake(d && d.matched ? d.rest : whole);
      if (STOP_WORDS.has(cand)) {
        stopTask();
        emit({ type: 'stop' });
        record('quick', t0, stages);
        return;
      }
    }

    // b) команда без слова активации после взвода
    if (forceArmed) {
      const text = await getWhole();
      if (!active) return;
      if (!text.trim()) {
        record('dropped', t0, stages);
        return; // взвод остаётся
      }
      disarmForce();
      emit({ type: 'forced' });
      await routeText(text, { noWake: true }, stages, t0);
      return;
    }

    // c) окно после слова активации: весь отрезок — команда без слова
    if (waiting) {
      const text = await getWhole();
      if (!active) return;
      clearWait();
      await routeText(text, { noWake: true }, stages, t0);
      return;
    }

    // d) обычный случай: слово активации ищем в первых 2 с
    const long = pcm.length > FIRST_SAMPLES;
    let first;
    if (whole != null) {
      first = whole; // отрезок уже расшифрован целиком (короткий, ветка a)
    } else {
      const head = long ? pcm.subarray(0, FIRST_SAMPLES) : pcm;
      first = await stt(head, stages, 'stt1');
      if (!active) return;
      if (!long) whole = first;
    }

    const wake = detect(first, wakeWords);
    if (!wake || !wake.matched) {
      record('dropped', t0, stages);
      return;
    }
    emit({ type: 'wake' });

    if (!wake.rest || !wake.rest.trim()) {
      startWait();
      return;
    }

    const text = long ? await getWhole() : first;
    if (!active) return;
    await routeText(text, null, stages, t0);
  }

  const STALE_MS = 15000;
  async function pump() {
    if (processing) return;
    processing = true;
    try {
      while (queue.length) {
        const item = queue.shift();
        try {
          // a phrase that waited in the queue too long is stale; executing it 30 s late is worse than dropping it
          if (now() - item.t0 > STALE_MS) record('dropped', item.t0, {}, { error: 'stale' });
          else if (active) await handleSegment(item);
        } catch (e) {
          record('dropped', item.t0, {}, { error: e && e.stage ? e.stage : 'pipeline' });
        } finally {
          zero(item.buf);
          setSt(restState());
        }
      }
    } finally {
      processing = false;
      setSt(restState());
    }
  }

  function onSegment(buf, ms) {
    if (!active) {
      zero(buf);
      return;
    }
    if (forceArmed) armTimer(); // взвод живёт 8 с без отрезков
    if (queue.length >= MAX_PENDING) {
      record('dropped', now(), {});
      zero(buf);
      return;
    }
    queue.push({ buf, ms, t0: now() });
    pump();
  }

  return {
    onSegment,
    armForce,
    setActive,
    isWaiting: () => waiting,
    state: () => st,
  };
}

module.exports = { createPipeline };
