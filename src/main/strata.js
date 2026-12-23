// Starts Strata (the local llama.cpp server) before an agent run, when the agent model is a llama: model and the setting strataAutoStart is on.
// If the server already answers on /v1/models, nothing is started. Stop runs the strataStopCmd command.
// All side effects (http, spawn, sleep, clock, lock) are injectable through deps, so the tests run without a server.
const http = require('http');
const { spawn } = require('child_process');
const { isLlamaModel, llamaBase } = require('./llamacpp');
const { acquire } = require('./lock');

const POLL_MS = 2000;

/** Does a server answer GET [url] with a status below 500 within [timeoutMs]? */
function answersHttp(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => { res.resume(); resolve(res.statusCode < 500); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs a command line hidden and detached, without waiting for it. */
function runHidden(run, cmd) {
  const child = run(cmd, { shell: true, windowsHide: true, detached: true, stdio: 'ignore' });
  if (child && typeof child.on === 'function') child.on('error', () => {});
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

/**
 * getSettings() gives the current settings; lockFile is the graphics card lock (dataDir/gpu.lock).
 * ensure(onStatus) -> {ok, started, error?, detail?}; error is a code ('no-url', 'no-launch-cmd', 'start-failed', 'timeout'); stop() -> {ok, error?}.
 */
function createStrata({ getSettings, lockFile, deps = {} }) {
  const httpFn = deps.http || answersHttp;
  const run = deps.spawn || spawn;
  const sleep = deps.sleep || realSleep;
  const now = deps.now || (() => Date.now());
  const lock = deps.acquire || acquire;
  let pending = null; // one start at a time: parallel ensure calls share this promise

  /** True when the agent model is a llama: model and auto start is on. */
  function needed(settings) {
    return Boolean(settings.strataAutoStart) && isLlamaModel(settings.agentModel);
  }

  function modelsUrl(settings) {
    return `${llamaBase(settings.llamaServerUrl)}/models`;
  }

  // error codes of a failed start (the window shows its own text for each, see strata.err.* in i18n.js):
  // 'no-url' - the llama.cpp server address is empty or not valid; 'start-failed' - the launch command could not be run;
  // 'timeout' - the server did not answer within strataStartTimeoutSec. detail is the English reason for the log.
  async function start(onStatus) {
    const settings = getSettings();
    let url;
    try { url = modelsUrl(settings); } catch (e) { return { ok: false, started: false, error: 'no-url', detail: e.message }; }
    if (await httpFn(url, 1500)) return { ok: true, started: false };

    if (!String(settings.strataLaunchCmd || '').trim()) {
      return { ok: false, started: false, error: 'no-launch-cmd', detail: `no answer from ${url}: start the model server yourself or set "Command that starts Strata" in Settings` };
    }

    const release = await lock(lockFile, { purpose: 'strata start', ttlMin: 30 });
    try {
      try {
        runHidden(run, settings.strataLaunchCmd);
      } catch (e) {
        return { ok: false, started: false, error: 'start-failed', detail: e.message };
      }
      onStatus({ key: 'strata-starting' });
      const timeoutMs = settings.strataStartTimeoutSec * 1000;
      const started = now();
      for (;;) {
        if (await httpFn(url, 1500)) {
          onStatus({ key: 'strata-ready' });
          return { ok: true, started: true };
        }
        if (now() - started >= timeoutMs) return { ok: false, started: true, error: 'timeout', detail: `no answer from ${url} within ${settings.strataStartTimeoutSec} s` };
        await sleep(POLL_MS);
      }
    } finally {
      release();
    }
  }

  // opts.force: start even when the agent model is not llama: or auto start is off (used by the Models tab start button)
  async function ensure(onStatus = () => {}, opts = {}) {
    const settings = getSettings();
    if (!(opts.force === true) && !needed(settings)) return { ok: true, started: false };
    if (pending) return pending;
    pending = start(onStatus).finally(() => { pending = null; });
    return pending;
  }

  async function stop() {
    const cmd = String(getSettings().strataStopCmd || '').trim();
    if (!cmd) return { ok: false, error: 'no-stop-cmd' };
    runHidden(run, cmd);
    return { ok: true };
  }

  return { needed, ensure, stop };
}

module.exports = { createStrata, answersHttp };
