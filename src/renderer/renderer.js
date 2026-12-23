const $ = (id) => document.getElementById(id);
// the theme is applied once, before anything is painted
Theme.apply(Theme.load(localStorage), document.documentElement, localStorage);

// settings open as a dialog over the page (setnav.js decides which section; the chat under it stays)
let currentSection = 'general'; // the section on the left list that the right panel shows
let settingsQuery = ''; // the text of the settings search; while it is not empty the panel shows matches of every section
const navBtns = new Map(); // section id -> its button in #setnav
const settingsNav = SettingsNav.createSettingsNav({ dialog: $('settingsdlg'), select: selectSection });
const openSettings = (section) => settingsNav.open(section);
const closeSettings = () => $('settingsdlg').close();

function show(view) {
  if (settingsNav.route(view)) return; // security and samples are settings views: the dialog opens, the view under it stays
  for (const v of ['chat', 'models', 'memory', 'skills']) {
    $(`view-${v}`).hidden = v !== view;
    $(`tab-${v}`).classList.toggle('active', v === view);
  }
  $('composer').hidden = view !== 'chat';
  paintRight();
  if (view === 'chat') paintTitle();
  else {
    // the page title is the name of the page; the language switch translates it through data-i18n
    const title = $('title');
    title.dataset.i18n = `nav.${view}`;
    title.textContent = t(`nav.${view}`);
  }
}

// the chat's title on screen; empty for a new chat
let chatTitleText = '';
/** Writes the chat title into #title while the chat view is on screen (a page title is never overwritten). */
function paintTitle() {
  if ($('view-chat').hidden) return;
  const title = $('title');
  if (chatTitleText) {
    delete title.dataset.i18n;
    title.textContent = chatTitleText;
  } else {
    title.dataset.i18n = 'chat.title';
    title.textContent = t('chat.title');
  }
}
$('tab-chat').onclick = () => show('chat');
$('tab-models').onclick = () => show('models');
$('tab-security').onclick = () => show('security');
$('settingsdlg').addEventListener('close', () => $('tab-security').focus()); // Esc or close: the focus goes back to the sidebar
$('setclose').onclick = closeSettings;
$('setsearch').addEventListener('input', () => { settingsQuery = $('setsearch').value.trim(); paintPanel(); });
$('setnav').addEventListener('keydown', (e) => {
  const ids = SetSections.SECTIONS.map((sec) => sec.id);
  const i = ids.indexOf(currentSection);
  let j;
  if (e.key === 'ArrowDown') j = (i + 1) % ids.length;
  else if (e.key === 'ArrowUp') j = (i - 1 + ids.length) % ids.length;
  else if (e.key === 'Home') j = 0;
  else if (e.key === 'End') j = ids.length - 1;
  else return;
  e.preventDefault();
  selectSection(ids[j]);
  navBtns.get(ids[j]).focus();
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === ',') {
    e.preventDefault();
    openSettings();
  }
});
$('tab-memory').onclick = () => {
  show('memory');
  loadMemory();
};
$('tab-skills').onclick = () => {
  show('skills');
  loadSkills();
};

let installed = [];
let statusState = null;
let runAllOn = false; // the session switch "run every command"; the main process keeps the real state

function renderStatus() {
  if (!statusState) return;
  const down = statusState.down !== undefined;
  // a friendly sentence replaces the raw one; a raw reason keeps the "Ollama unavailable: <reason>" prefix
  if (down) {
    const friendly = ErrText.friendlyError(statusState.down);
    $('status').textContent = friendly !== String(statusState.down) ? t('status.down', { err: friendly }) : t('status.downRaw', { err: friendly });
  } else $('status').textContent = t(statusState.strata ? 'status.upStrata' : 'status.up', { n: statusState.n });
  $('status').title = down ? String(statusState.down) : ''; // the raw reason for those who need it
}
let sysNow = { loaded: [], transient: {} };

// the right panel (board, machine, context) belongs to the chat only; on the chat it folds into one line over the feed
let rightCollapsed = localStorage.getItem('hub.rightCollapsed') === '1';
/** Paints the right panel, its one-line strip and the grid for the view on screen. The strip needs GPU data; without it the panel stays open. */
function paintRight() {
  const chat = !$('view-chat').hidden;
  const gpu = Steps.gpuLine(sysNow, I18N.lang);
  const collapsed = chat && rightCollapsed && gpu !== '';
  $('app').classList.toggle('noright', !chat);
  $('app').classList.toggle('collapsed', collapsed);
  $('right').hidden = !chat || collapsed;
  $('railbar').hidden = !collapsed;
  $('railtext').textContent = gpu;
  $('rcollapse').hidden = gpu === '';
}
function setRightCollapsed(v) {
  rightCollapsed = v;
  localStorage.setItem('hub.rightCollapsed', v ? '1' : '0');
  paintRight();
}
$('rcollapse').onclick = () => setRightCollapsed(true);
$('rexpand').onclick = () => setRightCollapsed(false);
paintRight();

/** Models tab: one row per installed model with its state and Start / Kill buttons. */
/** A row has one visible main button; role 'hov' shows on hover or focus only, 'quiet' is a plain red text button. */
function rowRole(b, role) {
  if (role !== 'main') b.classList.add('hov');
  if (role === 'quiet') b.classList.add('quiet');
  return b;
}

/** The main model (Strata) as the first row of the Models list. */
function mainModelItem(mm, row) {
  const busy = sysNow.transient?.[mm.id];
  const li = document.createElement('li');
  li.className = `agent ${row.state}`;
  const info = document.createElement('span');
  info.className = 'agent-info';
  info.textContent = row.ctx == null ? row.display : `${row.display} · ${row.ctx} ctx`;
  const tags = document.createElement('div');
  tags.className = 'tags';
  for (const r of row.roles) tags.appendChild(Object.assign(document.createElement('span'), { className: 'tag', textContent: t(`role.${r}`) }));
  info.appendChild(tags);
  const pill = document.createElement('span');
  pill.className = `pill ${row.state}`;
  pill.textContent = t(`st.${row.state}`);
  const ready = row.state === 'ready';
  const talk = rowRole(document.createElement('button'), ready ? 'main' : 'hov');
  talk.textContent = t('models.talk');
  talk.title = t('models.talkHint');
  talk.onclick = () => {
    setDirect(mm.id);
    show('chat');
    $('input').focus();
  };
  const buttons = [info, pill, talk];
  if (row.canStart) {
    const start = rowRole(document.createElement('button'), ready ? 'hov' : 'main');
    start.textContent = row.state === 'ready' ? t('models.reload') : t('models.start');
    start.disabled = Boolean(busy);
    start.onclick = async () => {
      const r = await window.hub.startAgent(mm.id);
      $('agentmsg').textContent = r.ok ? t('models.ready', { model: mm.id, s: Math.round(r.ms / 1000) }) : t('models.startFail', { err: r.error });
    };
    buttons.push(start);
  }
  if (row.canStop) {
    const kill = rowRole(document.createElement('button'), 'quiet');
    kill.classList.add('kill');
    kill.textContent = t('models.kill');
    kill.disabled = !mm.loaded || busy === 'killing';
    kill.onclick = async () => {
      const r = await window.hub.killAgent(mm.id);
      $('agentmsg').textContent = r.ok ? t('models.killed', { model: mm.id, method: r.method }) : t('models.killFail', { err: r.error || t('models.stillLoaded') });
    };
    buttons.push(kill);
  }
  li.append(...buttons);
  return li;
}

function renderModels() {
  const list = $('models');
  list.replaceChildren();
  const mainRow = ModelView.mainRow(sysNow.mainModel);
  if (mainRow) list.appendChild(mainModelItem(sysNow.mainModel, mainRow));
  for (const m of installed) {
    const busy = m.cloud ? null : sysNow.transient?.[m.name];
    const mem = m.cloud ? { cloud: true } : sysNow.loaded.find((l) => l.name === m.name || l.name.startsWith(`${m.name}:`));
    const state = busy || (mem ? 'ready' : 'offline');
    const li = document.createElement('li');
    li.className = `agent ${state}`;
    const info = document.createElement('span');
    info.className = 'agent-info';
    info.textContent = m.cloud ? `${m.name} · ${t('cloud.tag')}` : `${m.name} · ${m.params} · ${m.sizeGb} GB`;
    const tags = document.createElement('div');
    tags.className = 'tags';
    for (const c of m.capabilities) tags.appendChild(Object.assign(document.createElement('span'), { className: 'tag', textContent: c }));
    info.appendChild(tags);
    const pill = document.createElement('span');
    pill.className = `pill ${state}`;
    pill.textContent = t(`st.${state}`);
    const start = rowRole(document.createElement('button'), mem ? 'hov' : 'main');
    start.textContent = mem ? t('models.reload') : t('models.start');
    start.disabled = Boolean(busy);
    start.onclick = async () => {
      const r = await window.hub.startAgent(m.name);
      $('agentmsg').textContent = r.ok ? t('models.ready', { model: m.name, s: Math.round(r.ms / 1000) }) : t('models.startFail', { err: r.error });
    };
    const kill = rowRole(document.createElement('button'), 'quiet');
    kill.classList.add('kill');
    kill.textContent = t('models.kill');
    kill.disabled = !mem || busy === 'killing';
    kill.onclick = async () => {
      const r = await window.hub.killAgent(m.name);
      $('agentmsg').textContent = r.ok ? t('models.killed', { model: m.name, method: r.method }) : t('models.killFail', { err: r.error || t('models.stillLoaded') });
    };
    const talk = rowRole(document.createElement('button'), mem || m.cloud ? 'main' : 'hov');
    talk.textContent = t('models.talk');
    talk.title = t('models.talkHint');
    talk.disabled = m.capabilities.length === 1 && m.capabilities[0] === 'embedding';
    talk.onclick = () => {
      setDirect(m.name);
      show('chat');
      $('input').focus();
    };
    if (m.cloud) li.append(info, talk);
    else li.append(info, pill, talk, start, kill);
    list.appendChild(li);
  }
}

const statusGate = StatusGate.create({ threshold: 3 });
async function loadModels() {
  const res = await window.hub.listModels();
  const shown = statusGate.update(res); // null: one failed check is not shown yet, the line keeps what it had
  if (shown) {
    statusState = shown;
    renderStatus();
  }
  if (!res.ok) return;
  installed = res.models;
  renderModels();
  showCloudState();
}
window.hub.onSys((s) => {
  sysNow = s;
  renderModels();
  paintRight();
});
$('killall').onclick = async () => {
  const rs = await window.hub.killAll();
  $('agentmsg').textContent = rs.length ? t('models.allStopped', { ok: rs.filter((r) => r.ok).length, all: rs.length }) : t('models.nothing');
};

// ---- Protection settings ----
let state = null; // {schema, defaults, values}
const inputs = new Map(); // key -> {spec, el, read, write, row, status, statusTimer}

// one setting = one settings:set call, the answer is shown in the row (SetSave in setsave.js does the logic)
const settingDeps = {
  setSetting: async (key, value) => {
    const res = await window.hub.setSetting(key, value);
    if (res && res.values) {
      const prev = state ? state.values : null;
      state.values = res.values;
      if (SetSave.modelsChanged(prev, res.values)) loadModels(); // the model list follows the new server/cloud/role values
    }
    if (res && Array.isArray(res.problems)) showProblems(res.problems);
    return res;
  },
  setStatus: (key, st) => {
    setRowStatus(key, st);
    refreshHighlight();
  },
  getValue: (key) => (state ? state.values[key] : undefined),
};

function setRowStatus(key, st) {
  const it = inputs.get(key);
  if (!it) return;
  clearTimeout(it.statusTimer);
  const el = it.status;
  el.className = `rowstatus ${st.status}`;
  if (st.status === 'saving') el.textContent = t('sec.saving');
  else if (st.status === 'saved') el.textContent = t('sec.saved');
  else if (st.status === 'cancelled') el.textContent = t('sec.cancelled');
  else el.textContent = t('sec.notsaved', { reason: st.reason || '' });
  // "saved" goes away after 2 s, a failure stays until the next change
  if (st.status === 'saved') it.statusTimer = setTimeout(() => { el.textContent = ''; }, 2000);
}

