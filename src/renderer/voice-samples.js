// Сбор образцов голоса: окно и запись. Микрофон открывается только по «Записать», закрывается по «Стоп».
// Чистые функции (floatToInt16, joinInt16) тестируются в node; DOM — только в браузере.

/** Float32 [-1..1] → Int16 с обрезкой за пределами диапазона. */
function floatToInt16(input) {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const x = Math.max(-1, Math.min(1, Number(input[i]) || 0));
    out[i] = x < 0 ? Math.round(x * 0x8000) : Math.round(x * 0x7fff);
  }
  return out;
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

if (typeof module !== 'undefined' && module.exports) module.exports = { floatToInt16, joinInt16 };

if (typeof document !== 'undefined') {
  const SAMPLE_RATE = 16000;
  const el = (id) => document.getElementById(id);
  const tt = (key, vars) => (typeof t === 'function' ? t(key, vars) : key);

  const VS = {
    plan: [],
    done: new Set(),
    on: false, // согласие дано (ответ main)
    rec: null, // { id, stream, ctx, proc, chunks, timer }
  };

  function setStatus(text) {
    el('samp-status').textContent = text || '';
  }

  function paintCount() {
    const total = VS.plan.length;
    el('samp-count').textContent = tt('samp.count', { done: VS.done.size, total });
  }

  function paintList() {
    const list = el('samp-list');
    list.textContent = '';
    for (const p of VS.plan) {
      const li = document.createElement('li');
      li.className = 'samp-item' + (VS.done.has(p.id) ? ' done' : '');
      const label = document.createElement('span');
      label.textContent = (VS.done.has(p.id) ? '✓ ' : '') + p.text + (p.hint ? ` (${p.hint})` : '');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.id = p.id;
      const recording = VS.rec && VS.rec.id === p.id;
      btn.textContent = tt(recording ? 'samp.stop' : 'samp.record');
      btn.disabled = !!VS.rec && !recording;
      btn.onclick = () => (recording ? stopRecording() : startRecording(p));
      li.append(label, ' ', btn);
      list.append(li);
    }
    paintCount();
  }

  function showBody(on) {
    el('samp-body').hidden = !on;
    el('samp-start').hidden = on;
  }

  async function refresh() {
    const r = await hub.voiceSamples.list();
    VS.done = new Set(r.filter((x) => x.done).map((x) => x.id));
    paintList();
  }

  async function start() {
    const r = await hub.voiceSamples.start();
    if (!r || !r.ok) {
      VS.on = false;
      setStatus(tt('samp.declined'));
      return;
    }
    VS.on = true;
    VS.plan = r.plan;
    VS.done = new Set(r.done.filter((x) => x.done).map((x) => x.id));
    showBody(true);
    setStatus('');
    paintList();
  }

  function cleanupMic() {
    const rec = VS.rec;
    if (!rec) return;
    clearTimeout(rec.timer);
    try { rec.proc.disconnect(); } catch { /* уже отключено */ }
    try { rec.src.disconnect(); } catch { /* уже отключено */ }
    for (const tr of rec.stream.getTracks()) tr.stop();
    rec.ctx.close().catch(() => {});
    VS.rec = null;
  }

  async function startRecording(p) {
    if (!VS.on) return setStatus(tt('samp.needStart'));
    if (VS.rec) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false } });
    } catch (e) {
      return setStatus(tt('samp.micError', { msg: String(e && e.message || e) }));
    }
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    const chunks = [];
    proc.onaudioprocess = (ev) => chunks.push(floatToInt16(ev.inputBuffer.getChannelData(0)));
    src.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);
    // длина ограничена пунктом плана: по лимиту запись сама заканчивается
    const timer = setTimeout(() => stopRecording(), p.maxSec * 1000);
    VS.rec = { id: p.id, stream, ctx, src, proc, chunks, timer };
    setStatus(tt('samp.recording', { sec: p.maxSec }));
    paintList();
  }

  async function stopRecording() {
    const rec = VS.rec;
    if (!rec) return;
    cleanupMic();
    const pcm = joinInt16(rec.chunks);
    paintList();
    if (!pcm.length) return setStatus(tt('samp.empty'));
    try {
      const buf = pcm.buffer;
      await hub.voiceSamples.save(rec.id, buf);
      VS.done.add(rec.id);
      setStatus(tt('samp.saved', { id: rec.id }));
    } catch (e) {
      setStatus(tt('samp.error', { msg: String(e && e.message || e) }));
    }
    paintList();
  }

  async function removeAll() {
    const r = await hub.voiceSamples.remove();
    VS.done = new Set();
    setStatus(tt('samp.deleted', { n: r.removed }));
    paintList();
  }

  async function exitMode() {
    if (VS.rec) await stopRecording();
    await hub.voiceSamples.stop();
    VS.on = false;
    VS.plan = [];
    showBody(false);
    setStatus(tt('samp.exited'));
  }

  function wire() {
    el('tab-samples').onclick = () => {
      show('samples');
      if (VS.on) refresh();
    };
    el('samp-start').onclick = () => start();
    el('samp-delall').onclick = () => removeAll();
    el('samp-exit').onclick = () => exitMode();
    showBody(false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
}
