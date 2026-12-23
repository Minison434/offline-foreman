'use strict';
// Сайдкар whisper-server: запуск с проверкой sha256 по manifest.json, гашение только по своему PID.
// Никаких pkill и поиска по имени. Гасим при выходе OfflineForeman. Только 127.0.0.1.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const childProcess = require('child_process');
const { findEngineFile, buildWav, transcribe: sttTranscribe, httpRequest } = require('./stt');
const { whisperPrompt } = require('./wake');

const ENGINE_EXE = 'whisper-server.exe';
const DEFAULT_MODEL = 'ggml-large-v3-turbo-q5_0.bin';
const DEFAULT_MANIFEST_FILE = path.join(__dirname, 'manifest.json');

// Та же папка, что в tools/voice-fetch.js.
function defaultDir() {
  if (process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'OfflineForeman', 'voice');
  return path.join(os.homedir(), '.local-ai-hub-voice');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('error', reject);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

// Свободный порт на 127.0.0.1: слушаем 0, берём номер, закрываем.
function defaultGetPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

// Гасим дерево по PID: на Windows taskkill /T синхронно (spawnSync), иначе обычный kill.
function makeKillTree({ platform, spawnSync }) {
  return function killTree(pid) {
    if (platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      return;
    }
    process.kill(pid);
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSidecar(opts = {}) {
  const dir = opts.dir || defaultDir();
  const model = opts.model || DEFAULT_MODEL;
  const manifest = typeof opts.manifest === 'string'
    ? JSON.parse(fs.readFileSync(opts.manifest, 'utf8'))
    : opts.manifest || JSON.parse(fs.readFileSync(DEFAULT_MANIFEST_FILE, 'utf8'));
  const wakeWords = opts.wakeWords;
  const spawn = opts.spawn || childProcess.spawn;
  const getPort = opts.getPort || defaultGetPort;
  const httpGet = opts.httpGet || httpRequest;
  const httpPost = opts.httpPost || httpRequest;
  const shaOf = opts.sha256File || sha256File;
  const startTimeoutMs = opts.startTimeoutMs ?? 60000;
  const threads = opts.threads ?? 8;
  const platform = opts.platform || process.platform;
  const spawnSync = opts.spawnSync || childProcess.spawnSync;
  const killTree = opts.killTree || makeKillTree({ platform, spawnSync });
  const processOn = opts.processOn || ((ev, fn) => process.once(ev, fn));

  const items = Array.isArray(manifest && manifest.items) ? manifest.items : [];
  let cur = null; // { child, pid, port, ready, exited } — текущий процесс
  let starting = null; // Promise идущего start
  let gen = 0; // растёт при stop: отменяет идущий start
  let hooked = false;

  function killStart(st) {
    if (st.child.exitCode == null && st.child.signalCode == null) {
      try {
        killTree(st.pid);
      } catch {
        /* уже нет процесса */
      }
    }
    if (cur === st) cur = null;
  }

  async function doStart(myGen) {
    const alive = () => {
      if (gen !== myGen) throw new Error('запуск отменён (stop)');
    };
    const exe = findEngineFile(dir, ENGINE_EXE);
    if (!exe) throw new Error(`whisper-server.exe не найден в ${path.join(dir, 'whisper')} (распакуй whisper-bin-x64.zip)`);
    const modelPath = path.join(dir, model);
    if (!fs.existsSync(modelPath)) throw new Error(`модель не найдена: ${modelPath}`);

    // Модель: sha256 и size из манифеста.
    const mItem = items.find((i) => i && i.name === model);
    if (!mItem || typeof mItem.sha256 !== 'string' || !mItem.sha256) {
      throw new Error(`sha256 модели ${model} не закреплён в манифесте, запуск отказан`);
    }
    if (typeof mItem.size === 'number' && fs.statSync(modelPath).size !== mItem.size) {
      throw new Error(`размер модели ${model} не совпал с манифестом, запуск отказан`);
    }
    const mSha = await shaOf(modelPath);
    alive();
    if (mSha !== mItem.sha256) throw new Error(`sha256 модели ${model} не совпал с манифестом, запуск отказан`);

    // Бинарь: закрепление в engine-item.files['whisper-server.exe'].
    const eItem = items.find((i) => i && i.kind === 'engine');
    const pins = eItem && eItem.files && typeof eItem.files === 'object' ? eItem.files : null;
    const want = pins ? pins[ENGINE_EXE] : null;
    if (typeof want !== 'string' || !want) {
      throw new Error('sha256 бинаря не закреплён в манифесте (whisper-server.exe), запуск отказан');
    }
    const eSha = await shaOf(exe);
    alive();
    if (eSha !== want) throw new Error('sha256 whisper-server.exe не совпал с манифестом, запуск отказан');

    // Остальные файлы движка из files (DLL): есть и совпадают по sha256, иначе не запускаем.
    for (const name of Object.keys(pins)) {
      if (name === ENGINE_EXE) continue;
      const pin = pins[name];
      const f = findEngineFile(dir, name);
      if (!f) throw new Error(`файл ${name} из манифеста не найден в ${path.join(dir, 'whisper')} (распакуй whisper-bin-x64.zip), запуск отказан`);
      if (typeof pin !== 'string' || !pin) throw new Error(`sha256 ${name} не закреплён в манифесте, запуск отказан`);
      const fSha = await shaOf(f);
      alive();
      if (fSha !== pin) throw new Error(`sha256 ${name} не совпал с манифестом, запуск отказан`);
    }

    const port = await getPort();
    alive();
    const child = spawn(exe, ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '-t', String(threads)], {
      windowsHide: true,
    });
    const st = { child, pid: child.pid, port, ready: false, exited: null };
    cur = st;
    child.on('exit', (code, signal) => {
      st.exited = { code, signal };
      if (cur === st) cur = null;
    });
    child.on('error', (e) => {
      st.exited = st.exited || { error: e };
      if (cur === st) cur = null;
    });

    // Опрос GET / каждые ~200 мс до готовности.
    const deadline = Date.now() + startTimeoutMs;
    for (;;) {
      if (st.exited) {
        const why = st.exited.error ? st.exited.error.message : `код ${st.exited.code}`;
        throw new Error(`whisper-server завершился до готовности (${why})`);
      }
      alive();
      try {
        await httpGet({ port, path: '/', method: 'GET', timeoutMs: 1000 });
        if (st.exited) continue;
        st.ready = true;
        return st;
      } catch {
        /* ещё не готов */
      }
      if (Date.now() >= deadline) {
        killStart(st);
        throw new Error(`таймаут запуска whisper-server (${startTimeoutMs} мс)`);
      }
      await sleep(200);
    }
  }

  function start() {
    if (cur && cur.ready) return Promise.resolve({ port: cur.port });
    if (starting) return starting;
    if (!hooked) {
      processOn('exit', () => stop());
      hooked = true;
    }
    starting = doStart(gen).then(
      (st) => ({ port: st.port }),
      (e) => {
        throw e;
      },
    ).finally(() => {
      starting = null;
    });
    return starting;
  }

  // Идемпотентно. Гасим только свой PID.
  function stop() {
    gen++;
    const st = cur;
    cur = null;
    if (st) killStart(st);
  }

  async function transcribe(input, o = {}) {
    if (!cur || !cur.ready) throw new Error('whisper-server не запущен');
    const isWav = Buffer.isBuffer(input) && input.length >= 4 && input.subarray(0, 4).toString('ascii') === 'RIFF';
    const wav = isWav ? input : buildWav(input);
    return sttTranscribe({
      port: cur.port,
      wav,
      prompt: whisperPrompt(wakeWords),
      language: o.language ?? 'ru',
      httpPost,
      timeoutMs: o.timeoutMs,
    });
  }

  function state() {
    if (cur && cur.ready) return { status: 'ready', port: cur.port, pid: cur.pid };
    if (starting) return { status: 'starting', port: null, pid: null };
    return { status: 'stopped', port: null, pid: null };
  }

  return { start, stop, transcribe, state };
}

module.exports = { createSidecar, defaultDir, sha256File };
