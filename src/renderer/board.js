// Live board of the models and agents in play, their links, the machine and the context.
// Plain DOM; no data from the models is ever inserted as HTML.
const Board = (() => {
  const nodes = new Map(); // id -> node
  let sys = null;
  let ctx = { chars: 0, tokens: null }; // tokens: the context limit of the model's server, null when it does not say
  let timer = null;
  let endState = null; // how the last mission ended when that was not done: "error" or "stopped" (the You node shows it too)
  let viewing = false; // an archived chat is on screen: the board shows "free", the live nodes keep updating

  const $ = (id) => document.getElementById(id);

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function secs(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}${t('unit.s')}` : `${Math.floor(s / 60)}${t('unit.m')} ${s % 60}${t('unit.s')}`;
  }

  /** Applies a partial update coming from the engine. */
  /** The node state for a mission that ended with [status] (the mission.finished event): failures red, stops muted, done is no change. */
  function stateForMission(status) {
    if (status === 'failed' || status === 'error' || status === 'blocked') return 'error';
    if (status === 'stopped' || status === 'budget') return 'stopped';
    return 'done';
  }

  /** A mission has ended: the manager and the live workers show its state, not done or waiting. */
  function missionEnded(status) {
    const st = stateForMission(status);
    if (st === 'done') return;
    endState = st;
    for (const n of nodes.values()) {
      if (n.id === 'manager' || (n.parent === 'manager' && isLive(n))) n.state = st;
    }
    render();
  }

  function onNode(p) {
    if (!p || !p.id) return;
    const n = nodes.get(p.id) || { id: p.id, state: 'idle', tokens: 0 };
    const { at, fresh, ...rest } = p;
    Object.assign(n, rest);
    if (p.state === 'queued') n.queuedAt = at || n.queuedAt;
    if (p.state === 'working') {
      n.since = at || Date.now();
      n.endedAt = null;
      endState = null; // new work: the You node is no longer shown as after a failed mission
    }
    if (p.state === 'done' || p.state === 'error') n.endedAt = at || Date.now();
    nodes.set(p.id, n);
    // a new task starts: finished earlier ones beyond the last two disappear with everything under them
    if (p.fresh) {
      const done = [...nodes.values()].filter((x) => x.parent === 'manager' && isFinished(x) && x.id !== p.id);
      for (const old of done.slice(0, Math.max(0, done.length - 2))) {
        for (const [id, x] of nodes) if (x.parent === old.id) nodes.delete(id);
        nodes.delete(old.id);
      }
    }
    // keep the tree short over a long session: drop the oldest finished workers
    if (nodes.size > 60) {
      for (const [id, old] of nodes) {
        if (id !== 'manager' && isFinished(old)) nodes.delete(id);
        if (nodes.size <= 40) break;
      }
    }
    render();
  }

  let loadedSig = '';
  function onSys(s) {
    sys = s;
    // redraw the board only when the set of loaded models changes, so a click is never lost to a redraw
    const sig = JSON.stringify([s.loaded.map((m) => m.name), s.transient, (s.external || []).map((e) => [e.id, e.status]), (s.externalEvents || []).map((e) => e.at)]);
    if (sig !== loadedSig) {
      loadedSig = sig;
      render();
    }
    renderMachine();
  }

  function setContext(chars, tokens) {
    ctx = { chars, tokens, exact: null };
    renderContext();
  }

  /** The engine's own token estimate of the last manager request, with the context limit. */
  function setUsed(used, max) {
    ctx = { chars: 0, tokens: max, exact: used };
    renderContext();
  }

  const isLoaded = (model) => Boolean(sys?.loaded.some((m) => m.name === model || m.name.startsWith(`${model}:`)));

  /** Per-model stop button: cancels the requests on it and unloads it at once. */
  function killButton(model) {
    const b = el('button', 'kill small', t('models.kill'));
    b.type = 'button';
    b.title = model;
    const busy = sys?.transient?.[model] === 'killing';
    b.disabled = busy;
    b.onclick = async () => {
      b.disabled = true;
      await window.hub.killAgent(model);
    };
    return b;
  }

  function nodeCard(label, n, planned) {
    const state = planned ? 'planned' : n?.state || 'idle';
    const card = el('div', `node ${state}`);
    const head = el('div', 'head');
    head.append(el('span', `dot ${state}`), el('span', 'name', label), el('span', 'pill', t(`st.${state}`)));
    card.appendChild(head);
    if (n?.model) {
      const row = el('div', 'modelrow');
      row.appendChild(el('div', 'model', n.model));
      if (!planned && isLoaded(n.model)) row.appendChild(killButton(n.model));
      card.appendChild(row);
    }
    if (n?.title) card.appendChild(el('div', 'note', n.title));
    if (n) {
      const meta = [];
      if (n.skill) meta.push(t('board.skill', { name: n.skill }));
      if (state === 'working' && n.since) meta.push(secs(Date.now() - n.since));
      if ((state === 'done' || state === 'error') && n.since && n.endedAt) meta.push(secs(n.endedAt - n.since));
      if (state === 'queued' && n.queuedAt) meta.push(t('board.inLine', { t: secs(Date.now() - n.queuedAt) }));
      if (n.tokens) {
        let tk = t('board.tokens', { n: n.tokens });
        const end = n.endedAt || Date.now();
        // speed counts from the first token: loading the model and reading the prompt are not generation
        const from = n.firstAt && n.firstAt > n.since ? n.firstAt : n.since;
        if (from && end > from) tk += ` · ${(n.tokens / ((end - from) / 1000)).toFixed(1)}/s`;
        meta.push(tk);
      }
      if (meta.length) card.appendChild(el('div', 'meta', meta.join(' · ')));
      if (n.note) card.appendChild(el('div', 'note', n.note));
    }
    if (planned) card.appendChild(el('div', 'meta', t('board.notBuilt')));
    return card;
  }

  function link(label, kind) {
    const l = el('div', `link ${kind || ''}`);
    l.append(el('span', 'line'), el('span', '', label));
    return l;
  }

  const MAX_HISTORY = 2; // finished tasks shown as one line; older ones are counted
  const isFinished = (n) => n.state === 'done' || n.state === 'error';
  const isLive = (n) => n.state === 'working' || n.state === 'queued';

  function labelFor(n) {
    if (n.id === 'manager') return t('board.manager');
    if (n.role === 'reviewer') return t('board.reviewer');
    if (n.role === 'operator') return t('board.operator');
    if (n.role === 'tests') return t('board.tests');
    if (n.role === 'coder') return t('board.coder');
    if (n.role === 'general') return t('board.general');
    return t('board.worker');
  }

  /** One line for a finished node, so the tree stays short as models are called. */
  function compactCard(n) {
    const row = el('div', `node compact ${n.state}`);
    const meta = [];
    if (n.since && n.endedAt) meta.push(secs(n.endedAt - n.since));
    if (n.tokens) meta.push(`≈ ${n.tokens}`);
    row.append(el('span', `dot ${n.state}`), el('span', 'name', `${labelFor(n)}: ${n.title || n.model || ''}`), el('span', 'meta', meta.join(' · ')));
    return row;
  }

  /** The nodes whose parent is [parentId], drawn as an indented branch that grows with every call. */
  function branch(parentId, depth) {
    const wrap = el('div', depth ? 'children' : '');
    const kids = [...nodes.values()].filter((n) => n.parent === parentId);
    const finished = kids.filter((n) => isFinished(n) && n.id !== 'manager');
    const hidden = Math.max(0, finished.length - MAX_HISTORY);
    let skipped = 0;
    if (hidden) wrap.appendChild(el('div', 'meta earlier', t('board.earlier', { n: hidden })));
    for (const n of kids) {
      if (isFinished(n) && n.id !== 'manager') {
        if (skipped < hidden) {
          skipped += 1;
          continue;
        }
        wrap.appendChild(compactCard(n));
      } else {
        wrap.appendChild(nodeCard(labelFor(n), n, false));
      }
      // what a finished task did inside (reviewer, tests, arbiter) is hidden: its result is in the chat
      if (!isFinished(n) || n.id === 'manager') {
        const sub = branch(n.id, depth + 1);
        if (sub.childNodes.length) wrap.appendChild(sub);
      }
    }
    return wrap;
  }

  /** Card for a request made by another program (read from the shared request folder). */
  function externalCard(e) {
    const state = e.status === 'waiting' ? 'queued' : e.status === 'running' ? 'working' : e.status === 'done' ? 'done' : 'error';
    const note = state === 'working' && e.quietSec > 20 ? t('board.quiet', { s: e.quietSec }) : e.reason || '';
    const n = { state, model: e.model, title: `${t('board.extWho', { who: e.owner })}: ${e.purpose}`, since: e.runStartedAt || e.startedAt, endedAt: e.endedAt, queuedAt: e.startedAt, tokens: 0, note };
    if (isFinished(n)) return compactCard({ ...n, title: e.purpose, role: '' });
    const card = nodeCard(e.owner || t('board.worker'), n, false);
    const stop = el('button', 'kill small', t('board.stop'));
    stop.type = 'button';
    stop.onclick = async () => {
      stop.disabled = true;
      await window.hub.stopExternal(e.id);
    };
    card.querySelector('.head').appendChild(stop);
    return card;
  }

  /** Nothing runs in the live chat: no nodes and no end state. */
  function isEmpty() {
    return nodes.size === 0 && endState === null;
  }

  /** 'free' when the board shows nothing to follow (new chat or an archived chat on screen), 'live' otherwise. */
  function viewState() {
    return viewing || isEmpty() ? 'free' : 'live';
  }

  /** Shows an archived chat on screen (true) or the live chat (false); the live nodes keep updating either way. */
  function setViewing(v) {
    viewing = Boolean(v);
    render();
  }

  function render() {
    const box = $('board');
    if (!box) return;
    box.replaceChildren();

    if (viewState() === 'free') {
      box.appendChild(el('div', 'meta', t('board.free')));
    } else {
      box.appendChild(nodeCard(t('board.you'), { state: endState || 'done' }, false));
      const manager = nodes.get('manager');
      const mActive = manager && isLive(manager);
      box.appendChild(link(t('board.request'), mActive ? 'live' : ''));
      box.appendChild(nodeCard(t('board.manager'), manager, false));

      const workers = [...nodes.values()].filter((n) => n.parent === 'manager');
      const wActive = workers.some(isLive);
      box.appendChild(link(t('board.task'), wActive ? 'live' : workers.length ? '' : 'planned'));
      const tree = branch('manager', 1);
      if (workers.length === 0) tree.appendChild(nodeCard(t('board.worker'), { state: 'idle' }, false));
      box.appendChild(tree);
    }

    const ext = sys?.external || [];
    if (ext.length) {
      box.appendChild(el('div', 'extlabel', t('board.external')));
      const wrap = el('div', 'children');
      // finished outside requests: show only the last few, the rest are counted
      const doneExt = ext.filter((e) => e.status !== 'running' && e.status !== 'waiting');
      const skip = Math.max(0, doneExt.length - 3);
      if (skip) wrap.appendChild(el('div', 'meta earlier', t('board.earlier', { n: skip })));
      let skipped = 0;
      for (const e of ext) {
        const live = e.status === 'running' || e.status === 'waiting';
        if (!live && skipped < skip) {
          skipped += 1;
          continue;
        }
        wrap.appendChild(externalCard(e));
      }
      box.appendChild(wrap);
    }

    const evs = sys?.externalEvents || [];
    if (evs.length) {
      box.appendChild(el('div', 'extlabel', t('board.guardEvents')));
      const list = el('div', 'guardevents');
      for (const e of evs) {
        const time = new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        list.appendChild(el('div', `guardevent ${e.level}`, `${time} · ${e.guard}${e.model ? ` · ${e.model}` : ''}: ${e.msg}`));
      }
      box.appendChild(list);
    }

    const busy = [...nodes.values()].some(isLive) || ext.some((e) => e.status === 'running' || e.status === 'waiting');
    if (busy && !timer) timer = setInterval(render, 500);
    if (!busy && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  /** A label and a value; [num] marks a numeric value (sizes, percents, counts), which is set in the monospace font. */
  function kv(parent, k, v, num = false) {
    const row = el('div', 'kv');
    row.append(el('span', '', k), el('span', num ? 'num' : '', v));
    parent.appendChild(row);
    return row;
  }

  /** The bar: accent up to 85 %, yellow above 85, red above 97 (design.css colours .bar.warn and .bar.hot). */
  function bar(pct) {
    const b = el('div', pct > 97 ? 'bar hot' : pct > 85 ? 'bar warn' : 'bar');
    const fill = el('span');
    fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    b.appendChild(fill);
    return b;
  }

  /**
   * The machine card as plain data, no DOM: line 1 is the video memory bar with its caption, line 2 the queue state,
   * details are the rest. pct is null when the card reports nothing (then there is no bar).
   */
  function machinePlan(sys, lang = 'en', now = Date.now()) {
    const num = (x) => x.toFixed(1).replace('.', lang === 'ru' ? ',' : '.');
    const g = sys.gpu;
    const mem = ModelView.machineMem(sys);
    const main = sys.mainModel && sys.mainModel.loaded ? sys.mainModel : sys.loaded[0];
    const mainName = main ? main.display || main.name : '';
    const queue = `${t('machine.lock')}: ${sys.holder ? `${sys.holder.purpose || t('machine.busy')} · ${secs(now - sys.holder.since)}` : t('machine.free')}`;
    // the card total counts every program that draws on the card; the models are only a part of it
    const details = [];
    let vram = { pct: null, level: '', caption: `${t('machine.card')}: ${t('machine.nodata')}` };
    if (g) {
      const pct = (g.usedMb / g.totalMb) * 100;
      let caption = `${num(g.usedMb / 1024)} / ${num(g.totalMb / 1024)} ${t('unit.gb')}`;
      if (mainName) caption += ` · ${t('machine.model', { name: mainName })}`;
      vram = { pct, level: pct > 97 ? 'hot' : pct > 85 ? 'warn' : '', caption };
      details.push(
        { k: t('machine.card'), v: g.name },
        { k: t('machine.load'), v: `${g.utilPct}%`, num: true },
        { k: t('machine.vramModels'), v: mem.modelsGb == null ? '—' : `${num(mem.modelsGb)} ${t('unit.gb')}`, num: true },
        { k: t('machine.vramOther'), v: mem.modelsGb == null ? '—' : `${num(Math.max(0, g.usedMb / 1024 - mem.modelsGb))} ${t('unit.gb')}`, num: true },
      );
    } else {
      details.push({ k: t('machine.card'), v: t('machine.nodata') });
    }
    if (sys.loaded.length === 0) details.push({ k: t('machine.mem'), v: t('machine.nothing') });
    sys.loaded.forEach((m, i) => {
      const r = mem.rows[i];
      details.push({ k: t('machine.mem'), v: r.vramGb == null ? r.label : `${r.label} · ${r.vramGb} ${t('unit.gb')}`, kill: m.name });
    });
    return { vram, queue, details };
  }

  function renderMachine() {
    const box = $('machine');
    if (!box || !sys) return;
    const plan = machinePlan(sys, I18N.lang);
    const wasOpen = Boolean(box.querySelector('details')?.open); // a redraw keeps the details as the person left them
    box.replaceChildren();
    box.appendChild(el('div', 'mline', plan.vram.caption));
    if (plan.vram.pct != null) box.appendChild(bar(plan.vram.pct));
    box.appendChild(el('div', 'mline muted', plan.queue));
    const det = document.createElement('details');
    det.className = 'mdetails';
    det.open = wasOpen;
    det.appendChild(el('summary', '', t('machine.more')));
    for (const r of plan.details) {
      const row = kv(det, r.k, r.v, Boolean(r.num));
      if (r.kill) row.lastChild.appendChild(killButton(r.kill));
    }
    box.appendChild(det);
  }

  /** The Context card has something to show only when the limit of the model is known. */
  function contextShown() {
    return ctx.tokens > 0;
  }

  function renderContext() {
    const box = $('ctx');
    if (!box) return;
    box.replaceChildren();
    const used = ctx.exact !== null && ctx.exact !== undefined ? ctx.exact : Math.round(ctx.chars / 4);
    if (!contextShown()) return; // no limit known: nothing to show, no made-up numbers and no dash
    const max = ctx.tokens;
    const meter = bar((used / max) * 100);
    if (used / max >= 0.8) meter.classList.add('warn');
    box.appendChild(meter);
    kv(box, t('ctx.chat'), `≈ ${used} / ${max}`, true);
  }

  render();
  renderContext();
  /** A new chat starts with an empty board. */
  function clear() {
    nodes.clear();
    endState = null;
    render();
  }

  /** Redraws everything in the current language. */
  function refresh() {
    render();
    renderMachine();
    renderContext();
  }
  return { onNode, onSys, setContext, setUsed, refresh, clear, stateForMission, missionEnded, setViewing, isEmpty, viewState, machinePlan, contextShown };
})();

window.hub.onNode(Board.onNode);
window.hub.onSys(Board.onSys);