// writes the values into the fields that are not being edited right now
function applyValues(values) {
  if (!state) return;
  state.values = values;
  for (const [key, it] of inputs) if (it.el !== document.activeElement) it.write(values[key]);
  syncAutonomy();
  refreshHighlight();
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function makeInput(spec, value) {
  if (spec.type === 'boolean') {
    const el = document.createElement('input');
    el.type = 'checkbox';
    el.checked = value;
    return { el, read: () => el.checked, write: (v) => { el.checked = v; } };
  }
  if (spec.type === 'number') {
    const el = document.createElement('input');
    el.type = 'number';
    el.min = spec.min;
    el.max = spec.max;
    if (spec.float) el.step = 'any';
    el.value = value;
    // allowEmpty: an empty box means "not set" (null), not 0
    return { el, read: () => (spec.allowEmpty && el.value.trim() === '' ? null : Number(el.value)), write: (v) => { el.value = v; } };
  }
  if (spec.type === 'string') {
    const el = document.createElement('input');
    el.type = 'text';
    el.value = value;
    return { el, read: () => el.value.trim(), write: (v) => { el.value = v; } };
  }
  if (spec.type === 'enum') {
    const el = document.createElement('select');
    for (const o of spec.options) el.add(new Option(t(`opt.${o}`, null, o), o));
    el.value = value;
    return { el, read: () => el.value, write: (v) => { el.value = v; } };
  }
  const el = document.createElement('textarea');
  el.value = value.join('\n');
  return {
    el,
    read: () => el.value.split('\n').map((s) => s.trim()).filter(Boolean),
    write: (v) => { el.value = v.join('\n'); },
  };
}

function refreshHighlight() {
  for (const { spec, read, row } of inputs.values()) {
    const cur = read();
    row.classList.toggle('changed', !same(cur, state.defaults[spec.key]));
    row.classList.toggle('risky-now', SetSections.isRiskyNow(spec.key, { [spec.key]: cur }, state.risky));
  }
  refreshRisk();
}

// the red dots: the number of risky settings on the whole settings tab and in each section of the list
function paintDot(dot, n) {
  if (!dot) return;
  dot.hidden = n === 0;
  dot.textContent = n > 0 ? String(n) : '';
  dot.setAttribute('aria-label', t('set.riskcount', { n }));
}
function refreshRisk() {
  if (!state) return;
  paintDot($('secdot'), SetSections.riskyCount(state.values, state.risky));
  for (const [id, b] of navBtns) paintDot(b.querySelector('.riskdot'), SetSections.sectionRisky(id, state.schema, state.values, state.risky));
}

const settingTitle = (spec) => t(`set.${spec.key}.title`, null, spec.title);

// the left list: every section of SetSections, with its name and the count of risky settings turned on
function paintNav() {
  navBtns.clear();
  $('setnav').replaceChildren(...SetSections.SECTIONS.map(({ id }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'setnavbtn';
    b.id = `setnav-${id}`;
    b.setAttribute('role', 'tab');
    const sel = id === currentSection;
    b.setAttribute('aria-selected', String(sel));
    b.tabIndex = sel ? 0 : -1;
    const label = document.createElement('span');
    label.textContent = t(`sect.${id}`);
    const dot = document.createElement('span');
    dot.className = 'riskdot';
    dot.hidden = true;
    b.append(label, dot);
    b.onclick = () => selectSection(id);
    navBtns.set(id, b);
    return b;
  }));
  refreshRisk();
}

function selectSection(id) {
  currentSection = id;
  paintNav();
  paintPanel();
}

// the voice samples node lives in a hidden holder while another section is on screen, so a repaint never loses it
function parkSamples() {
  const v = $('view-samples');
  v.hidden = true;
  $('sampholder').appendChild(v);
}

function specialRow(titleKey, descKey, control) {
  const row = document.createElement('div');
  row.className = 'row';
  const text = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'title';
  const label = document.createElement('label');
  label.htmlFor = control.id;
  label.textContent = t(titleKey);
  title.append(label);
  const desc = document.createElement('div');
  desc.className = 'desc';
  desc.id = `desc-${control.id}`;
  desc.textContent = t(descKey);
  control.setAttribute('aria-describedby', desc.id);
  text.append(title, desc);
  row.append(text, control);
  return row;
}

function linkRow(key, onClick) {
  const row = document.createElement('div');
  row.className = 'row';
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'setlink';
  b.textContent = t(key);
  b.onclick = onClick;
  row.append(b);
  return row;
}

// rows that are not from SCHEMA: the language and the theme in General, links to Memory and Skills
function specialNodes(id) {
  const out = [];
  if (id === 'general') {
    const lang = document.createElement('select');
    lang.id = 'set-special-lang';
    lang.append(new Option('Русский', 'ru'), new Option('English', 'en'));
    lang.value = I18N.lang;
    lang.onchange = () => I18N.setLang(lang.value);
    out.push(specialRow('set.lang.title', 'set.lang.desc', lang));
    const theme = document.createElement('select');
    theme.id = 'set-special-theme';
    theme.append(...Theme.MODES.map((m) => new Option(t(`theme.${m}`), m)));
    theme.value = Theme.load(localStorage);
    theme.onchange = () => Theme.apply(theme.value, document.documentElement, localStorage);
    out.push(specialRow('set.theme.title', 'set.theme.desc', theme));
  }
  if (id === 'memory') out.push(linkRow('set.openMemory', () => { closeSettings(); $('tab-memory').click(); }));
  if (id === 'skills') out.push(linkRow('set.openSkills', () => { closeSettings(); $('tab-skills').click(); }));
  return out;
}

// one setting = one row: the label, the description, the status line and the control (SetSave does the saving)
function buildRow(spec) {
  const row = document.createElement('div');
  row.className = 'row';
  const text = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'title';
  const input = makeInput(spec, state.values[spec.key]);
  const id = `set-${spec.key}`;
  const desc = document.createElement('div');
  desc.className = 'desc';
  desc.id = `desc-${spec.key}`;
  input.el.id = id;
  input.el.setAttribute('aria-describedby', desc.id);
  if (spec.type === 'boolean') input.el.setAttribute('role', 'switch');
  const label = document.createElement('label');
  label.htmlFor = id;
  label.textContent = settingTitle(spec);
  title.append(label);
  if (SetSections.isRisky(spec.key, state.values, state.risky)) {
    const shield = document.createElement('span');
    shield.className = 'shield';
    shield.setAttribute('aria-hidden', 'true');
    shield.textContent = '⛨';
    const word = document.createElement('span');
    word.className = 'riskword';
    word.textContent = t('set.risky');
    title.append(shield, word);
  }
  if (spec.status === 'planned' || spec.status === 'active') {
    const badge = document.createElement('span');
    badge.className = `badge ${spec.status}`;
    badge.textContent = spec.status === 'planned' ? t('set.planned') : t('st.works');
    title.append(badge);
  }
  desc.textContent = t(`set.${spec.key}.desc`, null, spec.description);
  const status = document.createElement('span');
  status.className = 'rowstatus';
  status.setAttribute('aria-live', 'polite');
  text.append(title, desc, status);
  row.append(text, input.el);
  input.el.addEventListener('input', refreshHighlight);
  inputs.set(spec.key, { spec, row, el: input.el, read: input.read, write: input.write, status, statusTimer: 0 });
  SetSave.bindInput(input.el, spec, input.read, input.write, settingDeps);
  return row;
}

// the right panel: the current section (with its subsections), or while searching the matches of every section
function paintPanel() {
  if (!state) return;
  inputs.clear();
  parkSamples();
  const q = settingsQuery;
  const sections = SetSections.sectionsOf(state.schema, q, settingTitle);
  const list = q ? sections : sections.filter((sec) => sec.id === currentSection);
  const nodes = [];
  $('settitle').textContent = q ? t('set.search') : t(`sect.${currentSection}`);
  if (!q) nodes.push(...specialNodes(currentSection));
  let rows = 0;
  for (const sec of list) {
    if (q) {
      const h = document.createElement('h2');
      h.className = 'setsecname';
      h.textContent = t(`sect.${sec.id}`);
      nodes.push(h);
    }
    for (const sub of sec.subs) {
      if (sub.id) {
        const h = document.createElement('h3');
        h.className = 'grp';
        h.textContent = t(`sub.${sub.id}`);
        nodes.push(h);
      }
      for (const spec of sub.items) {
        nodes.push(buildRow(spec));
        rows++;
      }
    }
  }
  if (q && rows === 0) {
    const none = document.createElement('div');
    none.className = 'hint';
    none.textContent = t('set.none');
    nodes.push(none);
  }
  const panel = $('settings');
  panel.replaceChildren(...nodes);
  if (currentSection === 'voice' && !q) {
    const v = $('view-samples');
    v.hidden = false;
    panel.appendChild(v);
  }
  refreshHighlight();
}

function renderSettings() {
  if (!state) return;
  $('file').textContent = state.file;
  $('setsearch').setAttribute('aria-label', t('set.search'));
  $('setclose').setAttribute('aria-label', t('sect.back'));
  paintNav();
  paintPanel();
}

function showProblems(problems) {
  const p = $('problems');
  p.hidden = problems.length === 0;
  p.textContent = problems.join('; ');
}

// the autonomy switch next to the input: ask before each task, or let tasks and plans run on their own
function syncAutonomy() {
  if (state) $('autonomy').value = state.values.planOnly ? 'plan' : state.values.confirmToolCalls ? 'ask' : 'auto';
}
$('autonomy').onchange = async () => {
  const mode = $('autonomy').value;
  let res = await window.hub.setSetting('planOnly', mode === 'plan');
  if (mode !== 'plan') res = await window.hub.setSetting('confirmToolCalls', mode === 'ask');
  if (res && res.values) state.values = res.values;
  syncAutonomy();
};
// the main process tells every window about a change (also from the other window or the file)
window.hub.onSettingsChanged((values) => {
  const prev = state && state.values;
  applyValues(values);
  if (SetSave.modelsChanged(prev, values)) loadModels();
});
async function loadSettings() {
  state = await window.hub.getSettings();
  renderSettings();
  syncAutonomy();
  showProblems(state.problems);
  showCloudState();
}

// the cloud key: pasted here, kept by the app core (encrypted), never read back
let cloudProvidersFilled = false;
async function showCloudState(note) {
  const st = await window.hub.cloudStatus();
  if (!cloudProvidersFilled) {
    const sel = $('cloud-provider');
    sel.replaceChildren(...[['auto', t('cloud.auto')], ...st.providers.map((p) => [p.id, p.name]), ['custom', t('cloud.other')]].map(([v, label]) => new Option(label, v)));
    sel.onchange = () => { $('cloud-url').hidden = sel.value !== 'custom'; };
    cloudProvidersFilled = true;
  }
  $('cloud-state').textContent = note || (st.hasKey && st.enabled ? t('cloud.connected', { host: st.host, n: installed.filter((m) => m.cloud).length }) : t('cloud.nokey'));
}
$('cloud-save').onclick = async () => {
  const key = $('cloud-key').value.trim();
  if (!key) return;
  $('cloud-state').textContent = '…';
  const r = await window.hub.cloudConnect(key, $('cloud-provider').value, $('cloud-url').value);
  $('cloud-key').value = '';
  if (r.ok) await loadModels();
  showCloudState(r.ok ? t('cloud.connected', { host: r.host, n: r.n }) : t('cloud.fail', { err: r.error }));
};
$('cloud-clear').onclick = async () => {
  await window.hub.cloudDisconnect();
  await loadModels();
  showCloudState(t('cloud.disconnected'));
};

// "Restore safe values for this section": only the keys of the section on screen, each saved at once
function sectionKeys(id) {
  const sec = SetSections.sectionsOf(state.schema, '', null).find((x) => x.id === id);
  return sec ? sec.subs.flatMap((sub) => sub.items.map((spec) => spec.key)) : [];
}
$('reset').onclick = async () => {
  if (!state || !window.confirm(t('set.confirmResetSection'))) return;
  const plan = SetSave.resetPlan(state.values, state.defaults, sectionKeys(currentSection));
  for (const [key, def] of plan) {
    const res = await window.hub.setSetting(key, def);
    if (res && res.values) state.values = res.values;
  }
  applyValues(state.values);
  $('saved').textContent = t('sec.saved');
  setTimeout(() => { $('saved').textContent = ''; }, 2000);
  loadModels();
};

loadModels();
setInterval(loadModels, 10000); // the status line follows the server: up after a while, down after failed checks
loadSettings();
setTimeout(() => loadChats(), 0);

// ---- Chat with the manager ----
// Everything happens inside one flow: messages, task cards and run cards. A run card shows its process (checks, output,
// script) in a block that is open while the task works and folds itself when it is done; the result is a normal message.
let chatChars = 0;
let ctxExact = null; // the engine's own estimate of the last manager request
let warned = false;
const plan = { active: false, more: false, steps: 0, limit: 8 };
// the checklist of a plan: the manager lists the steps, each task that runs ticks one off
let planList = null;
function showPlanList(steps) {
  if (planList && planList.steps.length === steps.length) return;
  if (planList) planList.card.remove();
  const card = document.createElement('div');
  card.className = 'card steps';
  const title = document.createElement('b');
  title.textContent = t('plan.listTitle');
  const ul = document.createElement('ul');
  ul.className = 'planlist';
  const items = steps.map((text) => {
    const li = document.createElement('li');
    li.className = 'pending';
    const mark = document.createElement('span');
    mark.className = 'mark';
    const label = document.createElement('span');
    label.textContent = text;
    li.append(mark, label);
    ul.appendChild(li);
    return li;
  });
  card.append(title, ul);
  $('log').appendChild(card);
  planList = { steps, done: 0, items, card };
  followBottom();
}
function markPlan(i, state) {
  if (planList && planList.items[i]) planList.items[i].className = state;
}
let run = null; // the run card that receives the events now
let sendBusy = false; // a message is on its way: the manager or a direct model has not answered yet

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Scrolling: follow new content only while the reader is at the bottom; otherwise show a button to jump down.
const scroller = () => document.querySelector('main');
let stick = true;
const nearBottom = () => scroller().scrollHeight - scroller().scrollTop - scroller().clientHeight < 80;
function followBottom() {
  if (stick) scroller().scrollTop = scroller().scrollHeight;
  $('jump').hidden = stick || !JumpVis.visible(scroller());
}
scroller().addEventListener('scroll', () => {
  stick = nearBottom();
  $('jump').hidden = stick || !JumpVis.visible(scroller());
});
$('jump').onclick = () => {
  stick = true;
  followBottom();
};

function updateContext() {
  if (ctxExact) Board.setUsed(ctxExact.used, ctxExact.max);
  else Board.setContext(chatChars, state ? limitOf(state.values.managerModel) : undefined);
  paintContextCard();
}
// the Context card shows only in a chat with messages and only when the limit is known
function paintContextCard() {
  $('ctxcard').hidden = !($('log').children.length && Board.contextShown());
}
new MutationObserver(paintContextCard).observe($('log'), { childList: true });

// the context limit of a model as its server reports it (the main process, kept 30 s); undefined until the answer comes, null when the server does not say
const limitByModel = new Map(); // model -> { max, at, pending }
function limitOf(model) {
  if (!model) return undefined;
  const e = limitByModel.get(model);
  const now = Date.now();
  if (!e || (!e.pending && now - e.at > 30000)) {
    limitByModel.set(model, { max: e ? e.max : undefined, at: e ? e.at : now, pending: true });
    window.hub.serverContextLimit(model)
      .catch(() => null)
      .then((max) => {
        limitByModel.set(model, { max, at: Date.now(), pending: false });
        updateContext();
        renderRunbar();
      });
  }
  return e ? e.max : undefined;
}

/** Splits a text into plain parts and fenced code blocks. */
function splitFences(text) {
  const parts = [];
  const re = /```([\w+#.-]*)[^\n]*\n([\s\S]*?)(```|$)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ type: 'text', text: text.slice(last, m.index) });
    parts.push({ type: 'code', lang: m[1] || '', code: m[2].replace(/\n$/, '') });
    last = m.index + m[0].length;
    if (m[0].length === 0) break;
  }
  if (last < text.length) parts.push({ type: 'text', text: text.slice(last) });
  return parts;
}

