const { app, BrowserWindow, ipcMain, session, dialog, shell, safeStorage, globalShortcut } = require('electron');
const { execFile, spawn } = require('child_process');
const { createOperator } = require('./operator');
const web = require('./webreader');
const { serverContextLimit } = require('./ctxlimit');
const path = require('path');
const settingsStore = require('./settings');
const singleInstance = require('./singleinstance');
const { RISKY_ON, RISKY_OFF, turning: riskyTurning } = require('./risky');
const { listModels, loadedModels } = require('./ollama');
const { currentHolder } = require('./lock');
const { gpuInfo, gpuProcs } = require('./sysinfo');
const { mainModelInfo } = require('./mainmodel');
const { createEngine } = require('./engine');
const agents = require('./agents');
const skillStore = require('./skills');
const { createMemory, NAME: PROJECT_NAME } = require('./memory');
const { readExternal, readEvents, stopExternal } = require('./external');
const { createConfirm } = require('./confirm');

const DATA_DIR = process.env.HUB_DATA_DIR || path.join(__dirname, '..', '..', 'data'); // HUB_DATA_DIR lets tests use their own settings
const SETTINGS_FILE = path.join(DATA_DIR, 'security.json');

const SKILLS_DIR = process.env.HUB_SKILLS_DIR || path.join(__dirname, '..', '..', 'skills');

