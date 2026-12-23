'use strict';
// Маршрут голосовой фразы: слово активации → быстрая команда без модели, либо отдать текст модели, либо ничего (обычный чат).
// Опасная команда подтверждается только кнопкой (confirm). Голосовое «да» никогда не подтверждает.

const { detectWake } = require('./wake');

/**
 * deps: wakeWords (объект из wake-words.json), matcher ({match(text)}), exec ({run(intent)}),
 * assess(text) -> {level}, parseConfirmReply(text), confirm(message, detail) -> Promise<boolean>,
 * cancelConfirms() (по умолчанию no-op), log(entry) (по умолчанию no-op), now() -> ms.
 */
function createChatRoute({
  wakeWords, matcher, exec, assess, parseConfirmReply, confirm,
  cancelConfirms = () => {}, log = () => {}, now = () => Date.now(),
}) {
  function record(route, text, intent, t0) {
    try {
      log({ at: new Date(t0).toISOString(), route, text, intent: intent ? intent.kind : null, ms: now() - t0 });
    } catch {
      /* журнал не должен ломать голос */
    }
  }

  // opts.noWake === true — слово активации не ищется, вся фраза считается командой (используется конвейером после взвода/паузы).
  async function handle(text, opts = {}) {
    const t0 = now();
    let rest;
    if (opts && opts.noWake === true) {
      rest = String(text ?? '').trim();
    } else {
      const wake = detectWake(String(text ?? ''), wakeWords);
      if (!wake.matched) return { route: 'none' };
      rest = wake.rest;
    }

    // В режиме noWake пустая фраза — не команда (конвейер сам решает, что делать с тишиной).
    if (!rest.trim() && opts && opts.noWake === true) return { route: 'none' };
    if (!rest.trim()) {
      record('quick', rest, null, t0);
      return { route: 'quick', reply: 'Слушаю.', ms: now() - t0 };
    }

    if (parseConfirmReply(rest) === 'deny') {
      cancelConfirms();
      record('quick', rest, null, t0);
      return { route: 'quick', reply: 'Отменил.', ms: now() - t0 };
    }

    const intent = matcher.match(rest);
    if (!intent) {
      record('model', rest, null, t0);
      return { route: 'model', text: rest, ms: now() - t0 };
    }

    if (assess(rest).level === 'danger') {
      const ok = await confirm('Голосовая команда требует подтверждения. Выполнить?', rest);
      if (!ok) {
        record('quick', rest, intent, t0);
        return { route: 'quick', reply: 'Отменено.', ms: now() - t0 };
      }
    }

    const r = await exec.run(intent);
    if (!r || !r.handled) {
      record('model', rest, intent, t0);
      return { route: 'model', text: rest, ms: now() - t0 };
    }
    record('quick', rest, intent, t0);
    return { route: 'quick', reply: r.reply, ms: now() - t0 };
  }

  return { handle };
}

/**
 * Решение о голосовом маршруте для chat:send. Выключено (enabled !== true) — route не вызывается вовсе, ответ none.
 * route: объект с handle(text) (createChatRoute).
 */
async function routeChat({ enabled, route, text }) {
  if (enabled !== true) return { route: 'none' };
  return route.handle(text);
}

module.exports = { createChatRoute, routeChat };