function copyText(text) {
  const done = () => true;
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text));
  return Promise.resolve(fallbackCopy(text));
}
function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  return ok;
}

/** An answer as the reader wants it: code blocks fold (short ones stay open) with a Copy button, long text folds to a preview. */
const FILE_EXT = { python: 'py', py: 'py', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', dart: 'dart', json: 'json', html: 'html', css: 'css', bash: 'sh', sh: 'sh', sql: 'sql', markdown: 'md', md: 'md', yaml: 'yml', yml: 'yml', csv: 'csv' };
function fileNameFor(lang) {
  const ext = FILE_EXT[String(lang || '').toLowerCase()];
  return ext ? 'solution.' + ext : 'result.txt';
}

function renderRich(parent, text) {
  for (const part of splitFences(String(text))) {
    if (part.type === 'text') {
      const body = part.text.replace(/^\n+|\s+$/g, '');
      if (!body) continue;
      if (body.length > 1400) {
        const det = el('details', 'longtext');
        const preview = body.slice(0, 220).replace(/\s+/g, ' ');
        const inner = el('div', 'md');
        Markdown.render(inner, body, el);
        det.append(el('summary', '', `${preview}… ${t('text.more', { n: body.length })}`), inner);
        parent.appendChild(det);
      } else Markdown.render(parent, body, el);
    } else {
      const lines = part.code.split('\n').length;
      const det = el('details', 'code');
      det.open = lines <= 10;
      const sum = el('summary');
      sum.append(el('span', 'code-name', `${part.lang || 'code'} · ${t('code.lines', { n: lines })}`));
      const copy = el('button', 'copy', t('code.copy'));
      copy.type = 'button';
      copy.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        copyText(part.code).then(() => {
          copy.textContent = t('code.copied');
          setTimeout(() => { copy.textContent = t('code.copy'); }, 1500);
        });
      };
      const save = el('button', 'copy', t('code.save'));
      save.type = 'button';
      save.onclick = async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const r = await window.hub.saveFile(part.code, fileNameFor(part.lang));
        if (r.ok) {
          save.textContent = t('code.saved');
          setTimeout(() => { save.textContent = t('code.save'); }, 1500);
        }
      };
      sum.append(copy, save);
      det.append(sum, el('pre', '', part.code));
      parent.appendChild(det);
    }
  }
}

/** Small buttons under a message: copy it; for your own message also put it back into the box to edit and resend. */
function msgTools(kind, text) {
  const bar = el('div', 'msgtools');
  const copy = el('button', 'tool', t('msg.copy'));
  copy.type = 'button';
  copy.onclick = () => copyText(text).then(() => {
    copy.textContent = t('code.copied');
    setTimeout(() => { copy.textContent = t('msg.copy'); }, 1500);
  });
  bar.appendChild(copy);
  if (kind === 'user') {
    const edit = el('button', 'tool', t('msg.edit'));
    edit.type = 'button';
    edit.onclick = () => {
      $('input').value = text;
      autosize();
      $('input').focus();
    };
    bar.appendChild(edit);
  }
  return bar;
}

function addMsg(kind, text) {
  const d = el('div', `msg ${kind}`);
  if (kind === 'bot') renderRich(d, text);
  else d.textContent = text;
  if (kind === 'bot' || kind === 'user') d.appendChild(msgTools(kind, text));
  $('log').appendChild(d);
  chatChars += text.length;
  updateContext();
  followBottom();
  return d;
}

/** The card that proposes a task: details are folded, the person presses Run. */
function addTaskCard(task, more) {
  const card = el('div', 'card task');
  card.appendChild(el('div', 'card-title', t('task.head', { title: task.title, role: task.role })));
  const det = el('details');
  det.appendChild(el('summary', '', t('task.details')));
  const dl = el('dl');
  const rows = [
    [t('task.goal'), task.goal],
    [t('task.inputs'), task.inputs.join('\n')],
    [t('task.constraints'), task.constraints.join('\n')],
    [t('task.acceptance'), task.acceptance.join('\n')],
    [t('task.output'), task.output_format],
    [t('task.skill'), task.skill && task.skill !== 'none' ? task.skill : ''],
  ];
  for (const [k, v] of rows) {
    if (!v) continue;
    dl.append(el('dt', '', k), el('dd', '', v));
  }
  det.appendChild(dl);
  const go = el('button', 'primary', t('task.run'));
  const no = el('button', '', t('task.dismiss'));
  go.onclick = () => startRun(task, { replace: card, more });
  no.onclick = () => {
    card.remove();
    plan.active = false;
  };
  card.append(det, el('div', 'card-actions'));
  card.lastChild.append(go, no);
  $('log').appendChild(card);
  followBottom();
  card.scrollIntoView({ block: 'nearest' });
}

/** The card of a running task. [more]: more steps of a plan follow it. */
function startRun(task, { replace = null, more = false, auto = false } = {}) {
  const card = el('div', 'card run');
  const det = el('details');
  det.open = true;
  const sum = el('summary');
  const dot = el('span', 'dot working');
  const name = el('b', '', task.title);
  const status = el('span', 'rstatus', t('run.starting'));
  sum.append(dot, name, status);
  const body = el('div', 'rbody');
  const checks = el('ul', 'checks');
  const thinkBox = el('details');
  thinkBox.hidden = true;
  thinkBox.append(el('summary', '', t('chat.reasoning')));
  const think = el('pre');
  thinkBox.appendChild(think);
  const out = el('pre', 'out');
  const evBox = el('details');
  evBox.hidden = true;
  evBox.append(el('summary', '', t('chat.evidence')));
  const evidence = el('pre');
  evBox.appendChild(evidence);
  // the status line over the feed while it works: step, context, speed, model; the buttons: stop, add a note, stop the model
  const runbar = el('div', 'runbar');
  const barLine = el('div', 'runbar-line');
  const barText = el('span', 'runbar-text', t('run.starting'));
  const cancel = el('button', '', t('chat.cancel'));
  cancel.onclick = () => {
    plan.active = false;
    window.hub.cancelRun();
  };
  const injectBtn = el('button', '', t('runbar.inject'));
  const stopModelBtn = el('button', '', t('strata.stop'));
  const injectRow = el('div', 'runbar-inject');
  injectRow.hidden = true;
  const injectInput = document.createElement('input');
  injectInput.type = 'text';
  injectInput.placeholder = t('runbar.injectPh');
  injectRow.appendChild(injectInput);
  injectBtn.onclick = () => {
    injectRow.hidden = !injectRow.hidden;
    if (!injectRow.hidden) injectInput.focus();
  };
  injectInput.addEventListener('keydown', (ev) => {
    const text = injectInput.value.trim();
    if (ev.key !== 'Enter' || !text) return;
    injectInput.value = '';
    // the mark shows at once; the 'inject' event turns it into the card when the agent takes the line at its next step
    const cur = run;
    const mark = cur && cur.injects ? cur.injects.add(text) : null;
    const markLi = mark ? addCheck(t('inject.pending', { text: mark.label }), '', mark.id) : null;
    window.hub.injectAgent(text).then((res) => {
      // the engine refused the line (empty): no mark
      if (res && res.ok === false && mark && cur.injects.remove(mark.id)) {
        cur.injectLis.delete(mark.id);
        markLi.remove();
      }
    });
  });
  stopModelBtn.onclick = async () => {
    const r = await window.hub.stopModel();
    if (r && r.error === 'no-stop-cmd') barText.textContent = t('strata.err.no-stop-cmd');
  };
  barLine.append(barText, injectBtn, stopModelBtn, cancel);
  runbar.append(barLine, injectRow);
  body.append(runbar, checks, thinkBox, out, evBox);
  det.append(sum, body);
  card.append(det);
  if (replace) replace.replaceWith(card);
  else $('log').appendChild(card);
  plan.active = more;
  plan.more = more;
  if (!auto && !more) plan.steps = 0;
  const planIndex = planList && planList.done < planList.steps.length ? planList.done : -1;
  if (planIndex >= 0) markPlan(planIndex, 'active');
  run = { startedAt: Date.now(), planIndex, phase: { key: 'start', at: Date.now(), model: '' }, tokens: 0, requestAt: Date.now(), anyTokens: false, id: '', card, det, dot, status, checks, think, thinkBox, out, evidence, evBox, cancel, runbar, barText, answer: '', shownAttempt: 0, evidenceText: '', task, stepCards: [], tokTimes: [], estChars: 0, attemptN: 0, attemptMax: 0, strataMsg: '', writing: false, injects: Steps.createInjectTracker(), injectLis: new Map(), edits: 0, tests: 'none', failCount: 0, reqs: null, specEv: null, gateEv: null, disputes: [], testRuns: 0, testCard: null };
  followBottom();
  window.hub.runTask(task);
}