// One window at a time: a second start brings the first one to the front and quits.
function focusFirst() {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
const gotLock = singleInstance.acquire(app, process.env, focusFirst);
if (!gotLock) app.quit();

let current = settingsStore.load(SETTINGS_FILE);
let voiceRuntime = null; // голосовой контроллер, создаётся в блоке «Голос» ниже
// Every write goes on top of the file as it is now (settings.patch), never over a snapshot from memory.
function writeSettings(partial) {
  current = settingsStore.patch(SETTINGS_FILE, partial);
  broadcast('settings:changed', current.values);
  if (voiceRuntime) voiceRuntime.applySettings(current.values);
  return current;
}

// the key of the cloud provider (off by default): encrypted by the system, apart from the settings; the window can set it, never read it
const cloud = require('./cloud');
const cloudKey = cloud.createKeystore(path.join(DATA_DIR, 'cloud-key.bin'), safeStorage);
cloud.setKeySource(() => cloudKey.get());
const cloudProviders = require('./cloud-providers');
let cloudModelNames = []; // models of the connected provider, fetched when the owner connects or the app starts
const cloudHost = (u) => { try { return new URL(u).host; } catch { return ''; } };

/** Skills the manager may choose now. */
const enabledSkills = () => skillStore.loadSkills(SKILLS_DIR).skills.filter((s) => !current.values.disabledSkills.includes(s.name));
const broadcast = (channel, payload) => {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
};
const memory = createMemory({ dir: path.join(DATA_DIR, 'projects'), getSettings: () => current.values, embedder: (texts, model) => require('./ollama').embed(texts, model, current.values) });
// Installed programs from the Start menu (desktop and Store apps), with names as Windows shows them; cached for five minutes.
let appsCache = { at: 0, list: [] };
function listApps() {
  if (Date.now() - appsCache.at < 300000 && appsCache.list.length) return Promise.resolve(appsCache.list);
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress'], { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, out) => {
      let list = [];
      try { list = [].concat(JSON.parse(out)).map((a) => ({ name: String(a.Name), appId: String(a.AppID) })); } catch { /* none */ }
      if (!err && list.length) appsCache = { at: Date.now(), list };
      resolve(list.length ? list : appsCache.list);
    });
  });
}
const operator = createOperator({
  getSettings: () => current.values,
  deps: {
    listApps,
    launchApp: (appId) => spawn('explorer.exe', [`shell:AppsFolder\\${appId}`], { detached: true, stdio: 'ignore' }).unref(),
    openUrl: (url) => shell.openExternal(url),
    webSearch: (q) => web.webSearch(q, { blockedDomains: current.values.blockedDomains }),
    readPage: (u) => web.readPage(u, { blockedDomains: current.values.blockedDomains }),
    openPath: (p) => shell.openPath(p),
    confirm: async (message, detail) => {
      const win = BrowserWindow.getAllWindows()[0];
      const r = await dialog.showMessageBox(win, { type: 'question', buttons: ['No / Нет', 'Allow / Разрешить'], defaultId: 0, cancelId: 0, title: 'OfflineForeman', message, detail });
      return r.response === 1;
    },
  },
});
// Live facts for the "about OfflineForeman" block; cached for five seconds.
let selfCache = { at: 0, info: null };
async function getSelfInfo() {
  if (Date.now() - selfCache.at < 5000 && selfCache.info) return selfCache.info;
  const [models, loaded, gpu] = await Promise.all([listModels(current.values), loadedModels(current.values), gpuInfo()]);
  const { canRun } = require('./checks');
  const info = { models: models.ok ? models.models : [], loaded, gpu, settings: current.values, runnable: ['javascript', 'dart', 'python'].filter((l) => canRun(l)) };
  selfCache = { at: Date.now(), info };
  return info;
}
const learnedStore = require('./learned').createLearnedStore(path.join(DATA_DIR, 'learned.json'));
const learnedNow = () => {
  const have = new Set(skillStore.loadSkills(SKILLS_DIR).skills.map((s) => s.name));
  return learnedStore.list().filter((r) => have.has(r.name));
};
// Questions to the person before an edit or a command (the window answers, see confirm.js for the IPC contract).
const confirm = createConfirm({ send: (ch, p) => broadcast(ch, p), setRunAll: (on) => workspace.setRunAll(on) });
// Голос: слово активации → быстрая команда без модели (quick/match.js), иначе текст модели. Браузер OfflineForeman пока не подключён (browserEnabled planned).
const { routeChat } = require('./voice/chat-route');
// журнал голоса: одна строка JSON в voice-log.jsonl, общий для маршрута и конвейера
function voiceLog(entry) {
  try { require('fs').appendFileSync(path.join(DATA_DIR, 'voice-log.jsonl'), JSON.stringify(entry) + '\n'); } catch { /* журнал не обязателен */ }
}
const voiceRoute = require('./voice/chat-route').createChatRoute({
  wakeWords: require('./voice/wake-words.json'),
  matcher: require('./quick/match').createMatcher(),
  exec: require('./quick/exec').createQuickExec({ operator, browser: () => null }),
  assess: require('./voice/risk').assess,
  parseConfirmReply: require('./voice/risk').parseConfirmReply,
  confirm: async (message, detail) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    return confirm.askOnce(message, String(detail).slice(0, 3000));
  },
  cancelConfirms: () => confirm.cancelAll(),
  log: voiceLog,
});
// Голосовой контроллер (V8): сайдкар распознавания, конвейер, горячие клавиши.
// runAbort, confirm, strata, engine объявлены ниже — обращаемся к ним лениво, из стрелок.
{
  const { createVoiceRuntime } = require('./voice/runtime');
  const { createSidecar } = require('./voice/sidecar');
  const { createPipeline } = require('./voice/pipeline');
  const { createShortcuts } = require('./voice/shortcuts');
  const wakeWords = require('./voice/wake-words.json');
  voiceRuntime = createVoiceRuntime({
    getSettings: () => current.values,
    makeSidecar: (model) => createSidecar({ model, wakeWords }),
    makePipeline: createPipeline,
    makeShortcuts: (cbs) => createShortcuts({ globalShortcut, ...cbs }),
    send: (ch, p) => broadcast(ch, p),
    wakeWords,
    route: voiceRoute,
    isBusy: () => runAbort !== null,
    stopTask: () => { runAbort?.abort(); confirm.cancelAll(); }, // stop the task only; the model stays loaded (reload takes minutes)
    // голосовая фраза без команды уходит в модель, как обычное сообщение; ошибку глотаем с записью в журнал
    sendModel: async (text) => {
      // окно чата показывает фразу и ответ модели (owner: голосовая фраза была невидима в чате)
      broadcast('voice:model-text', { text });
      try {
        const res = await engine.send(text, { force: false, auto: false, source: 'voice', attachments: [] });
        if (res !== null && res !== undefined) broadcast('voice:model-reply', res);
        return res;
      } catch (e) {
        broadcast('voice:model-reply', { error: String((e && e.message) || e) });
        voiceLog({ at: new Date().toISOString(), route: 'model-error', text: String(text).slice(0, 200), error: String((e && e.message) || e) });
        return null;
      }
    },
    log: voiceLog,
  });
}
// Esc дважды за 600 мс в окне OfflineForeman — стоп задачи модели (сам Esc не блокируем)
const doubleEsc = require('./voice/shortcuts').createDoubleEsc({ windowMs: 600 });
// Сбор образцов голоса владельца: аудио на диск только после согласия и только в свою папку (см. voice/samples.js).
const voiceSamples = require('./voice/samples').createSamples({ dir: path.join(DATA_DIR, 'voice-samples') });
const sandbox = require('./sandbox').createSandbox({ root: () => workspace.root(), dataDir: DATA_DIR }); // ws_node scripts (only with the setting on)
const workspace = require('./workspace').createWorkspace({
  getSettings: () => current.values,
  checkpointDir: path.join(DATA_DIR, 'checkpoints'),
  deps: {
    sandbox: () => sandbox,
    runsDir: path.join(DATA_DIR, 'runs'), // long tool results saved in full (ws_read_result reads them)
    confirmEdit: async (message, detail) => {
      const win = BrowserWindow.getAllWindows()[0];
      // the window comes to the front; the question itself is answered in the chat (confirm.js), 5 min timeout = no
      if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
      const kind = String(message).includes('run a command') ? 'run' : 'edit';
      return confirm.ask(kind, message, String(detail).slice(0, 3000));
    },
    // the owner's own command from the settings, nothing the model can change; the whole process tree is stopped at the time limit
    runCommand: (command, cwd, timeoutSec, env) => new Promise((resolve) => {
      const child = spawn(command, { cwd, shell: true, windowsHide: true, ...(env ? { env } : {}) });
      let out = '';
      const add = (b) => { out = (out + b).slice(-20000); };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      const timer = setTimeout(() => {
        out += '\n(stopped: time limit)';
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      }, timeoutSec * 1000);
      child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output: out }); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, output: String(e.message) }); });
    }),
  },
});
const missionStore = require('./mission').createMissionStore(path.join(DATA_DIR, 'missions'));
const journal = require('./journal').createJournal(path.join(DATA_DIR, 'journal.json'));
const strata = require('./strata').createStrata({ getSettings: () => current.values, lockFile: path.join(DATA_DIR, 'gpu.lock') });
// leftover copies of the swarm's test runs from earlier runs of the program (only ours, and only dead processes)
require('./swarmdeps').cleanupStaleCopies();
// the owner stopped the main model (strata:stop, killAgent): the hub does not start it again on its own; a run or a manual start clears the mark
let strataStoppedByOwner = false;
const engine = createEngine({
  ensureServer: async (model) => { if (strataStoppedByOwner) return; if (String(model).startsWith('llama:')) await strata.ensure(() => {}); }, // a server that does not answer is started again
  ownerStopped: () => strataStoppedByOwner,
  decider:(state, questions) => {
    // a llama: decision model answers in text through the chat route; an Ollama one gives probabilities natively
    const model = current.values.decisionModel;
    if (require('./llamacpp').isLlamaModel(model)) return require('./decide').decideViaChat(model, state, questions, current.values);
    return require('./ollama').systemOne(model, state, questions, current.values);
  },
  journal,
  missionStore,
  workspace,
  learning: { store: learnedStore, saveSkill: (name, text) => skillStore.saveSkill(SKILLS_DIR, name, text), taken: () => skillStore.loadSkills(SKILLS_DIR).skills.map((s) => s.name) },
  getLearned: learnedNow,
  getSelfInfo,
  operator,
  memory,
  onMemory: (ev) => broadcast('memory:changed', ev),
  getSettings: () => current.values,
  dataDir: DATA_DIR,
  onNode: (n) => broadcast('board:node', n),
  getSkills: enabledSkills,
});
// leftover copies and an unfinished carry of the swarm (no data: nothing happens)
engine.swarmStartup().catch((e) => console.error('swarm startup:', e && e.message ? e.message : e));

