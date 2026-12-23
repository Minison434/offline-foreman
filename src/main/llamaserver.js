// Starts the local model server (for example Strata) when OfflineForeman opens, if the setting llamaServerCommand names a program.
// Nothing happens when the command is empty, when llamaServerUrl is empty, or when the server already answers.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { llamaBase } = require('./llamacpp');

let child = null;

function answers(base, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(`${base}/models`, { timeout: timeoutMs }, (res) => { res.resume(); resolve(res.statusCode < 500); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/** Starts the server if needed. Returns {started, reason}. deps.spawn / deps.answers are for tests. */
async function ensureServer(settings, deps = {}) {
  const cmd = path.win32.normalize(String(settings.llamaServerCommand || '').trim()); // cmd.exe needs backslashes
  if (cmd === '.') return { started: false, reason: 'no command set' };
  if (!cmd) return { started: false, reason: 'no command set' };
  let base;
  try { base = llamaBase(settings.llamaServerUrl); } catch (e) { return { started: false, reason: e.message }; }
  if (!/\.(bat|cmd|exe)$/i.test(cmd)) return { started: false, reason: 'the command must be a .bat, .cmd or .exe file' };
  if (!(deps.exists || fs.existsSync)(cmd)) return { started: false, reason: 'the command file does not exist' };
  if (child) return { started: false, reason: 'already started by OfflineForeman' };
  if (await (deps.answers || answers)(base)) return { started: false, reason: 'the server already answers' };
  const run = deps.spawn || spawn;
  const isExe = /\.exe$/i.test(cmd);
  child = run(isExe ? cmd : 'cmd.exe', isExe ? [] : ['/c', cmd], { cwd: path.win32.dirname(cmd), stdio: 'ignore', windowsHide: true, detached: false });
  child.on('exit', () => { child = null; });
  child.on('error', () => { child = null; });
  return { started: true, reason: 'started' };
}

/** Stops the server that OfflineForeman started (whole process tree); a server started by hand is left alone. */
function stopServer() {
  if (!child) return false;
  try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* already gone */ }
  child = null;
  return true;
}

module.exports = { ensureServer, stopServer, answers };