// ---- what OfflineForeman is doing right now: one line with a spinner, the action and a timer ----
function setPhase(key, model) {
  if (!run) return;
  run.requestAt = Date.now(); // a new request of the model: the wait counts from here
  run.phase = { key, model: model || '', at: Date.now() };
  run.phaseSeen = true;
  run.strataMsg = '';
  if (key === 'write') run.tokens = 0;
  renderPhase();
  renderRunbar();
}
// the status line over the feed: step, context (estimated from the text so far), speed over the last 3 s, model
function renderRunbar() {
  if (!run || !run.runbar) return;
  const now = Date.now();
  run.tokTimes = run.tokTimes.filter((at) => now - at < 3000);
  const n = run.tokTimes.length;
  const model = run.phase.model || '';
  const ctxMax = limitOf(model); // from the model's server; undefined or null means no limit is shown
  // the context in use comes from the engine ('usage': the prompt size the server reported); until then it is an estimate from the text so far
  const reported = run.ctxUsed !== undefined;
  const text = Steps.statusText({
    step: run.attemptN || undefined,
    max: run.attemptMax || undefined,
    ctxUsed: reported ? run.ctxUsed : run.estChars ? Math.round(run.estChars / 4) : undefined,
    ctxMax: reported && run.ctxMax !== undefined ? run.ctxMax : ctxMax,
    approx: reported ? !run.ctxExact : Boolean(run.estChars),
    tps: n ? Math.max(1, Math.round(n / 3)) : undefined,
    model,
    elapsedSec: Math.floor((now - run.startedAt) / 1000),
    edits: run.edits,
    tests: run.tests,
    failCount: run.failCount,
    reqs: run.reqs,
  }, I18N.lang);
  run.barText.textContent = [run.strataMsg, text].filter(Boolean).join(' · ') || t('run.starting');
}
function elapsed(ms) {
  const s = Math.floor(ms / 1000);
  return s < 60 ? t('act.sec', { n: s }) : t('act.min', { m: Math.floor(s / 60), n: s % 60 });
}
function renderPhase() {
  if (!run || !run.phaseSeen) return;
  const p = run.phase;
  let text = t(`act.${p.key}`, { model: p.model });
  if (p.key === 'write' && run.tokens) text += ' · ' + t('act.tokens', { n: run.tokens });
  // 5 s after the request and no token yet: the line says whether the model loads or the GPU is busy
  const wait = Steps.waitText(run.requestAt ? Date.now() - run.requestAt : 0, Boolean(run.anyTokens), I18N.lang);
  if (wait) text = wait;
  run.status.textContent = text + ' · ' + elapsed(Date.now() - p.at);
  run.status.classList.add('busy');
}
setInterval(() => { renderPhase(); renderRunbar(); }, 1000);

// the manager's turn: a line under the message while the answer is being prepared
function waitLine() {
  const line = el('div', 'msg sys waiting');
  const started = Date.now();
  const tick = () => { line.textContent = t('act.manager') + ' · ' + elapsed(Date.now() - started); };
  tick();
  const timer = setInterval(tick, 1000);
  $('log').appendChild(line);
  followBottom();
  return () => { clearInterval(timer); line.remove(); };
}

/** A file the agent changed: the diff folded under its name (+N −M), and a button that puts the file back. */
function addEditCheck(e) {
  if (!run) return;
  const rows = Steps.diffRows(e.preview || '');
  // full counts come with the event; the preview rows (cut to 12 lines) are the fallback
  const add = Number.isFinite(e.added) ? e.added : rows.filter((r) => r.kind === 'add').length;
  const del = Number.isFinite(e.removed) ? e.removed : rows.filter((r) => r.kind === 'del').length;
  const li = el('li', 'good edit');
  const det = el('details');
  const sum = el('summary', '', e.created ? t('run.edit.createdSum', { path: e.path }) : t('run.edit.sum', { path: e.path, add, del }));
  const undo = el('button', 'tool', t('run.edit.undo'));
  undo.type = 'button';
  undo.onclick = async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const r = await window.hub.undoEdit(e.id);
    undo.textContent = r.ok ? t('run.edit.undone') : r.error;
    undo.disabled = true;
  };
  if (e.id) {
    undo.dataset.edit = e.id;
    sum.appendChild(undo);
  }
  det.append(sum, rows.length ? diffBlock(rows) : el('div', 'diff-hunk', e.created ? t('run.edit.created') : ''));
  li.appendChild(det);
  run.checks.appendChild(li);
  followBottom();
}

/** A diff as coloured rows with the old and new line numbers. */
function diffBlock(rows) {
  const box = el('div', 'diff');
  for (const r of rows) {
    if (r.kind === 'hunk') { box.appendChild(el('div', 'diff-hunk', r.text)); continue; }
    const mark = r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ' ';
    const line = el('div', `diff-row diff-${r.kind}`);
    line.append(el('span', 'ln', r.oldNo ?? ''), el('span', 'ln', r.newNo ?? ''), el('span', 'code', `${mark} ${r.text}`));
    box.appendChild(line);
  }
  return box;
}

/** One card per tool call: the human line, folded; the result comes into the same card. */
function addStepCard(name, args, into = null) {
  const det = el('details', into ? 'step nested' : 'step');
  if (name === 'ws_task') det.open = true; // its sub-agent steps are shown while it works
  const sum = el('summary');
  const line = el('span', 'step-line', Steps.stepLine(name, args, I18N.lang));
  const st = el('span', 'step-st', '…');
  sum.append(line, st);
  const body = el('div', 'step-body');
  body.appendChild(el('pre', 'step-args', JSON.stringify(args ?? {}, null, 2)));
  det.append(sum, body);
  const card = { name, det, st, body, done: false };
  run.stepCards.push(card);
  placeStepCard(into || run.checks, det, card);
  followBottom();
  return card;
}

/** Routine cards (reads, searches) that follow each other fold into one details.routine line; the second one makes the group, the next one joins it. Any other card closes the group. */
function placeStepCard(box, det, card) {
  const last = box.lastElementChild;
  if (!Steps.isRoutineTool(card.name)) return box.appendChild(det);
  if (last && last.classList.contains('routine')) {
    last.routineNames.push(card.name);
    last.appendChild(det);
    setRoutineLine(last);
    return undefined;
  }
  const prev = last && last.classList.contains('step') ? run.stepCards.find((c) => c.det === last) : null;
  if (prev && prev.done && Steps.isRoutineTool(prev.name)) {
    const group = el('details', 'routine');
    group.routineNames = [prev.name, card.name];
    group.append(el('summary'), last, det); // the previous card moves into the group
    box.appendChild(group);
    setRoutineLine(group);
    return undefined;
  }
  return box.appendChild(det);
}

/** The summary of a routine group: the line of the names in it, recounted on every new card. */
function setRoutineLine(group) {
  group.firstElementChild.textContent = Steps.routineLine(group.routineNames, I18N.lang);
}

/** A tool call of a sub-agent (parent 'task') goes inside the open card of ws_task; without that card it is a card of its own. */
function addActionCard(e) {
  const parent = Steps.isNested(e) ? [...run.stepCards].reverse().find((c) => c.name === 'ws_task' && !c.done) : null;
  const into = parent ? parent.body : null;
  if (e.name !== 'ws_test') return addStepCard(e.name, e.args, into);
  // the test runs of the task share one card: a repeat run reopens it and counts up
  run.testRuns++;
  if (run.testCard) return reopenTestCard(run.testCard, e.args);
  run.testCard = addStepCard(e.name, e.args, into);
  markTestRun(run.testCard);
  return run.testCard;
}

function reopenTestCard(card, args) {
  card.done = false;
  card.st.textContent = '…';
  card.det.classList.remove('good', 'bad');
  card.body.querySelector('.step-args').textContent = JSON.stringify(args ?? {}, null, 2);
  for (const x of card.body.querySelectorAll(':scope > .more, :scope > .testfails, :scope > .testrun')) x.remove();
  markTestRun(card);
  followBottom();
  return card;
}

function markTestRun(card) {
  card.body.prepend(el('div', 'testrun', t('test.run', { n: run.testRuns })));
}

function isTestTool(name) {
  return name === 'ws_test' || name === 'ws_check';
}

/** The failed tests under the plate: up to five names with their first line, then 'and N more'. */
function testFails(failed) {
  const ul = el('ul', 'testfails');
  for (const f of failed.slice(0, 5)) {
    const li = el('li', '');
    li.append(el('span', 'tname', f.name), el('span', 'tfirst', f.firstLine ? ' · ' + f.firstLine : ''));
    ul.appendChild(li);
  }
  if (failed.length > 5) ul.appendChild(el('li', 'tmore', t('test.more', { n: failed.length - 5 })));
  return ul;
}

/** Counters of the status line from a test result: green, or red with the number of red tests. */
function noteTestResult(e) {
  const s = Steps.testSummary(String(e.result));
  if (s.ok === true) { run.tests = 'green'; run.failCount = 0; }
  else if (s.ok === false) { run.tests = 'red'; run.failCount = s.fail; }
  else if (e.ok) { run.tests = 'green'; run.failCount = 0; }
  else { run.tests = 'red'; run.failCount = null; }
}

function finishStepCard(name, ok, result) {
  if (!run) return;
  let card = [...run.stepCards].reverse().find((c) => c.name === name && !c.done);
  if (!card) card = addStepCard(name, {});
  card.done = true;
  const s = isTestTool(name) ? Steps.testSummary(String(result ?? '')) : null;
  if (s && s.ok !== null) {
    // a test run: the plate with the counts instead of the result line, then the failed tests by name
    card.st.replaceChildren(el('span', s.ok ? 'testplate good' : 'testplate bad', t('test.plate', { pass: s.pass ?? '—', fail: s.fail })));
    card.det.classList.add(s.ok ? 'good' : 'bad');
    if (s.failed.length) card.body.appendChild(testFails(s.failed));
  } else {
    // the feed line shows the first 300 characters; the full result is in the details below
    card.st.textContent = Steps.resultLine(name, ok, String(result ?? '').slice(0, 300), I18N.lang);
    card.det.classList.add(ok ? 'good' : 'bad');
  }
  const more = el('details', 'more');
  more.append(el('summary', '', t('step.more')), el('pre', '', String(result ?? '')));
  card.body.appendChild(more);
  followBottom();
}

function addCheck(text, kind, injectId) {
  if (!run) return null;
  const li = el('li', kind || '', text);
  run.checks.appendChild(li);
  if (injectId) run.injectLis.set(injectId, li);
  followBottom();
  return li;
}

/** The agent's plan in the feed: one block per run, rebuilt in place on every 'plan' event. */
function renderPlanBlock(items) {
  if (!run) return;
  if (!run.planBlock) {
    const li = el('li', 'plan-live');
    li.append(el('b', '', t('plan.listTitle')), el('ul', 'planlist'));
    run.checks.appendChild(li);
    run.planBlock = li;
  }
  const ul = run.planBlock.querySelector('ul.planlist');
  ul.replaceChildren();
  for (const r of Steps.formatPlan(items)) {
    const li = el('li', r.status === 'in_progress' ? 'active' : r.status);
    li.append(el('span', 'pmark', r.mark), el('span', '', r.text));
    ul.appendChild(li);
  }
  followBottom();
}

/** The requirements of the task in the feed: one block per run, rebuilt on spec, gate and dispute events. */
function renderReqBlock() {
  if (!run || !run.specEv) return;
  const rows = Steps.reqRows(run.specEv, run.gateEv, run.disputes);
  if (!rows.length) return;
  if (!run.reqBlock) {
    const li = el('li', 'req-live');
    li.append(el('b', '', t('req.listTitle')), el('ul', 'reqlist'));
    run.checks.appendChild(li);
    run.reqBlock = li;
  }
  const ul = run.reqBlock.querySelector('ul.reqlist');
  ul.replaceChildren();
  for (const r of rows) {
    const li = el('li', '');
    li.append(el('span', `reqmark ${r.mark}`), el('span', r.mark === 'retired' ? 'reqtext retired' : 'reqtext', r.quote));
    ul.appendChild(li);
  }
  followBottom();
}

function finishRun(ok, e) {
  if (!run) return;
  run.dot.className = `dot ${ok ? 'done' : 'error'}`;
  run.status.classList.remove('busy'); // no spinner on a finished card
  run.phaseSeen = false;
  if (run.planIndex >= 0) {
    markPlan(run.planIndex, ok ? 'done' : 'error');
    if (ok) planList.done = run.planIndex + 1;
  }
  run.runbar.hidden = true; // the status line and its buttons go with the run
  run.out.remove(); // the result is a message below; nothing is shown twice
  run.det.open = false; // the process folds; the result stays in the flow
  if (ok) addMsg('bot', e.content || run.answer);
  if (!document.hasFocus()) {
    try { new Notification(t(ok ? 'notify.done' : 'notify.failed'), { body: run.task.title }); } catch { /* notifications are optional */ }
  }
  lastFinished = run;
  if (run.id) cardsById.set(run.id, run);
  // a mark the agent never took before the run ended
  if (run.injects) {
    for (const m of run.injects.drain()) {
      const li = run.injectLis.get(m.id);
      if (li) li.textContent = t('inject.missed', { text: m.label });
    }
    run.injectLis.clear();
  }
  const finished = run;
  run = null;
  paintSend();
  followBottom();
  if (ok && plan.active && plan.more && plan.steps < plan.limit) setTimeout(() => nextPlanStep(), 400);
  else if (plan.active && plan.steps >= plan.limit) addMsg('sys', t('plan.limit', { n: plan.limit }));
  if (!ok) {
    plan.active = false;
    const failedTask = finished.task;
    addChips([{ label: t('chip.retry'), run: () => startRun(failedTask) }]);
  }
  return finished;
}

let lastFinished = null; // the card that just folded
const cardsById = new Map(); // task id -> its card: the critic's verdict arrives after the result, maybe while another task runs