async function pollSys() {
  if (BrowserWindow.getAllWindows().length === 0) return;
  const [gpu, loaded, mm] = await Promise.all([gpuInfo(), loadedModels(current.values), mainModelInfo(current.values, { procs: gpuProcs })]);
  if (mm && mm.loaded) loaded.push({ name: mm.id, display: mm.display, sizeGb: 0, vramGb: mm.vramGb, strata: true });
  broadcast('sys:status', { gpu, loaded, mainModel: mm, transient: { ...transient }, external: readExternal(current.values.externalRequestsDir), externalEvents: readEvents(current.values.externalEventsFile), holder: currentHolder(engine.lockFile) });
}
let runAbort = null;
const transient = {}; // model -> 'starting' | 'killing', shown on the Models tab

/** Only installed models may be started or killed from the window. */
async function knownModel(model) {
  const res = await listModels(current.values);
  return res.ok && res.models.some((m) => m.name === model);
}

/** The Strata main model when [model] is its id, else null. */
async function mainModelOf(model) {
  const mm = await mainModelInfo(current.values, { procs: gpuProcs });
  return mm && mm.id === model ? mm : null;
}

async function startAgent(model) {
  const isMain = Boolean(await mainModelOf(model));
  if (!isMain && !(await knownModel(model))) return { ok: false, error: 'unknown model' };
  transient[model] = 'starting';
  pollSys();
  let r;
  if (isMain) {
    strataStoppedByOwner = false; // the owner starts the model by hand
    const e = await strata.ensure(() => {}, { force: true });
    r = { ok: e.ok, ms: 0, error: e.error };
  } else {
    r = await agents.warm(model, current.values);
  }
  delete transient[model];
  pollSys();
  return r;
}

