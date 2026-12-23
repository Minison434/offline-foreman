'use strict';
// Исполнение быстрых команд (intent из quick/match.js) без модели. Ничего не решает сам: берёт intent и делает действие
// через operator или браузер OfflineForeman. handled:false — команду отдать модели.

const { ALIASES } = require('../operator');

const BROWSER_OFF = 'Браузер OfflineForeman выключен.';
const MAX_SCROLL = 10;

function fail(e) {
  return { ok: false, handled: true, reply: 'Не получилось: ' + (e && e.message ? e.message : String(e)) };
}

/**
 * deps: operator (execute(name,args) -> {ok,result}), browser() -> null | {scroll(dir), newTab(), back()}.
 * Подтверждение опасных команд делает chat-route до вызова run.
 */
function createQuickExec({ operator, browser }) {
  async function browserAction(fn) {
    const b = browser();
    if (!b) return { ok: false, handled: true, reply: BROWSER_OFF };
    await fn(b);
    return null;
  }

  async function repeatScroll(dir, amount) {
    const n = Math.min(MAX_SCROLL, Math.max(1, Number(amount) || 1));
    const off = await browserAction(async (b) => {
      for (let i = 0; i < n; i++) await b.scroll(dir);
    });
    if (off) return off;
    return { ok: true, handled: true, reply: dir === 'up' ? 'Прокрутил вверх.' : 'Прокрутил вниз.' };
  }

  async function run(intent) {
    try {
      if (!intent || typeof intent !== 'object') return { ok: false, handled: false, reply: '' };
      switch (intent.kind) {
        case 'open': {
          const name = intent.app ? (ALIASES[intent.app] || [intent.app])[0] : intent.name;
          const r = await operator.execute('open_app', { name });
          if (!r || !r.ok) return { ok: false, handled: false, reply: '' };
          return { ok: true, handled: true, reply: `Открыл ${name}.` };
        }
        case 'close':
          return { ok: false, handled: false, reply: '' };
        case 'site': {
          if (!intent.url) return { ok: false, handled: false, reply: '' };
          const r = await operator.execute('open_url', { url: intent.url });
          if (!r || !r.ok) return { ok: false, handled: true, reply: 'Не получилось открыть сайт.' };
          return { ok: true, handled: true, reply: 'Открыл сайт.' };
        }
        case 'search': {
          const r = await operator.execute('web_search', { query: intent.query });
          if (!r || !r.ok) return { ok: false, handled: true, reply: 'Не получилось поискать.' };
          return { ok: true, handled: true, reply: `Ищу: ${intent.query}.` };
        }
        case 'scroll':
          return await repeatScroll(intent.dir, intent.amount);
        case 'repeat':
          return await repeatScroll(intent.dir, intent.amount);
        case 'back': {
          const off = await browserAction((b) => b.back());
          if (off) return off;
          return { ok: true, handled: true, reply: 'Назад.' };
        }
        case 'newtab': {
          const off = await browserAction((b) => b.newTab());
          if (off) return off;
          return { ok: true, handled: true, reply: 'Открыл новую вкладку.' };
        }
        default:
          return { ok: false, handled: false, reply: '' };
      }
    } catch (e) {
      return fail(e);
    }
  }

  return { run };
}

module.exports = { createQuickExec };