window.hub.onRunEvent((e) => {
  if (e.type === 'mission') return onMissionEvent(e);
  if (e.mission) return onMissionInner(e);
  if (e.type === 'critic') {
    // the verdict belongs to its own task, not to whichever card happens to be last
    const target = cardsById.get(e.id) || lastFinished;
    const text = t(`run.critic.${e.fulfilled}`, { score: e.score, reason: e.reason, missing: e.missing.join('; ') });
    if (target) target.checks.appendChild(el('li', e.fulfilled === 'yes' ? 'good' : 'bad', text));
    addMsg('sys', `${e.title || ''}: ${text}`);
    if (e.fulfilled !== 'yes' && e.missing.length && !run) addChips([{ label: t('chip.fix'), message: t('chip.fixMsg', { missing: e.missing.join('; ') }) }]);
    return;
  }
  if (e.type === 'refined') {
    addMsg('sys', `${e.title || ''}: ${t('run.refined', { from: e.from, to: e.to })}`);
    addMsg('bot', e.content);
    return;
  }
  if (!run) return;
  if (e.type === 'run-start') run.id = e.id;
  if (e.type === 'usage') {
    run.ctxUsed = e.ctxUsed;
    run.ctxMax = e.ctxMax;
    run.ctxExact = e.exact === true;
    renderRunbar();
  }
  if (e.type === 'plan') renderPlanBlock(e.items);
  const l = Steps.eventLine(e, I18N.lang);
  if (l) addCheck(l.text, l.kind);
  if (e.type === 'spec') {
    run.specEv = e;
    if (!run.reqs) run.reqs = { pass: 0, total: Array.isArray(e.requirements) ? e.requirements.length : 0 };
    renderReqBlock();
  }
  if (e.type === 'gate' && e.accept) {
    run.reqs = { pass: e.accept.pass, total: e.accept.total };
    run.gateEv = e;
    renderReqBlock();
  }
  if (e.type === 'dispute' && e.verdict === 'test_wrong' && !run.disputes.includes(e.id)) {
    run.disputes.push(e.id);
    renderReqBlock();
  }
  if (e.type === 'inject') {
    const id = run.injects ? run.injects.resolve(e.text) : null;
    const li = id ? run.injectLis.get(id) : null;
    if (li) {
      run.injectLis.delete(id);
      li.textContent = t('inject.card', { text: e.text });
    } else addCheck(t('inject.card', { text: e.text }), '');
  }
  if (e.type === 'strata') {
    run.strataMsg = t(e.key === 'strata-ready' ? 'strata.ready' : 'strata.starting');
    renderRunbar();
    return;
  }
  if (e.type === 'phase') setPhase(e.key, e.model);
  if (e.type === 'action') setPhase('action', e.name);
  if (e.type === 'script') setPhase('script', String(e.n));
  if (e.type === 'part' || e.type === 'subtask') setPhase('part', '');
  if (e.type === 'status' && !run.phaseSeen) run.status.textContent = e.message;
  if (e.type === 'token') {
    if (e.thinking) {
      run.thinkBox.hidden = false;
      run.think.textContent += e.thinking;
    }
    if (e.attempt && e.attempt !== run.shownAttempt) {
      run.shownAttempt = e.attempt;
      run.full = '';
      run.out.textContent = '';
      run.think.textContent = '';
    }
    run.tokens = (run.tokens || 0) + 1;
    run.requestAt = null; // the first token of the request: no wait line any more
    run.anyTokens = true;
    run.full = (run.full || '') + e.content;
    run.answer = run.full;
    // the answer text is not shown while it works, only a line about what the model does; the result comes as a message
    if (e.content) run.writing = true;
    run.out.textContent = t(run.writing ? 'run.writing' : 'run.thinking');
    run.tokTimes.push(Date.now());
    run.estChars += String(e.content || '').length + String(e.thinking || '').length;
    renderRunbar();
    followBottom();
  }
  if (e.type === 'edit') {
    addEditCheck(e);
    run.edits++;
  }
  if (e.type === 'second-try' && e.dropped) DropUndo.drop(run.checks.querySelectorAll('button[data-edit]'), e.dropped);
  if (e.type === 'action') addActionCard(e);
  if (e.type === 'action-result') finishStepCard(e.name, e.ok, e.result);
  if (e.type === 'action-result' && isTestTool(e.name)) noteTestResult(e);
  if (e.type === 'script') {
    addCheck(t('run.script', { n: e.n }), '');
    run.evidenceText += `# script ${e.n}\n${e.code}\n`;
  }
  if (e.type === 'script-output') {
    addCheck(e.ok ? t('run.scriptOk', { n: e.n }) : t('run.scriptFail', { n: e.n }), e.ok ? 'good' : 'bad');
    run.evidenceText += `# output ${e.n}\n${e.output}\n\n`;
    run.evidence.textContent = run.evidenceText;
    run.evBox.hidden = false;
  }
  if (e.type === 'tool-skipped') addCheck(t('run.toolSkipped', { reason: e.reason }), 'bad');
  if (e.type === 'subtask') addCheck(t('run.subtask', { i: e.i, n: e.n, title: e.title }), '');
  if (e.type === 'part') addCheck(e.i ? t('run.part', { i: e.i, n: e.n }) : t('run.merge', { n: e.n }), '');
  if (e.type === 'restart') {
    run.full = '';
    run.answer = '';
    run.out.textContent = '';
    run.think.textContent = '';
    addCheck(t('run.restart'), '');
  }
  if (e.type === 'review-advisory') addCheck(t('run.advisory', { issues: e.issues.join(' ') }), '');
  if (e.type === 'tests-arbiter') addCheck(e.repaired ? t('run.arbiterRepaired', { line: e.line }) : e.wrong ? t('run.arbiterWrong', { line: e.line, value: e.value }) : t('run.arbiterRight', { line: e.line }), e.wrong ? 'good' : '');
  if (e.type === 'tests-repair') addCheck(t('run.testsRepair', { err: e.error }), '');
  if (e.type === 'tests-skipped') addCheck(t('run.testsSkipped', { err: e.reason }), 'bad');
  if (e.type === 'extend') addCheck(t('run.extend', { n: e.limit }), '');
  if (e.type === 'retry') addCheck(t('run.retry', { msg: e.message }), 'bad');
  if (e.type === 'attempt') {
    run.attemptN = e.n;
    run.attemptMax = e.max;
    addCheck(t('run.attempt', { n: e.n, max: e.max }), '');
    renderRunbar();
  }
  if (e.type === 'tests') addCheck(e.ok ? t('run.testsOk') : t('run.testsFail', { out: String(e.output).split('\n').slice(0, 3).join(' ') }), e.ok ? 'good' : 'bad');
  if (e.type === 'review') {
    if (e.verdict === 'ok') addCheck(t('run.reviewOk'), 'good');
    else if (e.verdict === 'problem') addCheck(t('run.reviewProblem', { issues: e.issues.join(' ') }), 'bad');
    else addCheck(t('run.reviewUnclear'), '');
  }
  if (e.type === 'check-unavailable') {
    if (e.reason === 'unreadable') addMsg('sys', t('run.checkUnreadable', { model: e.model }));
    else if (e.error) addMsg('sys', t('run.checkFailed', { model: e.model, error: String(e.error).slice(0, 200) }));
    else addMsg('sys', t('run.checkUnavailable', { model: e.model }));
  }
  if (e.type === 'done') {
    // a stop at the step limit is not an error: a yellow plate and a button that goes on with the task
    const budget = Steps.isBudgetStop(e);
    if (budget) {
      run.status.textContent = t('run.budgetStop');
      run.status.classList.add('plate', 'warn');
    } else {
      run.status.textContent = e.verified
        ? t('run.doneVerified', { model: e.model, n: e.attempts })
        : e.problems && e.problems.length
          ? t('run.doneUnfixed', { model: e.model, n: e.attempts })
          : t('run.doneUnchecked', { model: e.model });
    }
    run.status.textContent += ' · ' + elapsed(Date.now() - run.startedAt);
    const ds = Steps.doneSummary(e, I18N.lang);
    if (ds.text) addCheck(ds.text, ds.warn ? 'warn' : 'good');
    if (!budget && ds.warn && ds.problems.length) for (const p of ds.problems) addCheck(p, 'warn');
    const continuing = plan.active && plan.more;
    finishRun(true, e);
    if (!continuing) addChips(budget ? [{ label: t('run.budgetContinue'), message: t('run.budgetContinueText') }] : followUps(e.content || ''));
  }
  if (e.type === 'error') {
    // a known error code (strata.<code>) is shown in the window language; otherwise the English message
    const coded = typeof e.code === 'string' && e.code.startsWith('strata.') ? t(`strata.err.${e.code.slice('strata.'.length)}`, null, e.message) : e.message;
    run.status.textContent = t('run.stopped', { msg: coded });
    finishRun(false, e);
  }
});

// ---- questions to the person before an edit or a command: a card in the feed, the answer goes back to the main process ----
const confirmCards = new Map(); // id -> {det, sum, title, buttons, done}
window.hub.onConfirmAsk((ev) => {
  const kind = ev.kind === 'run' || ev.kind === 'voice' ? 'run' : 'edit';
  const title = t(`confirm.title.${kind}`);
  const det = el('details', 'card confirm');
  det.open = true;
  const sum = el('summary', '', title);
  const body = el('div', 'confirm-body');
  body.appendChild(el('div', 'confirm-msg', String(ev.message || '')));
  const detail = String(ev.detail || '');
  if (/^[+-] /m.test(detail)) body.appendChild(diffBlock(Steps.diffRows(detail)));
  else if (detail) body.appendChild(el('pre', '', detail));
  const btns = el('div', 'confirm-btns');
  const entry = { det, sum, title, buttons: [], done: false };
  const choose = (choice, label) => {
    if (entry.done) return;
    entry.done = true;
    for (const b of entry.buttons) b.disabled = true;
    window.hub.confirmAnswer(ev.id, choice);
    sum.textContent = `${title} — ${label}`;
    det.open = false;
  };
  // a voice card is one-time: no 'allow-all' button (the main process would count it as a no anyway)
  const options = [['allow', 'confirm.allow', 'primary', 'confirm.chose.allow'], ['deny', 'confirm.deny', '', 'confirm.chose.deny'], ...(ev.kind === 'voice' ? [] : [['allow-all', 'confirm.allowAll', '', 'confirm.chose.allowAll']])];
  for (const [choice, key, cls, chose] of options) {
    const b = el('button', cls, t(key));
    b.type = 'button';
    b.onclick = () => choose(choice, t(chose));
    entry.buttons.push(b);
    btns.appendChild(b);
  }
  det.append(sum, body, btns);
  confirmCards.set(ev.id, entry);
  if (run) run.checks.appendChild(det);
  else $('log').appendChild(det);
  show('chat');
  followBottom();
});
window.hub.onConfirmExpired(({ id }) => {
  const entry = confirmCards.get(id);
  if (!entry || entry.done) return;
  entry.done = true;
  for (const b of entry.buttons) b.disabled = true;
  entry.sum.textContent = `${entry.title} — ${t('confirm.expired')}`;
  entry.det.open = false;
});

/** The notes the manager drew on: one quiet line that unfolds into the list. */
function addNotesUsed(notes) {
  const box = el('div', 'msg sys');
  const det = el('details');
  det.appendChild(el('summary', '', t('chat.notesUsedShort', { n: notes.length })));
  for (const n of notes) det.appendChild(el('div', 'p', `· ${n.text}`));
  box.appendChild(det);
  $('log').appendChild(box);
  followBottom();
}

/** Shows the manager's answer; a ready task becomes a card (or starts at once). */
function handleManagerReply(res, { auto = false } = {}) {
  if (res.error) return addMsg('err', res.error);
  if (!auto || res.reply) addMsg('bot', res.reply || t('chat.empty'));
  if (res.suggestions && res.suggestions.length && !(res.ready && res.task) && !res.planOnly) addChips(res.suggestions);
  // a checklist only for a real plan: shown when the manager presents one, or when more steps follow this task
  if (res.steps && res.steps.length && (!res.ready || res.more)) showPlanList(res.steps);
  if (res.planOnly && res.steps && res.steps.length) {
    addChips([{ label: t('plan.carryOut'), run: async () => {
      $('autonomy').value = 'auto';
      await $('autonomy').onchange();
      sendText(t('plan.carryOutMsg'));
    } }]);
  }
  if (res.attached) addMsg('sys', t('chat.attached', { n: res.attached }));
  if (res.notesUsed && res.notesUsed.length) addNotesUsed(res.notesUsed);
  if (res.context) {
    ctxExact = res.context;
    updateContext();
    if (res.context.max && res.context.used / res.context.max >= 0.8 && !warned) {
      warned = true;
      addMsg('sys', t('chat.ctxWarn', { pct: Math.round((res.context.used / res.context.max) * 100) }));
    }
  }
  if (res.ready && res.task) {
    const more = Boolean(res.more);
    // the person confirms a task once; the next steps of the same plan then run on their own (the Stop button ends them)
    if (auto || (state && !state.values.confirmToolCalls)) startRun(res.task, { more, auto });
    else addTaskCard(res.task, more);
  } else {
    plan.active = false;
  }
  loadChats();
}