async function killAgent(model) {
  const isMain = Boolean(await mainModelOf(model));
  if (!isMain && !(await knownModel(model))) return { ok: false, error: 'unknown model' };
  transient[model] = 'killing';
  pollSys();
  let r;
  if (isMain) {
    strataStoppedByOwner = true;
    const stopped = await strata.stop();
    r = { ...stopped, method: 'strata stop' };
  } else {
    r = await agents.kill(model, current.values, { abortRequests: (m) => engine.abortModel(m) });
  }
  delete transient[model];
  pollSys();
  return r;
}

/** Loads the models the owner listed, one after another (they may not fit together). */
async function prewarm() {
  for (const model of current.values.prewarmModels) await startAgent(model);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    title: 'OfflineForeman',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // голосовой захват при свёрнутом окне
    },
  });
  win.removeMenu();
  // the page may not open other windows or navigate anywhere else
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // Esc дважды в окне: стоп задачи модели; сам Esc не блокируем
  win.webContents.on('before-input-event', (_e, input) => {
    if (doubleEsc.feed(input)) voiceRuntime?.hardStop();
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  return win;
}

app.setAppUserModelId('local.ai.hub');

/** Requests are accepted only from the app's own page. */
const RENDERER_PAGE = require('url').pathToFileURL(path.join(__dirname, '..', 'renderer', 'index.html')).href; // right on every system
function fromOwnPage(e) {
  const url = e && e.senderFrame && e.senderFrame.url;
  return typeof url === 'string' && decodeURI(url).toLowerCase() === decodeURI(RENDERER_PAGE).toLowerCase();
}
const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
  if (!fromOwnPage(e)) throw new Error('request from an unknown page');
  return fn(e, ...args);
});
const listen = (channel, fn) => ipcMain.on(channel, (e, ...args) => {
  if (fromOwnPage(e)) fn(e, ...args);
});

// RISKY_ON / RISKY_OFF and the turning check live in risky.js; a yes in a native dialog is needed for them.
async function confirmRisky(e, values) {
  const turning = riskyTurning(values, current.values);
  if (!turning.length) return { values, declined: [] };
  const titles = Object.fromEntries(settingsStore.SCHEMA.map((x) => [x.key, x.title]));
  const r = await dialog.showMessageBox(BrowserWindow.fromWebContents(e.sender), {
    type: 'warning',
    buttons: ['Cancel / Отмена', 'Change / Изменить'],
    defaultId: 0,
    cancelId: 0,
    title: 'OfflineForeman',
    message: 'These changes make the app less protected. Apply them?\nЭти изменения снижают защиту. Применить?',
    detail: turning.map((k) => `- ${titles[k] || k}`).join('\n'),
  });
  if (r.response === 1) return { values, declined: [] };
  const kept = { ...values };
  for (const k of turning) kept[k] = current.values[k];
  return { values: kept, declined: turning };
}

