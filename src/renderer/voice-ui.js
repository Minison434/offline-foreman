'use strict';
// UI голоса в окне чата: плашка состояния и кнопка микрофона в верхней полосе, короткий сигнал по событиям main.
// Чистая часть (plateModel, beepFor) тестируется в node; DOM-часть — только в браузере (под typeof document).
// Тексты — из i18n (ключи voice.*), язык передаётся явно.

const VOICE_STATE_KEYS = {
  listening: 'voice.plate.listening',
  recognizing: 'voice.plate.recognizing',
  waiting: 'voice.plate.waiting',
  executing: 'voice.plate.executing',
};

const BEEPS = {
  wake: { freq: 880, ms: 120 },
  forced: { freq: 660, ms: 120 },
  stop: { freq: 330, ms: 200 },
};

/** Текст по ключу i18n на языке [lang]; без i18n — сам ключ. */
function tr(lang, key) {
  if (typeof I18N !== 'undefined' && I18N && typeof I18N.tIn === 'function') return I18N.tIn(lang, key);
  return key;
}

/**
 * Модель плашки по статусу main {enabled, listening, state, error}.
 * Возвращает {text, cls, micOn, micDisabled, title}. cls: off | listening | recognizing | waiting | executing | err.
 * Выключено — текст «Голос выключен», кнопка неактивна. Есть error — он вместо текста состояния.
 * listening без известного state (например idle) показывается как «Слушаю».
 */
function plateModel(status, lang) {
  const s = status || {};
  const enabled = s.enabled === true;
  const listening = s.listening === true;
  const micOn = listening;
  const micDisabled = !enabled;
  const title = tr(lang, micOn ? 'voice.mic.off' : 'voice.mic.on');
  if (!enabled) return { text: tr(lang, 'voice.plate.off'), cls: 'off', micOn, micDisabled, title };
  if (s.error) return { text: String(s.error), cls: 'err', micOn, micDisabled, title };
  if (!listening) return { text: tr(lang, 'voice.plate.micOff'), cls: 'off', micOn, micDisabled, title };
  const known = Object.prototype.hasOwnProperty.call(VOICE_STATE_KEYS, s.state);
  const cls = known ? s.state : 'listening';
  return { text: tr(lang, VOICE_STATE_KEYS[cls]), cls, micOn, micDisabled, title };
}

/** Сигнал по виду: {freq, ms} в Гц и миллисекундах; неизвестный вид — null (без звука). */
function beepFor(kind) {
  const b = Object.prototype.hasOwnProperty.call(BEEPS, kind) ? BEEPS[kind] : null;
  return b ? { freq: b.freq, ms: b.ms } : null;
}

/**
 * Голосовая фраза в чате: по событиям main показывает фразу пользователя, ожидание и ответ модели.
 * hub.voice.onModelText({text}) -> пузырь «🎤 голос: текст», занятость отправки, строка ожидания.
 * hub.voice.onModelReply(res) -> гасит ожидание, снимает занятость, отдаёт res в handleManagerReply (ответ и карточка задачи).
 * Нет hub.voice или onModelText — ничего не делает.
 */
function attachVoiceChat(hub, ui) {
  if (!hub || !hub.voice || typeof hub.voice.onModelText !== 'function') return;
  let stopWait = null;
  hub.voice.onModelText((p) => {
    const text = p && p.text !== undefined ? String(p.text) : '';
    if (stopWait) stopWait(); // предыдущая фраза без ответа: гасим её ожидание, иначе строка осиротеет
    stopWait = null;
    ui.setSendBusy(true);
    ui.addMsg('user', '🎤 ' + ui.label + ': ' + text);
    stopWait = ui.waitLine();
  });
  if (typeof hub.voice.onModelReply === 'function') {
    hub.voice.onModelReply((res) => {
      if (stopWait) stopWait();
      stopWait = null;
      ui.setSendBusy(false);
      ui.handleManagerReply(res);
    });
  }
}

if (typeof module !== 'undefined') module.exports = { plateModel, beepFor, attachVoiceChat };

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const plate = document.getElementById('voiceplate');
  const mic = document.getElementById('voicemic');
  const hub = window.hub;
  let last = { enabled: false, listening: false, state: 'idle', error: null };

  const curLang = () => (typeof I18N !== 'undefined' ? I18N.lang : 'en');

  function render(s) {
    if (s) last = Object.assign({ enabled: false, listening: false, state: 'idle', error: null }, s);
    const m = plateModel(last, curLang());
    const hidden = last.enabled !== true;
    plate.hidden = hidden;
    mic.hidden = hidden;
    plate.textContent = m.text;
    plate.className = 'vplate ' + m.cls;
    mic.classList.toggle('on', m.micOn);
    mic.disabled = m.micDisabled;
    mic.title = m.title;
    mic.setAttribute('aria-pressed', String(m.micOn));
  }

  function playBeep(kind) {
    // beeps are off unless turned on explicitly (localStorage voiceBeeps = '1')
    try { if (window.localStorage.getItem('voiceBeeps') !== '1') return; } catch (_e) { return; }
    const b = beepFor(kind);
    if (!b) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = b.freq;
      gain.gain.value = 0.15;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.onended = () => {
        Promise.resolve().then(() => ctx.close()).catch(() => {});
      };
      osc.start();
      osc.stop(ctx.currentTime + b.ms / 1000);
    } catch (_e) {
      // звук не обязателен: без AudioContext сигнал просто не играет
    }
  }

  if (typeof I18N !== 'undefined' && I18N && typeof I18N.onChange === 'function') I18N.onChange(() => render());

  if (hub && hub.voice) {
    hub.voice.status().then(render).catch(() => {});
    hub.voice.onStatus(render);
    hub.voice.onControl((cmd) => {
      if (cmd === 'start') {
        Promise.resolve()
          .then(() => window.voiceCapture.start())
          .catch(() => hub.voice.stop().catch(() => {}));
      } else if (window.voiceCapture) {
        try {
          window.voiceCapture.stop();
        } catch (_e) {
          // микрофон уже закрыт
        }
      }
    });
    hub.voice.onBeep(playBeep);
    mic.addEventListener('click', async () => {
      if (mic.disabled) return;
      if (last.listening) {
        await hub.voice.stop().catch(() => {});
        return;
      }
      let r;
      try {
        r = await hub.voice.start();
      } catch (e) {
        r = { ok: false, error: (e && e.message) || String(e) };
      }
      if (r && r.ok === false) render(Object.assign({}, last, { error: r.error || 'error' }));
    });
  }
}