async function nextPlanStep() {
  if (!plan.active || run) return;
  plan.steps += 1;
  addMsg('sys', t('plan.step', { n: plan.steps + 1 }));
  setSendBusy(true);
  const res = await window.hub.send('Continue the plan: do the next step now.', false, true);
  setSendBusy(false);
  handleManagerReply(res, { auto: true });
}

// Input like in a messenger: Enter sends, Shift+Enter starts a new line, the box grows with the text, Up recalls the last message.
let lastSent = '';
function autosize() {
  const box = $('input');
  box.style.height = 'auto';
  box.style.height = `${Math.min(box.scrollHeight, 220)}px`;
}
$('input').addEventListener('input', autosize);
// #send always sends (Enter too); while the agent, a mission or a direct model works, the separate #stop button shows beside it and does the run's Cancel
function busyNow() { return sendBusy || Boolean(run || missionCard || directActive); }
function canSend() { return !busyNow(); }
function setSendBusy(v) {
  sendBusy = v;
  paintSend();
}
function paintSend() {
  $('send').textContent = t('chat.send');
  $('stop').hidden = !busyNow();
}
$('stop').onclick = () => {
  plan.active = false;
  window.hub.cancelRun();
};

$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('chatform').requestSubmit();
  } else if (e.key === 'ArrowUp' && !$('input').value && lastSent) {
    e.preventDefault();
    $('input').value = lastSent;
    autosize();
  }
});

// ---- attachments: files and pictures picked, dropped or pasted; read here, handed over as data ----
const pending = []; // [{name, kind: 'text'|'image', text?, data?}]
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|ya?ml|toml|ini|cfg|log|js|mjs|cjs|ts|tsx|jsx|py|dart|java|kt|c|h|cpp|hpp|cs|go|rs|rb|php|sql|html?|css|scss|sh|bat|ps1|gradle|properties|env\.example)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;

function renderPending() {
  const box = $('attachments');
  box.replaceChildren();
  box.hidden = pending.length === 0;
  pending.forEach((a, i) => {
    const chip = el('span', 'attchip', (a.kind === 'image' ? '🖼 ' : '📄 ') + a.name);
    const x = el('button', 'attx', '✕');
    x.type = 'button';
    x.onclick = () => { pending.splice(i, 1); renderPending(); };
    chip.appendChild(x);
    box.appendChild(chip);
  });
}
function takeAttachments() {
  const list = pending.splice(0);
  renderPending();
  return list;
}
/** The picture at ImageSize.fit size as base64: PNG (small text stays sharp); JPEG only when the PNG is too big. */
async function shrinkImage(file) {
  const bmp = await createImageBitmap(file);
  const size = ImageSize.fit(bmp.width, bmp.height);
  const draw = (white) => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (white) { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, size.width, size.height); } // a transparent PNG would turn black in JPEG
    ctx.drawImage(bmp, 0, 0, size.width, size.height);
    return canvas;
  };
  const png = draw(false).toDataURL('image/png').split(',')[1];
  if (png.length <= ImageSize.MAX_PNG_B64) return png;
  return draw(true).toDataURL('image/jpeg', 0.92).split(',')[1];
}
/** The bytes of a file as base64 text (in pieces, so a big file does not overflow the call stack). */
async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function addFiles(files) {
  for (const f of files) {
    try {
      if (pending.length >= 6) { addMsg('sys', t('attach.tooMany')); break; }
      if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
        if (f.size > 25 * 1024 * 1024) { addMsg('sys', t('attach.pdfBig', { name: f.name })); continue; }
        pending.push({ name: f.name, kind: 'pdf', data: await fileToBase64(f) });
      } else if (f.type.startsWith('image/') || IMAGE_EXT.test(f.name)) pending.push({ name: f.name || 'picture.png', kind: 'image', data: await shrinkImage(f) });
      else if (f.type.startsWith('text/') || TEXT_EXT.test(f.name)) pending.push({ name: f.name, kind: 'text', text: await f.text() });
      else addMsg('sys', t('attach.unsupported', { name: f.name }));
    } catch {
      addMsg('sys', t('attach.failed', { name: f.name }));
    }
  }
  renderPending();
}
$('attach').onclick = () => $('filepick').click();
$('filepick').onchange = async () => { await addFiles([...$('filepick').files]); $('filepick').value = ''; };
const dropZone = $('composer');
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragging'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragging'));
dropZone.addEventListener('drop', async (e) => { e.preventDefault(); dropZone.classList.remove('dragging'); await addFiles([...e.dataTransfer.files]); });
$('input').addEventListener('paste', async (e) => {
  const files = [...(e.clipboardData ? e.clipboardData.files : [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); await addFiles(files); }
});

// ---- missions: a goal that runs step after step; the card shows the steps, what is happening now, and a Stop button ----
let missionCard = null;
function startMission(goal, resumeId = '') {
  if (run || missionCard) return addMsg('sys', t('mission.error', { msg: t('chat.busy') }));
  const card = el('div', 'card run mission');
  const det = el('details');
  det.open = true;
  const sum = el('summary');
  const dot = el('span', 'dot working');
  const status = el('span', 'rstatus plate busy', t('mission.starting'));
  const title = el('b', 'mtitle', t('mission.title', { goal: String(goal) }));
  title.title = t('mission.title', { goal: String(goal) });
  const head = el('span', 'mhead');
  head.append(title, status);
  sum.append(dot, head);
  if (!$('log').querySelector('.msg.user')) setTitle(goal);
  const checks = el('ul', 'checks');
  const body = el('div', 'rbody');
  body.appendChild(checks);
  det.append(sum, body);
  const actions = el('div', 'card-actions');
  const cancel = el('button', '', t('chat.cancel'));
  cancel.onclick = () => window.hub.cancelRun();
  actions.appendChild(cancel);
  card.append(det, actions);
  $('log').appendChild(card);
  missionCard = { card, det, dot, status, checks, cancel, startedAt: Date.now(), act: { text: t('mission.starting'), at: Date.now() }, goal };
  paintSend();
  stick = true;
  followBottom();
  window.hub.startMission(String(goal), resumeId);
}
function missionAct(text) {
  if (missionCard) missionCard.act = { text, at: Date.now() };
}
setInterval(() => {
  if (!missionCard) return;
  const now = Date.now();
  missionCard.status.textContent = `${missionCard.act.text} · ${elapsed(now - missionCard.act.at)} · ${t('mission.total', { time: elapsed(now - missionCard.startedAt) })}`;
}, 1000);
function missionLine(text, kind, detail) {
  if (!missionCard) return;
  const li = el('li', kind || '');
  if (detail) {
    const d = el('details');
    d.append(el('summary', '', text), el('div', 'p', detail));
    li.appendChild(d);
  } else li.textContent = text;
  missionCard.checks.appendChild(li);
  followBottom();
}
function onMissionEvent(e) {
  if (!missionCard) return;
  const p = e.phase;
  if (p === 'planning') missionAct(t('mission.planning', { n: e.round }));
  else if (p === 'criteria') missionLine(t('mission.criteria', { n: e.criteria.length }), '', e.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n'));
  else if (p === 'plan' && e.status === 'continue') missionAct(t('mission.stepNow', { n: e.round, title: e.title, role: e.role }));
  else if (p === 'verify') missionAct(t('mission.verify'));
  else if (p === 'verified') missionLine(t(e.failures.length ? 'mission.verifyFail' : 'mission.verifyOk', { n: e.failures.length }), e.failures.length ? 'bad' : 'good', e.report);
  else if (p === 'check') {
    missionLine(t('mission.checkResult', { fulfilled: e.fulfilled, score: e.score, missing: (e.missing || []).join('; ') }), e.fulfilled === 'yes' ? 'good' : 'bad');
    missionAct(t('mission.check'));
  } else if (p === 'round') missionLine(`${e.ok ? '✓' : '✗'} ${t('mission.round', { n: e.round, title: e.title })}`, e.ok ? 'good' : 'bad', e.summary);
  else if (p === 'error') {
    const msg = ErrText.friendlyError(e.message);
    const err = addMsg('err', t('mission.error', { msg }));
    if (msg !== String(e.message)) err.title = String(e.message);
    missionCard.card.remove();
    missionCard = null;
    paintSend();
  } else if (p === 'finished') {
    const mc = missionCard;
    missionCard = null;
    paintSend();
    mc.dot.className = `dot ${e.status === 'done' ? 'done' : 'error'}`;
    Board.missionEnded(e.status);
    const tone = e.status === 'done' ? 'ok' : (e.status === 'failed' || e.status === 'error') ? 'err' : 'muted';
    mc.status.className = `rstatus plate ${tone}`;
    const steps = t(`mission.steps.${Plural.form(e.rounds, I18N.lang)}`, { n: e.rounds });
    mc.status.textContent = t('mission.finished', { status: t(`mission.s.${e.status}`), steps, time: elapsed(e.seconds * 1000) });
    mc.cancel.remove();
    mc.det.open = false;
    const report = ErrText.friendlyError(e.report);
    const rep = addMsg('bot', report);
    if (report !== String(e.report)) rep.title = String(e.report);
    followBottom();
    window.hub.memoryState().then(() => loadChats());
  }
}
/** Events of the step that is running inside the mission: what it is doing now, and the files it changes. */
function onMissionInner(e) {
  if (!missionCard) return;
  if (e.type === 'action') missionAct(t('run.action', { name: e.name, args: JSON.stringify(e.args).slice(0, 60) }));
  else if (e.type === 'phase') missionAct(t(`act.${e.key}`, { model: e.model || '' }));
  else if (e.type === 'second-try' && e.dropped) DropUndo.drop(missionCard.checks.querySelectorAll('button[data-edit]'), e.dropped);
  else if (e.type === 'edit') {
    const keep = run;
    run = { checks: missionCard.checks };
    addEditCheck(e);
    run = keep;
  }
}
// an interrupted mission can be continued: one button after the start
async function offerResume() {
  try {
    const list = await window.hub.listMissions();
    const open = list.find((m) => m.status === 'stopped' || m.status === 'running');
    if (open && !missionCard && !$('log').children.length) addChips([{ label: t('mission.resume', { goal: open.goal.slice(0, 40) }), cls: 'resume', run: () => startMission(open.goal, open.id) }]);
  } catch { /* the offer is optional */ }
}
setTimeout(offerResume, 1500);

// the empty chat shows a start screen; an example fills the input box
for (const b of document.querySelectorAll('#welcomechips .wchip')) {
  b.onclick = () => {
    $('input').value = t(b.dataset.fillKey);
    autosize();
    $('input').focus();
  };
}

// ---- a conversation straight with one model: no manager, no tasks; the answer streams in ----
let directModel = '';
let directActive = null; // {bubble, text, thinking, started}
function findModel(fragment) {
  const f = String(fragment).toLowerCase();
  const exact = installed.find((m) => m.name.toLowerCase() === f);
  if (exact) return exact.name;
  const hits = installed.filter((m) => m.name.toLowerCase().startsWith(f) || m.name.toLowerCase().split(':')[0] === f);
  return hits.length === 1 ? hits[0].name : (hits[0] && hits.every((h) => h.name.split(':')[0] === hits[0].name.split(':')[0]) ? hits[0].name : null);
}
function setDirect(name) {
  directModel = name || '';
  $('directbar').hidden = !directModel;
  $('directtext').textContent = directModel ? t('direct.bar', { model: directModel }) : '';
  $('input').placeholder = directModel ? t('direct.placeholder', { model: directModel }) : t('chat.placeholder');
}
$('directoff').onclick = () => setDirect('');
function sendDirect(model, text, attachments = [], force = false) {
  if (run || missionCard || directActive) return addMsg('sys', t('chat.busy'));
  if (!force) {
    if (!$('log').querySelector('.msg.user')) setTitle(text);
    const userMsg = addMsg('user', text);
    userMsg.insertBefore(el('div', 'attached', ''), userMsg.firstChild).appendChild(el('span', 'attchip', '→ ' + model));
    for (const a of attachments) userMsg.firstChild.appendChild(el('span', 'attchip', (a.kind === 'image' ? '🖼 ' : '📄 ') + a.name));
  }
  const bubble = el('div', 'msg bot direct');
  bubble.appendChild(el('div', 'directhead', model));
  const body = el('div', 'p', t('direct.working'));
  bubble.appendChild(body);
  $('log').appendChild(bubble);
  directActive = { bubble, body, model, text: '', thinking: '', started: Date.now(), tokens: 0, attachments, raw: text };
  setSendBusy(true);
  stick = true;
  followBottom();
  window.hub.sendDirect(model, text, force, attachments);
}
window.hub.onDirectEvent((e) => {
  const d = directActive;
  if (!d) return;
  if (e.type === 'direct-token') {
    d.text += e.content || '';
    d.thinking += e.thinking || '';
    if (e.content) d.tokens += 1;
    d.body.textContent = d.text || t('direct.working');
    followBottom();
  } else if (e.type === 'direct-done') {
    directActive = null;
    setSendBusy(false);
    d.bubble.replaceChildren(el('div', 'directhead', d.model));
    renderRich(d.bubble, e.content || d.text || t('chat.empty'));
    const secs = Math.max(1, Math.round((Date.now() - d.started) / 1000));
    d.bubble.appendChild(el('div', 'directmeta', t(e.stopped ? 'direct.stopped' : 'direct.meta', { n: d.tokens, s: secs })));
    d.bubble.appendChild(msgTools('bot', e.content || d.text));
    chatChars += (e.content || '').length;
    updateContext();
    followBottom();
    loadChats();
  } else if (e.type === 'direct-error') {
    directActive = null;
    setSendBusy(false);
    d.bubble.remove();
    addMsg('err', e.message);
  } else if (e.type === 'direct-secrets') {
    const mine = d;
    directActive = null;
    setSendBusy(false);
    mine.bubble.remove();
    if (!e.blocked && confirm(t('chat.confirmSecret', { what: e.types.join(', ') }))) sendDirect(mine.model, mine.raw, mine.attachments, true);
    else addMsg('err', e.blocked ? t('chat.blocked', { what: e.types.join(', ') }) : t('chat.notSent'));
  }
});

// ---- slash commands ----
function hideSlashMenu() {
  $('slashmenu').hidden = true;
  $('slashmenu').replaceChildren();
}
function updateSlashMenu() {
  const found = Commands.suggest($('input').value);
  if (!found.length) return hideSlashMenu();
  const menu = $('slashmenu');
  menu.replaceChildren();
  for (const c of found) {
    const row = el('div', 'slashrow');
    row.append(el('b', '', '/' + c.name), el('span', '', t(`cmd.${c.name}`)));
    row.onclick = () => {
      $('input').value = '/' + c.name + (c.arg ? ' ' : '');
      hideSlashMenu();
      $('input').focus();
      autosize();
    };
    menu.appendChild(row);
  }
  menu.hidden = false;
}
$('input').addEventListener('input', updateSlashMenu);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !$('slashmenu').hidden) {
    e.preventDefault();
    const first = Commands.suggest($('input').value)[0];
    if (first) {
      $('input').value = '/' + first.name + (first.arg ? ' ' : '');
      hideSlashMenu();
    }
  } else if (e.key === 'Escape') hideSlashMenu();
});