if (gotLock) app.whenReady().then(() => {
  // The page may load only its own files; every network call goes through the core.
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const local = details.url.startsWith('file://') || details.url.startsWith('devtools://');
    cb({ cancel: current.values.blockPageNetwork && !local });
  });

  // local models, plus the models of the connected cloud provider (names cloud:<name>), which the Models tab lists with a Chat button
  handle('models:list', async () => {
    const res = await listModels(current.values);
    const extra = current.values.cloudEnabled && cloudKey.has() ? cloudModelNames.map((n) => ({ name: `cloud:${n}`, sizeGb: 0, params: 'cloud', capabilities: [], cloud: true })) : [];
    return res.ok ? { ...res, models: [...res.models, ...extra] } : (extra.length ? { ok: true, models: extra } : res);
  });
  handle('cloud:status', () => ({ hasKey: cloudKey.has(), enabled: current.values.cloudEnabled, host: cloudHost(current.values.cloudBaseUrl), providers: cloudProviders.PROVIDERS.map((p) => ({ id: p.id, name: p.name })) }));
  // paste a key, get the models: the provider is recognised from the key (or picked / typed), the owner confirms in a native window
  handle('cloud:connect', async (e, key, providerId, customUrl) => {
    const k = typeof key === 'string' ? key.trim() : '';
    let base;
    try {
      const prov = providerId && providerId !== 'auto' ? cloudProviders.byId(providerId) : cloudProviders.detectProvider(k);
      base = cloud.checkBaseUrl(providerId === 'custom' ? customUrl : (prov && prov.base) || '');
    } catch (err) {
      return { ok: false, error: providerId === 'custom' ? String(err.message) : 'the provider could not be told from this key: pick it from the list' };
    }
    const host = cloudHost(base);
    const r = await dialog.showMessageBox(BrowserWindow.fromWebContents(e.sender), {
      type: 'warning', buttons: ['Cancel / Отмена', 'Connect / Подключить'], defaultId: 0, cancelId: 0, title: 'OfflineForeman',
      message: `The key and everything sent to cloud models will go to ${host}. Connect?
Ключ и всё, что вы отправите облачным моделям, уйдёт на ${host}. Подключить?`,
    });
    if (r.response !== 1) return { ok: false, error: 'cancelled' };
    const stored = cloudKey.set(k);
    if (!stored.ok) return stored;
    current = settingsStore.load(SETTINGS_FILE);
    const before = current.values;
    writeSettings({ cloudEnabled: true, cloudBaseUrl: base });
    const listed = await cloud.listCloudModels(current.values);
    if (!listed.ok) {
      cloudKey.set('');
      writeSettings({ cloudEnabled: before.cloudEnabled, cloudBaseUrl: before.cloudBaseUrl });
      cloudModelNames = [];
      return { ok: false, error: listed.error };
    }
    cloudModelNames = listed.models;
    return { ok: true, host, n: listed.models.length };
  });
  handle('cloud:disconnect', () => {
    cloudKey.set('');
    cloudModelNames = [];
    writeSettings({ cloudEnabled: false });
    return { ok: true };
  });
  handle('settings:get', () => ({
    schema: settingsStore.SCHEMA,
    defaults: settingsStore.defaults(),
    values: current.values,
    problems: current.problems,
    file: SETTINGS_FILE,
    risky: { on: RISKY_ON, off: RISKY_OFF },
  }));
  handle('settings:save', async (e, values) => {
    current = settingsStore.load(SETTINGS_FILE);
    const checked = await confirmRisky(e, values && typeof values === 'object' ? values : {});
    writeSettings(checked.values);
    return { values: current.values, problems: current.problems, declined: checked.declined };
  });
  // one key, written on top of the file as it is now
  handle('settings:set', async (e, key, value) => {
    if (!settingsStore.SCHEMA.some((s) => s.key === key)) return { ok: false, key, error: 'unknown setting' };
    current = settingsStore.load(SETTINGS_FILE);
    const checked = await confirmRisky(e, { [key]: value });
    writeSettings({ [key]: checked.values[key] });
    return { ok: true, key, value: current.values[key], values: current.values, declined: checked.declined, problems: current.problems };
  });

  // Микрофон — только для сбора образцов и только пока согласие дано; остальные разрешения — отказ.
  const { allowMedia } = require('./voice/permissions');
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(allowMedia({ permission, mediaTypes: details && details.mediaTypes, on: voiceSamples.isOn(),
      listening: voiceRuntime.micAllowed(), // голосовой захват: включён и сейчас слушает
    }));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => (
    allowMedia({ permission, mediaTypes: details && details.mediaType ? [details.mediaType] : [], on: voiceSamples.isOn(),
      listening: voiceRuntime.micAllowed(), // голосовой захват: включён и сейчас слушает
    })));

  handle('voice:samples-start', async (e) => {
    const dir = path.join(DATA_DIR, 'voice-samples');
    const r = await dialog.showMessageBox(BrowserWindow.fromWebContents(e.sender), {
      type: 'question',
      buttons: ['Cancel / Отмена', 'Agree / Согласен'],
      defaultId: 0,
      cancelId: 0,
      title: 'OfflineForeman',
      message: 'Voice recording to disk: your voice samples are saved to the folder below until you delete them with the button.\nЗапись голоса на диск: образцы вашего голоса сохраняются в папку ниже, пока вы не удалите их кнопкой.',
      detail: `Folder / Папка: ${dir}`,
    });
    if (r.response !== 1) return { ok: false, plan: voiceSamples.plan, done: voiceSamples.list() };
    voiceSamples.grantConsent();
    return { ok: true, plan: voiceSamples.plan, done: voiceSamples.list() };
  });
  handle('voice:samples-save', (_e, id, buf) => voiceSamples.save(id, Buffer.from(buf)));
  handle('voice:samples-list', () => voiceSamples.list());
  handle('voice:samples-stop', () => {
    voiceSamples.revokeConsent();
    return { ok: true };
  });
  handle('voice:samples-delete', () => ({ removed: voiceSamples.deleteAll() }));
  // голосовой захват (V8): старт/стоп микрофона, статус, отрезки аудио из окна
  handle('voice:start', () => voiceRuntime.start());
  handle('voice:stop', () => { voiceRuntime.stop(); return { ok: true }; });
  handle('voice:status', () => voiceRuntime.status());
  listen('voice:segment', (_e, buf, ms) => {
    // по IPC приходит typed array/Buffer; конвейеру нужен ArrayBuffer ровно на свои байты
    const ab = ArrayBuffer.isView(buf) ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf;
    voiceRuntime.onSegment(ab, ms);
  });
  listen('voice:state', () => {}); // состояние берётся из main (voice:status), присланное окном игнорируем

  handle('confirm:answer', (_e, id, choice) => confirm.answer(id, choice));
  handle('agent:inject', (_e, text) => engine.inject(String(text ?? '')));
  handle('chat:send', async (_e, text, force, auto, attachments) => {
    confirm.resetSession();
    const voice = await routeChat({ enabled: current.values.voiceEnabled, route: voiceRoute, text: String(text ?? '') });
    if (voice.route === 'quick') return { quick: true, reply: voice.reply };
    // a PDF is read to text here, in the main process, before the message goes on
    const resolved = await require('./pdftext').resolvePdfAttachments(attachments);
    if (resolved.error) return { error: resolved.error };
    // swarm on (setting swarmEnabled): the message can be a long run, so it gets the stop button and the swarm events; off = the call is as before
    const swarmOn = current.values.swarmEnabled === true && auto !== true;
    let abort = null;
    if (swarmOn) {
      runAbort?.abort();
      runAbort = new AbortController();
      abort = runAbort;
    }
    const withSwarm = (opts) => (swarmOn ? { ...opts, emit: (ev) => { if (ev.type === 'swarm' && !_e.sender.isDestroyed()) _e.sender.send('run:event', ev); }, signal: abort.signal } : opts);
    try {
      if (voice.route === 'model') return await engine.send(voice.text, withSwarm({ force: force === true, auto: false, attachments: resolved.list }));
      return await engine.send(text, withSwarm({ force: force === true, auto: auto === true, attachments: resolved.list }));
    } finally {
      if (swarmOn && runAbort === abort) runAbort = null;
    }
  });
  handle('chat:resume', (_e, id) => engine.resume(String(id), memory.readChat(String(id))));
  handle('chat:reset', () => engine.reset());
  handle('task:new', () => engine.newTask());
  handle('strata:stop', () => { strataStoppedByOwner = true; return strata.stop(); });
  listen('task:run', async (e, task) => {
    runAbort?.abort();
    confirm.resetSession();
    runAbort = new AbortController();
    const abort = runAbort;
    strataStoppedByOwner = false; // a run starts the model as before
    const up = await strata.ensure((st) => { if (!e.sender.isDestroyed()) e.sender.send('run:event', { type: 'strata', ...st }); });
    if (!up.ok) {
      // code: the window translates it (strata.err.<code>); message stays English for the log
      if (!e.sender.isDestroyed()) e.sender.send('run:event', { type: 'error', code: `strata.${up.error}`, message: `Strata: ${up.detail || up.error}` });
      if (runAbort === abort) runAbort = null;
      return;
    }
    await engine.run(task, (ev) => {
      if (!e.sender.isDestroyed()) e.sender.send('run:event', ev);
    }, abort.signal);
    if (runAbort === abort) runAbort = null;
  });
  // a message straight to one model: streams its answer back as direct events
  listen('direct:send', async (e, model, text, force, attachments) => {
    runAbort?.abort();
    runAbort = new AbortController();
    const abort = runAbort;
    const send = (ev) => { if (!e.sender.isDestroyed()) e.sender.send('direct:event', ev); };
    const resolved = await require('./pdftext').resolvePdfAttachments(attachments);
    if (resolved.error) send({ type: 'direct-error', message: resolved.error });
    else {
      const r = await engine.direct({ model: String(model || ''), text, force: force === true, attachments: resolved.list }, send, abort.signal);
      if (r && r.secrets) send({ type: 'direct-secrets', types: r.secrets, blocked: r.blocked });
      else if (r && r.error && !r.content) send({ type: 'direct-error', message: r.error });
    }
    if (runAbort === abort) runAbort = null;
  });
  listen('mission:start', async (e, goal, resumeId) => {
    runAbort?.abort();
    runAbort = new AbortController();
    const abort = runAbort;
    await engine.mission({ goal: String(goal || ''), resumeId: String(resumeId || '') }, (ev) => {
      if (!e.sender.isDestroyed()) e.sender.send('run:event', ev);
    }, abort.signal);
    if (runAbort === abort) runAbort = null;
  });
  handle('mission:list', () => engine.missions());
  listen('task:cancel', () => { runAbort?.abort(); confirm.cancelAll(); });
  const memoryState = () => ({
    enabled: memory.enabled(),
    project: memory.project(),
    projects: memory.projects(),
    notes: memory.loadNotes().slice().reverse(),
    tasks: memory.loadTasks().slice().reverse(),
    chats: memory.listChats(),
    current: engine.chatId,
    semantic: memory.semanticState(),
  });
  handle('memory:state', () => memoryState());
  // the context window the model's server really has (null when it does not say): shown in the window, never used for requests
  handle('ctx:limit', (e, model) => serverContextLimit(String(model || ''), current.values));
  // a trial search, so the state line shows whether the embedding model answers right now
  handle('memory:semantic-test', async () => {
    await memory.searchSmart('test', { limit: 1 });
    return memory.semanticState();
  });
  handle('memory:note-add', (_e, n) => {
    const note = memory.addNote({ kind: String(n && n.kind), text: String((n && n.text) || ''), tags: Array.isArray(n && n.tags) ? n.tags.map(String) : [], source: 'manual' });
    return { ok: Boolean(note), error: note ? '' : 'empty or already known' };
  });
  handle('memory:note-update', (_e, id, patch) => ({ ok: Boolean(memory.updateNote(String(id), patch || {})) }));
  handle('memory:note-delete', (_e, id) => ({ ok: memory.removeNote(String(id)) }));
  handle('memory:task-update', (_e, id, patch) => ({ ok: Boolean(memory.updateTask(String(id), patch || {})) }));
  handle('memory:task-delete', (_e, id) => ({ ok: memory.removeTask(String(id)) }));
  // "Save as..." for a code block or a result: the person picks the place in the system dialog, nothing is written without that
  handle('file:save', async (e, text, name) => {
    const safe = path.basename(String(name || 'result.txt')).replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'result.txt';
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showSaveDialog(win, { defaultPath: safe });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      require('fs').writeFileSync(r.filePath, String(text).slice(0, 2000000), 'utf8');
      return { ok: true, path: r.filePath };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });
  handle('ws:checkpoints', () => workspace.listCheckpoints());
  // the session switch "run every command" (memory only); returns the state now
  handle('workspace:run-all', (_e, on) => (typeof on === 'boolean' ? workspace.setRunAll(on) : workspace.runAll()));
  handle('ws:undo', (_e, id) => {
    const r = workspace.undo(String(id));
    if (r.ok) journal.markUndone(String(id));
    return r;
  });
  handle('journal:list', () => journal.list().slice(0, 200));
  handle('memory:chat-delete', (_e, id) => {
    const was = String(id) === engine.chatId;
    const ok = memory.removeChat(String(id));
    if (ok && was) engine.reset(); // the open chat is gone: the next message starts a fresh one
    return { ok, wasCurrent: was };
  });
  handle('memory:chats-clear', () => {
    const keep = engine.chatId;
    let n = 0;
    for (const c of memory.listChats()) if (c.id !== keep && memory.removeChat(c.id)) n += 1;
    return { ok: true, removed: n };
  });
  handle('memory:chat-read', (_e, id) => memory.readChat(String(id)));
  handle('memory:switch', (_e, name) => {
    const n = String(name || '').trim().toLowerCase();
    if (!PROJECT_NAME.test(n)) return { ok: false, error: 'name: lowercase letters, digits, dashes and underscores, up to 40 characters' };
    writeSettings({ currentProject: n });
    engine.reset(); // a new project starts a new chat
    broadcast('memory:changed', { type: 'project' });
    return { ok: true };
  });
  handle('skills:list', () => {
    const { skills, problems } = skillStore.loadSkills(SKILLS_DIR);
    return {
      problems,
      skills: skills.map((s) => {
        const l = learnedNow().find((r) => r.name === s.name);
        return { name: s.name, description: s.description, role: s.role, text: s.text, enabled: !current.values.disabledSkills.includes(s.name), verified: l ? `${l.passed}/${l.total}` : '' };
      }),
    };
  });
  handle('skills:learn', async (_e, description) => {
    const text = String(description || '').trim().slice(0, 1500);
    if (!text) return { ok: false, error: 'empty' };
    try {
      return await engine.learn(text, (ev) => broadcast('skills:learn-step', ev));
    } catch (e) {
      return { ok: false, error: String(e.message || e), passed: 0, total: 0, results: [] };
    }
  });
  handle('skills:check', async (_e, name) => {
    try {
      return await engine.checkSkill(String(name), (ev) => broadcast('skills:learn-step', ev));
    } catch (e) {
      return { error: String(e.message || e), passed: 0, total: 0, results: [] };
    }
  });
  handle('skills:save', (_e, name, text) => skillStore.saveSkill(SKILLS_DIR, String(name), String(text)));
  handle('skills:new', (_e, name) => {
    const n = String(name).trim();
    if (!skillStore.NAME.test(n)) return { ok: false, error: 'name: lowercase letters, digits and dashes, up to 40 characters' };
    if (skillStore.loadSkills(SKILLS_DIR).skills.some((s) => s.name === n)) return { ok: false, error: 'a skill with this name exists' };
    return skillStore.saveSkill(SKILLS_DIR, n, skillStore.skillTemplate(n));
  });
  handle('skills:toggle', (_e, name, enabled) => {
    current = settingsStore.load(SETTINGS_FILE);
    const off = new Set(current.values.disabledSkills);
    if (enabled) off.delete(String(name));
    else off.add(String(name));
    writeSettings({ disabledSkills: [...off] });
    return { ok: true };
  });
  handle('agent:start', (_e, model) => startAgent(String(model)));
  handle('agent:kill', (_e, model) => killAgent(String(model)));
  handle('external:stop', (_e, id) => stopExternal(current.values.externalRequestsDir, String(id)));
  handle('agent:kill-all', async () => {
    const loaded = await loadedModels(current.values);
    return Promise.all(loaded.map((m) => killAgent(m.name)));
  });

  memory.prune(current.values.historyRetentionDays);
  createWindow();
  voiceRuntime.applySettings(current.values); // голос поднимается по сохранённым настройкам
  setInterval(pollSys, 2000);
  pollSys();
  if (current.values.cloudEnabled && cloudKey.has()) cloud.listCloudModels(current.values).then((r) => { if (r.ok) cloudModelNames = r.models; });
  require('./llamaserver').ensureServer(current.values).then((r) => { if (r && r.started === true) require('./strataslots').noteRestart(); }).catch(() => {});
  prewarm();
});

app.on('before-quit', () => {
  require('./llamaserver').stopServer();
  // гасим сайдкар голоса и снимаем глобальные клавиши
  try { voiceRuntime?.applySettings({ voiceEnabled: false }); } catch { /* выход: голос уже не важен */ }
});
app.on('window-all-closed', () => app.quit());
