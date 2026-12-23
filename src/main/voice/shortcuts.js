'use strict';
// Горячие клавиши голосового режима: взвод команды без слова и стоп задачи. Глобальные комбинации занимаем через globalShortcut.
// Отказ занять комбинацию не роняет приложение: сообщаем через onFail и пробуем следующую.

/**
 * globalShortcut: {register(accel, cb) -> bool, unregister(accel)} (Electron).
 * onForce(), onStop() — колбэки комбинаций; onFail(message) — не удалось занять комбинацию.
 */
function createShortcuts({
  globalShortcut,
  onForce = () => {},
  onStop = () => {},
  onFail = () => {},
  forceAccel = 'Shift+Alt+Z',
  stopAccel = 'Ctrl+Alt+Backspace',
}) {
  // Что реально занято нами: accel → true. Снимаем только своё.
  const taken = new Map();

  function tryRegister(accel, cb) {
    if (taken.get(accel)) return true;
    let ok = false;
    try {
      ok = globalShortcut.register(accel, cb) !== false;
    } catch {
      ok = false;
    }
    if (ok) {
      taken.set(accel, true);
    } else {
      safeFail(`Не удалось занять ${accel}`);
    }
    return ok;
  }

  function safeFail(msg) {
    try { onFail(msg); } catch { /* колбэк ошибки не должен ломать регистрацию */ }
  }

  function register() {
    const force = tryRegister(forceAccel, () => onForce());
    const stop = tryRegister(stopAccel, () => onStop());
    return { force, stop };
  }

  function unregister() {
    for (const accel of [...taken.keys()]) {
      try { globalShortcut.unregister(accel); } catch { /* уже снята — ничего */ }
      taken.delete(accel);
    }
  }

  function isRegistered() {
    return taken.size > 0;
  }

  return { register, unregister, isRegistered };
}

/**
 * Двойной Escape: feed(input) с объектом before-input-event {type, key, isAutoRepeat}.
 * true — второй keyDown Escape (не auto-repeat) пришёл не позже windowMs после первого. После срабатывания счёт сбрасывается.
 * Другая клавиша сбрасывает счёт. keyUp и auto-repeat на счёт не влияют.
 */
function createDoubleEsc({ windowMs = 600, now = () => Date.now() } = {}) {
  let armedAt = null;

  function feed(input) {
    if (!input || input.type !== 'keyDown') return false;
    if (input.key !== 'Escape') {
      armedAt = null;
      return false;
    }
    if (input.isAutoRepeat) return false;
    const t = now();
    if (armedAt != null && t - armedAt <= windowMs) {
      armedAt = null;
      return true;
    }
    armedAt = t;
    return false;
  }

  return { feed };
}

module.exports = { createShortcuts, createDoubleEsc };