async function runCommand(cmd) {
  const tabs = { skills: 'tab-skills', memory: 'tab-memory', models: 'tab-models', security: 'tab-security' };
  if (cmd.name === 'model') {
    const arg = (cmd.arg || '').trim();
    if (!arg) return addMsg('sys', t('direct.list', { list: installed.filter((m) => !(m.capabilities.length === 1 && m.capabilities[0] === 'embedding')).map((m) => m.name).join(', '), now: directModel || t('direct.manager') }));
    if (/^(auto|manager|менеджер)$/i.test(arg)) { setDirect(''); return addMsg('sys', t('direct.back')); }
    const found = findModel(arg);
    if (!found) return addMsg('sys', t('direct.unknown', { name: arg, list: installed.map((m) => m.name).join(', ') }));
    setDirect(found);
    return addMsg('sys', t('direct.set', { model: found }));
  }
  if (cmd.missing) return addMsg('sys', t('cmd.needText', { name: cmd.name }));
  if (cmd.name === 'new') return $('newchat').click();
  if (cmd.name === 'task') { await window.hub.newTask(); return addMsg('sys', t('cmd.taskDone')); }
  if (cmd.name === 'runall') {
    runAllOn = await window.hub.setRunAll(!runAllOn); // the main process answers with the state now
    return addMsg('sys', t(runAllOn ? 'cmd.runallOn' : 'cmd.runallOff'));
  }
  if (cmd.name === 'mission') return startMission(cmd.arg);
  if (cmd.name === 'plan') return sendText(t('cmd.planPrefix') + cmd.arg, '/plan ' + cmd.arg);
  if (cmd.name === 'auto' || cmd.name === 'ask' || cmd.name === 'planmode') {
    $('autonomy').value = cmd.name === 'planmode' ? 'plan' : cmd.name;
    await $('autonomy').onchange();
    return addMsg('sys', t(`cmd.${cmd.name}Done`));
  }
  if (cmd.name === 'stop') {
    if (run) return run.cancel.click();
    return addMsg('sys', t('cmd.nothingRunning'));
  }
  if (tabs[cmd.name]) return $(tabs[cmd.name]).click();
  if (cmd.name === 'learn') {
    addMsg('sys', t('learn.draft'));
    return addMsg('sys', learnText(await window.hub.learnSkill(cmd.arg)));
  }
  if (cmd.name === 'help') return addMsg('sys', Commands.LIST.map((c) => '/' + c.name + ' — ' + t(`cmd.${c.name}`)).join('\n'));
}

// a skill tested on sample requests, as one line: score, what failed, advice
function skillCheckText(name, r) {
  if (r.error) return t('skills.checkFail', { name, error: r.error });
  const bad = r.results.filter((x) => !x.pass).map((x) => x.why).filter(Boolean).slice(0, 2).join('; ');
  return t('skills.checkDone', { name, passed: r.passed, total: r.total }) + (bad ? ` ${t('skills.checkWeak', { why: bad })}` : '') + (r.advice ? ` ${t('skills.checkAdvice', { advice: r.advice })}` : '');
}

// result of teaching OfflineForeman a skill, as one line (the Skills tab and /learn share it)
function learnText(r) {
  if (r.ok) return t('learn.ok', { name: r.name, passed: r.passed, total: r.total });
  if (r.error === 'checks') return t('learn.failBad', { passed: r.passed, total: r.total, why: (r.results.find((x) => !x.pass) || {}).why || '' });
  if (r.error === 'draft') return t('learn.failDraft');
  return t('learn.failOther', { error: r.error });
}

$('chatsearch').addEventListener('input', renderChats);
// shortcuts: Ctrl+N starts a new chat, Ctrl+K searches chats, Esc stops a running task
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    $('newchat').click();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    $('chatsearch').focus();
  } else if (e.key === 'Escape' && run && !e.defaultPrevented && $('slashmenu').hidden) run.cancel.click();
  else if (e.key === 'Escape' && directActive && $('slashmenu').hidden) window.hub.cancelRun();
});

