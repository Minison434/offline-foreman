'use strict';
// Тесты автомата голосового конвейера (src/main/voice/pipeline.js): все ветки на подменённых transcribe, route и таймерах.
const test = require('node:test');
const assert = require('node:assert');
const { createPipeline } = require('../src/main/voice/pipeline');
const WAKE = require('../src/main/voice/wake-words.json');

const FIRST = 32000; // 2 с при 16 кГц

// Тестовый стенд. Текст отрезка задаётся тегом в sample 0: short — то, что вернёт transcribe для первых 2 с,
// full — для всего отрезка (если он длиннее 2 с). Таймеры — ручные: fire(ms) запускает первый таймер с такой задержкой.
function harness({ routeFn = () => ({ route: 'none' }), busy = false, sendModel } = {}) {
  const table = new Map();
  let nextId = 1;
  const timers = new Map();
  let tid = 0;
  const calls = { transcribe: 0, route: [], stop: 0, send: [], states: [], events: [], log: [] };
  let isBusy = busy;

  const transcribe = async (pcm) => {
    calls.transcribe++;
    assert.ok(pcm instanceof Int16Array, 'transcribe получает Int16Array');
    const e = table.get(pcm[0]);
    if (!e) return '';
    if (e.fail) throw new Error('stt down');
    return pcm.length > FIRST ? e.full : e.short;
  };

  const route = {
    async handle(text, opts) {
      calls.route.push({ text, opts });
      return routeFn(text, opts);
    },
  };

  const deps = {
    transcribe,
    wakeWords: WAKE,
    route,
    isBusy: () => isBusy,
    stopTask: () => { calls.stop++; },
    sendModel: sendModel || (async (text) => { calls.send.push(text); }),
    onState: (s) => calls.states.push(s),
    onEvent: (e) => calls.events.push(e),
    log: (e) => calls.log.push(e),
    now: () => 0,
    setTimer: (fn, ms) => { const id = ++tid; timers.set(id, { fn, ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
  };
  const p = createPipeline(deps);

  // Отрезок: буфер Int16 PCM, в sample 0 — id для тестового transcribe.
  function seg(short, opts = {}) {
    const samples = opts.samples || 16000;
    const id = nextId++;
    const buf = new ArrayBuffer(samples * 2);
    new Int16Array(buf)[0] = id;
    table.set(id, { short, full: opts.full ?? short, fail: !!opts.fail });
    return { buf, ms: opts.ms ?? Math.round(samples / 16) };
  }
  const feed = (s) => p.onSegment(s.buf, s.ms);
  const flush = () => new Promise((r) => setImmediate(r));
  const fire = (ms) => {
    for (const [id, t] of timers) {
      if (t.ms === ms) { timers.delete(id); t.fn(); return true; }
    }
    return false;
  };
  const pendingTimers = () => [...timers.values()].map((t) => t.ms);
  return {
    p, calls, deps, seg, feed, flush, fire, pendingTimers,
    setBusy: (v) => { isBusy = v; },
  };
}

test('нет слова активации — выброс: route не вызван, в журнале нет текста', async () => {
  const h = harness();
  h.p.setActive(true);
  h.feed(h.seg('открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 0);
  assert.strictEqual(h.calls.log.length, 1);
  assert.strictEqual(h.calls.log[0].route, 'dropped');
  assert.ok(!JSON.stringify(h.calls.log).includes('блокнот'));
  assert.strictEqual(h.p.state(), 'listening');
});

test('слово + команда в коротком отрезке — route.handle(полный текст), reply', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Открыл.' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 1);
  assert.strictEqual(h.calls.route[0].text, 'Джарвис, открой блокнот');
  assert.strictEqual(h.calls.route[0].opts, undefined);
  assert.strictEqual(h.calls.transcribe, 1, 'короткий отрезок расшифровывается один раз');
  assert.deepStrictEqual(h.calls.events, [{ type: 'wake' }, { type: 'reply', reply: 'Открыл.' }]);
  assert.strictEqual(h.calls.log[0].route, 'quick');
});

test('слово + команда в длинном отрезке — второй transcribe всего отрезка, в route полный текст', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, открой', { full: 'Джарвис, открой блокнот', samples: 48000 }));
  await h.flush();
  assert.strictEqual(h.calls.transcribe, 2);
  assert.strictEqual(h.calls.route[0].text, 'Джарвис, открой блокнот');
  assert.ok(h.calls.log[0].stages.stt2 !== undefined, 'этап stt2 записан в журнал');
});

test('слово и пауза — state waiting, команда следующим отрезком без слова', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Открыл.' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис'));
  await h.flush();
  assert.strictEqual(h.p.state(), 'waiting');
  assert.strictEqual(h.p.isWaiting(), true);
  assert.deepStrictEqual(h.calls.events, [{ type: 'wake' }]);
  h.feed(h.seg('открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 1);
  assert.strictEqual(h.calls.route[0].text, 'открой блокнот');
  assert.deepStrictEqual(h.calls.route[0].opts, { noWake: true });
  assert.strictEqual(h.p.isWaiting(), false);
  assert.strictEqual(h.p.state(), 'listening');
});

test('окно после слова истекло по таймеру (5 с) — dropped, команда без слова выбрасывается', async () => {
  const h = harness();
  h.p.setActive(true);
  h.feed(h.seg('Джарвис'));
  await h.flush();
  assert.ok(h.pendingTimers().includes(5000));
  assert.strictEqual(h.fire(5000), true);
  assert.strictEqual(h.p.state(), 'listening');
  assert.strictEqual(h.p.isWaiting(), false);
  assert.deepStrictEqual(h.calls.events[h.calls.events.length - 1], { type: 'dropped' });
  h.feed(h.seg('открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 0);
  assert.strictEqual(h.calls.log[h.calls.log.length - 1].route, 'dropped');
});

test('«Слушаю.» из route — переход в waiting на 5 с', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Слушаю.' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, ну'));
  await h.flush();
  assert.strictEqual(h.p.state(), 'waiting');
  assert.ok(h.pendingTimers().includes(5000));
});

test('«стоп» во время задачи (короткий отрезок) — stopTask, route не вызван', async () => {
  const h = harness({ busy: true });
  h.p.setActive(true);
  h.feed(h.seg('стоп', { ms: 1000 }));
  await h.flush();
  assert.strictEqual(h.calls.stop, 1);
  assert.strictEqual(h.calls.route.length, 0);
  assert.deepStrictEqual(h.calls.events, [{ type: 'stop' }]);
});

test('«стоп» без задачи — не стоп: обычный путь, выброс', async () => {
  const h = harness({ busy: false });
  h.p.setActive(true);
  h.feed(h.seg('стоп', { ms: 1000 }));
  await h.flush();
  assert.strictEqual(h.calls.stop, 0);
  assert.strictEqual(h.calls.route.length, 0);
  assert.strictEqual(h.calls.log[0].route, 'dropped');
});

test('«Джарвис, стоп» во время задачи — стоп', async () => {
  const h = harness({ busy: true });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, стоп', { ms: 1200 }));
  await h.flush();
  assert.strictEqual(h.calls.stop, 1);
  assert.strictEqual(h.calls.route.length, 0);
});

test('варианты стоп-слов (регистр, знаки) — все стоп во время задачи', async () => {
  for (const word of ['Стой!', 'хватит.', 'Отмена', ' СТОП ']) {
    const h = harness({ busy: true });
    h.p.setActive(true);
    h.feed(h.seg(word, { ms: 800 }));
    await h.flush();
    assert.strictEqual(h.calls.stop, 1, word);
  }
});

test('длинный отрезок во время задачи — «стоп» не считается стопом', async () => {
  const h = harness({ busy: true });
  h.p.setActive(true);
  h.feed(h.seg('стоп', { ms: 2500, samples: 40000 }));
  await h.flush();
  assert.strictEqual(h.calls.stop, 0);
  assert.strictEqual(h.calls.route.length, 0);
});

test('во время задачи «Джарвис, открой» — не стоп, route вызван, отрезок расшифрован один раз', async () => {
  const h = harness({ busy: true, routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, открой', { ms: 1000 }));
  await h.flush();
  assert.strictEqual(h.calls.stop, 0);
  assert.strictEqual(h.calls.route[0].text, 'Джарвис, открой');
  assert.strictEqual(h.calls.transcribe, 1);
});

test('armForce + одна команда без слова — route с noWake, событие forced', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Открыл.' }) });
  h.p.setActive(true);
  h.p.armForce();
  h.feed(h.seg('открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 1);
  assert.strictEqual(h.calls.route[0].text, 'открой блокнот');
  assert.deepStrictEqual(h.calls.route[0].opts, { noWake: true });
  assert.deepStrictEqual(h.calls.events, [{ type: 'forced' }, { type: 'reply', reply: 'Открыл.' }]);
});

test('armForce снимается после первой команды — второй отрезок без слова выбрасывается', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  h.p.setActive(true);
  h.p.armForce();
  h.feed(h.seg('открой блокнот'));
  await h.flush();
  h.feed(h.seg('закрой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 1);
  assert.strictEqual(h.calls.log[h.calls.log.length - 1].route, 'dropped');
});

test('armForce: пустой отрезок — выброс, взвод остаётся', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  h.p.setActive(true);
  h.p.armForce();
  h.feed(h.seg(''));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 0);
  h.feed(h.seg('открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 1);
  assert.deepStrictEqual(h.calls.route[0].opts, { noWake: true });
});

test('armForce истёк через 8 с без отрезков — команда без слова выбрасывается', async () => {
  const h = harness();
  h.p.setActive(true);
  h.p.armForce();
  assert.ok(h.pendingTimers().includes(8000));
  assert.strictEqual(h.fire(8000), true);
  h.feed(h.seg('открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 0);
});

test('armForce при задаче: «стоп» берётся как команда, а не как стоп', async () => {
  const h = harness({ busy: true, routeFn: () => ({ route: 'none' }) });
  h.p.setActive(true);
  h.p.armForce();
  h.feed(h.seg('стоп', { ms: 800 }));
  await h.flush();
  assert.strictEqual(h.calls.stop, 0);
  assert.strictEqual(h.calls.route.length, 1);
  assert.strictEqual(h.calls.route[0].text, 'стоп');
  assert.deepStrictEqual(h.calls.route[0].opts, { noWake: true });
});

test('ошибка transcribe не роняет конвейер: состояние listening, следующий отрезок работает', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, сбой', { fail: true }));
  await h.flush();
  assert.strictEqual(h.p.state(), 'listening');
  assert.strictEqual(h.calls.log[0].route, 'dropped');
  assert.strictEqual(h.calls.log[0].error, 'stt');
  h.feed(h.seg('Джарвис, открой'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 1);
});

test('ошибка route не роняет конвейер: журнал с этапом route, состояние listening', async () => {
  const h = harness({ routeFn: () => { throw new Error('boom'); } });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, открой'));
  await h.flush();
  assert.strictEqual(h.p.state(), 'listening');
  assert.strictEqual(h.calls.log[0].error, 'route');
  assert.ok(!JSON.stringify(h.calls.log).includes('открой'));
});

test('очередь: отрезки обрабатываются строго по порядку', async () => {
  const h = harness({ routeFn: () => ({ route: 'none' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, раз'));
  h.feed(h.seg('Джарвис, два'));
  h.feed(h.seg('Джарвис, три'));
  await h.flush();
  assert.deepStrictEqual(h.calls.route.map((c) => c.text), ['Джарвис, раз', 'Джарвис, два', 'Джарвис, три']);
});

test('очередь: больше 4 в ожидании — лишние отбрасываются', async () => {
  const h = harness({ routeFn: () => ({ route: 'none' }) });
  h.p.setActive(true);
  for (let i = 0; i < 6; i++) h.feed(h.seg(`Джарвис, н${i}`));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 5);
  assert.strictEqual(h.calls.log.length, 6);
});

test('active=false — выброс без маршрута, состояние idle', async () => {
  const h = harness();
  h.p.setActive(false);
  h.feed(h.seg('Джарвис, открой блокнот'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 0);
  assert.strictEqual(h.calls.transcribe, 0);
  assert.strictEqual(h.p.state(), 'idle');
});

test('буфер обнуляется после обработки (и для выброса тоже)', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  h.p.setActive(true);
  const a = h.seg('Джарвис, открой');
  const b = h.seg('без слова');
  h.feed(a);
  h.feed(b);
  await h.flush();
  assert.ok(new Int16Array(a.buf).every((v) => v === 0));
  assert.ok(new Int16Array(b.buf).every((v) => v === 0));
});

test('квик-ответ — событие reply; модель — sendModel с текстом', async () => {
  const sent = [];
  const h = harness({
    routeFn: (text) => (text.includes('вопрос')
      ? { route: 'model', text: 'что такое кот' }
      : { route: 'quick', reply: 'Ок.' }),
    sendModel: async (t) => { sent.push(t); },
  });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, ок'));
  h.feed(h.seg('Джарвис, вопрос'));
  await h.flush();
  assert.deepStrictEqual(sent, ['что такое кот']);
  assert.deepStrictEqual(h.calls.events, [{ type: 'wake' }, { type: 'reply', reply: 'Ок.' }, { type: 'wake' }]);
  assert.strictEqual(h.p.state(), 'listening');
});

test('модель: конвейер не ждёт sendModel — следующий отрезок обрабатывается, состояние executing до конца', async () => {
  let resolveSend;
  const sendP = new Promise((r) => { resolveSend = r; });
  const h = harness({
    routeFn: (text) => (text.includes('долго') ? { route: 'model', text: 'долго' } : { route: 'quick', reply: 'Ок.' }),
    sendModel: () => sendP,
  });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, долго'));
  await h.flush();
  assert.strictEqual(h.p.state(), 'executing');
  h.feed(h.seg('Джарвис, быстро'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 2, 'второй отрезок обработан, пока модель думает');
  assert.strictEqual(h.p.state(), 'executing');
  resolveSend();
  await h.flush();
  assert.strictEqual(h.p.state(), 'listening');
});

test('«да» без слова — выброс; «Джарвис, да» — только route.handle, подтверждения в deps нет', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  h.p.setActive(true);
  h.feed(h.seg('да'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 0);
  h.feed(h.seg('Джарвис, да'));
  await h.flush();
  assert.strictEqual(h.calls.route.length, 1);
  assert.strictEqual(h.calls.route[0].text, 'Джарвис, да');
  assert.strictEqual('confirm' in h.deps, false);
  assert.strictEqual(h.calls.stop, 0);
});

test('последовательность состояний: idle → listening → recognizing → listening', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Ок.' }) });
  assert.strictEqual(h.p.state(), 'idle');
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, открой'));
  await h.flush();
  assert.deepStrictEqual(h.calls.states, ['listening', 'recognizing', 'listening']);
});

test('последовательность состояний: слово → waiting → команда → listening', async () => {
  const h = harness({ routeFn: () => ({ route: 'quick', reply: 'Открыл.' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис'));
  await h.flush();
  h.feed(h.seg('открой'));
  await h.flush();
  assert.deepStrictEqual(h.calls.states, ['listening', 'recognizing', 'waiting', 'recognizing', 'listening']);
});

test('состояние executing и возврат: model → executing → listening', async () => {
  const h = harness({ routeFn: () => ({ route: 'model', text: 'кот' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, кот'));
  await h.flush();
  assert.deepStrictEqual(h.calls.states, ['listening', 'recognizing', 'executing', 'listening']);
});

test('стоп во время задачи — состояние не остаётся recognizing', async () => {
  const h = harness({ busy: true });
  h.p.setActive(true);
  h.feed(h.seg('стоп', { ms: 900 }));
  await h.flush();
  assert.strictEqual(h.p.state(), 'listening');
});

test('wake + текст, который route отверг (none) — выброс без reply', async () => {
  const h = harness({ routeFn: () => ({ route: 'none' }) });
  h.p.setActive(true);
  h.feed(h.seg('Джарвис, непонятно'));
  await h.flush();
  assert.deepStrictEqual(h.calls.events, [{ type: 'wake' }]);
  assert.strictEqual(h.calls.log[0].route, 'dropped');
});

test('setActive(false) во время ожидания сбрасывает waiting и взвод', async () => {
  const h = harness();
  h.p.setActive(true);
  h.feed(h.seg('Джарвис'));
  await h.flush();
  assert.strictEqual(h.p.isWaiting(), true);
  h.p.setActive(false);
  assert.strictEqual(h.p.isWaiting(), false);
  assert.strictEqual(h.p.state(), 'idle');
  assert.deepStrictEqual(h.pendingTimers(), []);
});

test('state() возвращает строку, по умолчанию idle', () => {
  const h = harness();
  assert.strictEqual(typeof h.p.state(), 'string');
  assert.strictEqual(h.p.state(), 'idle');
});