/** Quick replies under a message: a click sends the text, Shift+click puts it into the box to edit first. */
/** Next steps that fit the result: code gets "explain / tests / improve", text gets "shorter / more detail". */
function followUps(result) {
  const hasCode = /```/.test(result);
  const chips = hasCode
    ? [['explain', 'chip.explain', 'chip.explainMsg'], ['tests', 'chip.tests', 'chip.testsMsg'], ['improve', 'chip.improve', 'chip.improveMsg']]
    : [['shorter', 'chip.shorter', 'chip.shorterMsg'], ['longer', 'chip.longer', 'chip.longerMsg']];
  return chips.map(([, label, message]) => ({ label: t(label), message: t(message) }));
}

function addChips(items) {
  for (const old of document.querySelectorAll('#log .chips')) old.remove();
  if (!items || !items.length) return;
  const row = el('div', 'chips');
  for (const it of items) {
    const b = el('button', it.cls ? `chip ${it.cls}` : 'chip', it.label);
    b.title = it.message || it.label;
    b.onclick = (e) => {
      row.remove();
      if (it.run) return it.run();
      if (e.shiftKey) {
        $('input').value = it.message;
        autosize();
        $('input').focus();
      } else if (Commands.parse(it.message)) runCommand(Commands.parse(it.message));
      else if (canSend()) sendText(it.message);
    };
    row.appendChild(b);
  }
  $('log').appendChild(row);
  followBottom();
}

$('chatform').onsubmit = (ev) => {
  ev.preventDefault();
  const text = $('input').value.trim() || (pending.length ? t('attach.default') : '');
  if (!text) return;
  $('input').value = '';
  autosize();
  hideSlashMenu();
  const cmd = Commands.parse(text);
  if (cmd) runCommand(cmd);
  else if (directModel) sendDirect(directModel, text, takeAttachments());
  else {
    const at = /^@([\w.:-]+)\s+([\s\S]+)$/.exec(text);
    const target = at ? findModel(at[1]) : null;
    if (at && target) sendDirect(target, at[2], takeAttachments());
    else if (at && /^@/.test(text)) addMsg('sys', t('direct.unknown', { name: at[1], list: installed.map((m) => m.name).join(', ') }));
    else sendText(text, text, takeAttachments());
  }
};

function setTitle(text) {
  chatTitleText = String(text).replace(/\s+/g, ' ').trim().slice(0, 70);
  paintTitle();
}

async function sendText(text, shown = text, attachments = []) {
  lastSent = shown;
  if (!$('log').querySelector('.msg.user')) setTitle(shown);
  for (const old of document.querySelectorAll('#log .chips')) old.remove();
  plan.active = false; // a new message from the person ends a running plan
  setSendBusy(true);
  stick = true;
  const userMsg = addMsg('user', shown);
  if (attachments.length) {
    const row = el('div', 'attached');
    for (const a of attachments) row.appendChild(el('span', 'attchip', (a.kind === 'image' ? '🖼 ' : '📄 ') + a.name));
    userMsg.insertBefore(row, userMsg.firstChild);
  }
  const stopWait = waitLine();
  let res;
  try {
    res = await window.hub.send(text, false, false, attachments);
  } finally {
    stopWait();
  }
  if (res.secrets && !res.blocked) {
    const ok = confirm(t('chat.confirmSecret', { what: res.secrets.join(', ') }));
    res = ok ? await window.hub.send(text, true, false, attachments) : { error: t('chat.notSent') };
  } else if (res.secrets) {
    res = { error: t('chat.blocked', { what: res.secrets.join(', ') }) };
  }
  setSendBusy(false);
  handleManagerReply(res);
}

function clearChatView({ keepBoard = false } = {}) {
  viewedChat = '';
  $('log').replaceChildren();
  if (!keepBoard) {
    Board.clear();
    Board.setViewing(false);
  }
  run = null;
  paintSend();
  planList = null;
  plan.active = false;
  chatTitleText = '';
  paintTitle();
  chatChars = 0;
  ctxExact = null;
  warned = false;
  stick = true;
  updateContext();
}

$('newchat').onclick = async () => {
  await window.hub.resetChat();
  clearChatView();
  show('chat');
  loadChats();
  if (!$('view-memory').hidden) loadMemory();
};

// ---- Chats in the side bar: the saved logs of this project ----
let currentChat = '';
let viewedChat = ''; // id of an archived chat on screen; empty while the live chat is shown
let allChats = [];
async function loadChats() {
  const m = await window.hub.memoryState();
  currentChat = m.current || '';
  allChats = m.chats;
  renderChats();
}
function renderChats() {
  const m = { chats: allChats };
  const ul = $('chats');
  ul.replaceChildren();
  const q = $('chatsearch').value.trim().toLowerCase();
  if (q) m.chats = m.chats.filter((c) => (c.first || c.id).toLowerCase().includes(q));
  if (!m.chats.length) {
    ul.appendChild(el('li', 'empty', t(q ? 'chats.nomatch' : 'chats.none')));
    return;
  }
  for (const c of m.chats.slice(0, 30)) {
    const li = el('li', c.id === currentChat ? 'current' : '');
    li.title = c.id;
    const del = el('button', 'chatdel', '✕');
    del.type = 'button';
    del.title = t('chats.delete');
    del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm(t('chats.deleteConfirm', { name: (c.first || c.id).slice(0, 40) }))) return;
      const r = await window.hub.deleteChat(c.id);
      if (r.ok && (r.wasCurrent || viewedChat === c.id)) clearChatView();
      loadChats();
    };
    li.append(el('span', 'dot ' + (c.id === currentChat ? 'working' : 'idle')), el('span', 't', c.first || c.id), del);
    li.onclick = () => openChat(c.id);
    ul.appendChild(li);
  }
  if (!q && m.chats.length > 1) {
    const clear = el('li', 'clearall', t('chats.clear'));
    clear.onclick = async () => {
      if (!confirm(t('chats.clearConfirm'))) return;
      await window.hub.clearChats();
      if (viewedChat) clearChatView();
      loadChats();
    };
    ul.appendChild(clear);
  }
}

/** Opens a saved chat as a transcript, with a button to continue it. */
async function openChat(id) {
  show('chat');
  if (id === currentChat && viewedChat === '') return; // this is the live chat and it is on screen
  const rows = await window.hub.readChat(id);
  clearChatView({ keepBoard: true });
  viewedChat = id === currentChat ? '' : id;
  Board.setViewing(viewedChat !== '');
  const firstUser = rows.find((r) => r.role === 'user');
  const listed = allChats.find((c) => c.id === id); // a mission chat has no user line: its name is the goal from the list
  if (firstUser) setTitle(firstUser.text);
  else if (listed && listed.first) setTitle(listed.first);
  if (!rows.length) {
    addMsg('err', t('chats.unreadable'));
    return;
  }
  if (id === currentChat) {
    for (const r of rows) renderRow(r);
    return;
  }
  const banner = el('div', 'msg sys', t('chats.archive', { n: rows.length }));
  const cont = el('button', 'primary', t('chats.resume'));
  cont.onclick = async () => {
    await window.hub.resumeChat(id);
    clearChatView();
    for (const r of rows) renderRow(r);
    viewedChat = '';
    addMsg('sys', t('chats.resumed'));
    loadChats();
  };
  banner.appendChild(cont);
  $('log').appendChild(banner);
  for (const r of rows) renderRow(r);
}

function renderRow(r) {
  if (r.role === 'user') addMsg('user', r.text);
  else if (r.role === 'manager') addMsg('bot', r.text);
  else if (r.role === 'task') addMsg('sys', t('task.head', { title: r.title || '', role: r.worker || '' }));
  else if (r.role === 'result') addMsg('bot', r.text);
  else if (r.role === 'action') addMsg('sys', r.text);
  else if (r.role === 'error') addMsg('err', r.text);
}
window.hub.onMemory(() => loadChats());

// ---- Language switch (RU / EN) ----
$('lang').onclick = () => I18N.setLang(I18N.lang === 'ru' ? 'en' : 'ru');
I18N.onChange(() => {
  const draft = new Map([...inputs].map(([k, { read }]) => [k, read()])); // keep unsaved edits
  renderStatus();
  renderModels();
  if (state) {
    renderSettings();
    for (const [k, v] of draft) inputs.get(k)?.write(v);
    refreshHighlight();
  }
  loadChats();
  Board.refresh();
  paintRight();
});
I18N.apply();

// ---- Skills tab ----
let editingSkill = null;

function openSkillEditor(skill) {
  editingSkill = skill.name;
  $('skilltitle').textContent = skill.name;
  $('skilltext').value = skill.text;
  $('skilleditor').hidden = false;
}

async function loadSkills() {
  const res = await window.hub.listSkills();
  const ul = $('skills');
  ul.replaceChildren();
  $('skillproblems').hidden = res.problems.length === 0;
  $('skillproblems').textContent = res.problems.join('; ');
  for (const s of res.skills) {
    const li = document.createElement('li');
    li.className = s.enabled ? 'skill' : 'skill off';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = s.enabled;
    box.title = t('skills.enabled');
    box.onchange = async () => {
      await window.hub.toggleSkill(s.name, box.checked);
      li.className = box.checked ? 'skill' : 'skill off';
    };
    const info = document.createElement('div');
    info.className = 'skill-info';
    const name = document.createElement('span');
    name.className = 'skill-name';
    name.textContent = s.name;
    const role = document.createElement('span');
    role.className = 'tag';
    role.textContent = s.role;
    const desc = document.createElement('div');
    desc.className = 'desc';
    desc.textContent = t(`skill.${s.name}.desc`, null, s.description);
    info.append(name, role);
    if (s.verified) {
      const v = document.createElement('span');
      v.className = 'tag';
      v.textContent = t('skills.verified', { n: s.verified });
      info.append(v);
    }
    info.append(desc);
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = t('skills.edit');
    edit.onclick = () => openSkillEditor(s);
    const check = rowRole(document.createElement('button'), 'hov');
    check.type = 'button';
    check.textContent = t('skills.check');
    check.title = t('skills.checkHint');
    check.onclick = async () => {
      check.disabled = true;
      $('learnmsg').textContent = t('learn.draft');
      const r = await window.hub.checkSkill(s.name);
      check.disabled = false;
      $('learnmsg').textContent = skillCheckText(s.name, r);
    };
    li.append(box, info, check, edit);
    ul.appendChild(li);
  }
  return res.skills;
}

$('skillsave').onclick = async () => {
  if (!editingSkill) return;
  const r = await window.hub.saveSkill(editingSkill, $('skilltext').value);
  $('skillmsg').textContent = r.ok ? t('skills.saved') : r.error;
  if (r.ok) loadSkills();
};
$('skillclose').onclick = () => {
  editingSkill = null;
  $('skilleditor').hidden = true;
};
$('newskill').onclick = async () => {
  const name = $('newskillname').value.trim();
  const r = await window.hub.newSkill(name);
  $('skillmsg').textContent = r.ok ? t('skills.created', { name }) : r.error;
  if (!r.ok) return;
  $('newskillname').value = '';
  const list = await loadSkills();
  const made = list.find((x) => x.name === name);
  if (made) openSkillEditor(made);
};
window.hub.onLearnStep((e) => {
  $('learnmsg').textContent = e.step === 'draft' ? t('learn.draft') : t('learn.check', { n: e.n, of: e.of });
});
$('learn').onclick = async () => {
  const description = $('learndesc').value.trim();
  if (!description) return;
  $('learn').disabled = true;
  $('learnmsg').textContent = t('learn.draft');
  const r = await window.hub.learnSkill(description);
  $('learn').disabled = false;
  $('learnmsg').textContent = learnText(r);
  if (r.ok) {
    $('learndesc').value = '';
    loadSkills();
  }
};
I18N.onChange(() => {
  if (!$('view-skills').hidden) loadSkills();
});

// ---- Memory tab ----
const KINDS = ['decision', 'fact', 'preference', 'result'];

function mkBtn(label, onclick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.onclick = onclick;
  return b;
}

function semanticLine(s) {
  if (!s.on) return t('memory.sem.off');
  if (s.mode === 'meaning') return t('memory.sem.meaning', { model: s.model });
  if (s.mode === 'words') return t('memory.sem.words', { model: s.model, error: s.error });
  return t('memory.sem.idle', { model: s.model });
}
$('msemantictest').onclick = async () => {
  $('msemantictext').textContent = t('memory.sem.checking');
  $('msemantictext').textContent = semanticLine(await window.hub.testSemantic());
};

/** The list of the agent's file changes: when, which task, which file, the diff, and Undo. */
async function loadJournal() {
  const list = await window.hub.listJournal();
  const ul = $('mjournal');
  ul.replaceChildren();
  if (!list.length) return ul.appendChild(el('li', 'empty', t('journal.none')));
  for (const x of list) {
    const li = el('li', x.undone ? 'undone' : '');
    const info = el('div', 'm-text');
    const when = new Date(x.at).toLocaleString();
    info.appendChild(el('div', '', `${x.created ? '＋ ' : '✎ '}${x.path}`));
    info.appendChild(el('div', 'm-tags', `${when} · ${x.model} · ${x.task}`));
    const det = el('details');
    det.appendChild(el('summary', '', t('journal.why')));
    det.appendChild(el('div', 'p', x.request));
    if (x.preview) det.appendChild(el('pre', '', x.preview));
    info.appendChild(det);
    const undo = el('button', '', x.undone ? t('run.edit.undone') : t('run.edit.undo'));
    undo.disabled = Boolean(x.undone) || !x.checkpoint;
    undo.onclick = async () => {
      const r = await window.hub.undoEdit(x.checkpoint);
      if (r.ok) loadJournal();
      else undo.textContent = r.error;
    };
    li.append(info, undo);
    ul.appendChild(li);
  }
}

async function loadMemory() {
  loadJournal();
  const m = await window.hub.memoryState();
  $('msemantictext').textContent = semanticLine(m.semantic);
  const sel = $('mproject');
  sel.replaceChildren(...m.projects.map((p) => new Option(p, p)));
  sel.value = m.project;
  for (const opt of $('mnotekind').options) opt.textContent = t(`memory.kind.${opt.value}`);

  const notes = $('mnotes');
  notes.replaceChildren();
  if (!m.notes.length) notes.appendChild(Object.assign(document.createElement('li'), { className: 'empty', textContent: t('memory.none') }));
  for (const n of m.notes) {
    const li = document.createElement('li');
    const kind = document.createElement('span');
    kind.className = 'pill';
    kind.textContent = t(`memory.kind.${n.kind}`);
    const text = document.createElement('div');
    text.className = 'm-text';
    text.textContent = n.text;
    if (n.tags.length) {
      const tags = document.createElement('div');
      tags.className = 'tags';
      for (const x of n.tags) tags.appendChild(Object.assign(document.createElement('span'), { className: 'tag', textContent: '#' + x }));
      text.appendChild(tags);
    }
    li.append(kind, text, mkBtn(t('memory.edit'), () => {
      $('mnotetext').value = n.text;
      $('mnotekind').value = n.kind;
      editingNote = n.id;
      $('mmsg').textContent = t('memory.editing');
    }), rowRole(mkBtn(t('memory.delete'), async () => {
      await window.hub.deleteNote(n.id);
      loadMemory();
    }), 'quiet'));
    notes.appendChild(li);
  }

  const tasks = $('mtasks');
  tasks.replaceChildren();
  if (!m.tasks.length) tasks.appendChild(Object.assign(document.createElement('li'), { className: 'empty', textContent: t('memory.none') }));
  for (const k of m.tasks) {
    const li = document.createElement('li');
    const st = document.createElement('span');
    st.className = 'pill ' + k.status;
    st.textContent = t(`memory.status.${k.status}`);
    const text = document.createElement('div');
    text.className = 'm-text';
    text.textContent = k.title + (k.summary ? ' · ' + k.summary : '');
    li.append(st, text);
    if (k.status === 'active') li.appendChild(mkBtn(t('memory.markDone'), async () => { await window.hub.updateTask(k.id, { status: 'done' }); loadMemory(); }));
    li.appendChild(rowRole(mkBtn(t('memory.delete'), async () => { await window.hub.deleteTask(k.id); loadMemory(); }), 'quiet'));
    tasks.appendChild(li);
  }

  const chats = $('mchats');
  chats.replaceChildren();
  if (!m.chats.length) chats.appendChild(Object.assign(document.createElement('li'), { className: 'empty', textContent: t('memory.none') }));
  for (const c of m.chats) {
    const li = document.createElement('li');
    const text = document.createElement('div');
    text.className = 'm-text';
    text.textContent = c.id + ' · ' + c.messages + ' · ' + c.first;
    li.append(text, mkBtn(t('memory.view'), async () => {
      const rows = await window.hub.readChat(c.id);
      $('mchatview').textContent = rows.map((r) => '[' + r.t.slice(11, 19) + '] ' + r.role + ': ' + r.text).join('\n\n');
      $('mchatview').hidden = false;
    }));
    chats.appendChild(li);
  }
}

let editingNote = null;
$('mnoteadd').onclick = async () => {
  const text = $('mnotetext').value.trim();
  if (!text) return;
  const r = editingNote
    ? await window.hub.updateNote(editingNote, { text, kind: $('mnotekind').value })
    : await window.hub.addNote({ text, kind: $('mnotekind').value, tags: [] });
  $('mmsg').textContent = r.ok ? t('memory.saved') : r.error;
  if (r.ok) {
    $('mnotetext').value = '';
    editingNote = null;
    loadMemory();
  }
};
$('mswitch').onclick = async () => {
  const name = $('mnewproject').value.trim() || $('mproject').value;
  const r = await window.hub.switchProject(name);
  $('mmsg').textContent = r.ok ? t('memory.switched', { name }) : r.error;
  if (r.ok) {
    $('mnewproject').value = '';
    $('log').replaceChildren();
    chatChars = 0;
    ctxExact = null;
    updateContext();
    loadMemory();
  }
};
window.hub.onMemory(() => {
  if (!$('view-memory').hidden) loadMemory();
});
I18N.onChange(() => {
  if (!$('view-memory').hidden) loadMemory();
});

// the send button at start and after a language change; at the end, when every state it reads is declared
I18N.onChange(paintSend);
paintSend();

// голосовая фраза в чате: фраза, ожидание и ответ модели (voice:model-text / voice:model-reply)
attachVoiceChat(window.hub, {
  addMsg,
  waitLine,
  setSendBusy,
  handleManagerReply,
  label: t('voice.chat.label'),
});
