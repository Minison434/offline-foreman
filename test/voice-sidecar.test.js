'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createSidecar } = require('../src/main/voice/sidecar');
const { buildWav } = require('../src/main/voice/stt');

const MODEL = 'ggml-small-q5_1.bin';
const WORDS = [{ canon: 'марвин', variants: [] }];

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function withTmp(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
  try {
    return await fn(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// Фейковая папка голоса: модель и whisper-server.exe, манифест с их настоящими sha256.
function setup(base, { pinExe = true } = {}) {
  const dir = path.join(base, 'voice');
  const modelBytes = Buffer.from('model-bytes');
  const exeBytes = Buffer.from('exe-bytes');
  fs.mkdirSync(path.join(dir, 'whisper'), { recursive: true });
  fs.writeFileSync(path.join(dir, MODEL), modelBytes);
  fs.writeFileSync(path.join(dir, 'whisper', 'whisper-server.exe'), exeBytes);
  const manifest = {
    version: 1,
    items: [
      { name: MODEL, file: MODEL, kind: 'model', size: modelBytes.length, sha256: sha(modelBytes) },
      {
        name: 'whisper-bin-x64.zip',
        file: 'whisper-bin-x64.zip',
        kind: 'engine',
        sha256: 'x',
        files: pinExe ? { 'whisper-server.exe': sha(exeBytes) } : undefined,
      },
    ],
  };
  return { dir, manifest };
}

// Фейковый spawn: EventEmitter с pid. exitBeforeReady — процесс умирает сразу после запуска.
function fakeSpawn({ exitBeforeReady = false } = {}) {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    const c = new EventEmitter();
    c.pid = 1000 + children.length;
    c.exitCode = null;
    c.signalCode = null;
    calls.push({ cmd, args, opts });
    children.push(c);
    if (exitBeforeReady) {
      setImmediate(() => {
        c.exitCode = 1;
        c.emit('exit', 1, null);
      });
    }
    return c;
  };
  return { spawn, calls, children };
}

const ready = async () => ({ status: 200, text: '' });
const notReady = async () => {
  throw new Error('ECONNREFUSED');
};
const noop = () => {};

function common(dir, manifest, extra = {}) {
  return {
    dir,
    model: MODEL,
    manifest,
    wakeWords: WORDS,
    getPort: async () => 45555,
    httpGet: ready,
    killTree: noop,
    processOn: noop,
    startTimeoutMs: 2000,
    sha256File: async (file) => sha(fs.readFileSync(file)),
    ...extra,
  };
}

test('start: успешный запуск, аргументы spawn на 127.0.0.1, повторный start — тот же порт', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn }));
    const r = await sc.start();
    assert.strictEqual(r.port, 45555);
    assert.strictEqual(sp.calls.length, 1);
    const { cmd, args, opts } = sp.calls[0];
    assert.ok(cmd.endsWith('whisper-server.exe'));
    assert.strictEqual(args[args.indexOf('--host') + 1], '127.0.0.1');
    assert.strictEqual(args[args.indexOf('--port') + 1], '45555');
    assert.strictEqual(args[args.indexOf('-m') + 1], path.join(dir, MODEL));
    assert.strictEqual(args[args.indexOf('-t') + 1], '8');
    assert.strictEqual(opts.windowsHide, true);
    assert.deepStrictEqual(sc.state(), { status: 'ready', port: 45555, pid: 1000 });
    assert.strictEqual((await sc.start()).port, 45555);
    assert.strictEqual(sp.calls.length, 1, 'второй spawn не нужен');
    sc.stop();
  });
});

test('start: sha256 модели не совпал — reject, процесс не запущен', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    manifest.items[0].sha256 = 'f'.repeat(64);
    const sp = fakeSpawn();
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn }));
    await assert.rejects(sc.start(), /sha256 модели .* не совпал/);
    assert.strictEqual(sp.calls.length, 0);
    assert.strictEqual(sc.state().status, 'stopped');
  });
});

test('start: sha256 бинаря не совпал — reject, процесс не запущен', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    manifest.items[1].files['whisper-server.exe'] = 'e'.repeat(64);
    const sp = fakeSpawn();
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn }));
    await assert.rejects(sc.start(), /sha256 whisper-server\.exe не совпал/);
    assert.strictEqual(sp.calls.length, 0);
  });
});

test('start: sha256 бинаря не закреплён в манифесте — отказ', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b, { pinExe: false });
    const sp = fakeSpawn();
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn }));
    await assert.rejects(sc.start(), /sha256 бинаря не закреплён/);
    assert.strictEqual(sp.calls.length, 0);
  });
});

test('start: таймаут — процесс убит по своему pid, reject', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const kills = [];
    const sc = createSidecar(
      common(dir, manifest, {
        spawn: sp.spawn,
        httpGet: notReady,
        killTree: (pid) => kills.push(pid),
        startTimeoutMs: 300,
      }),
    );
    await assert.rejects(sc.start(), /таймаут запуска/);
    assert.deepStrictEqual(kills, [sp.children[0].pid]);
    assert.strictEqual(sc.state().status, 'stopped');
  });
});

test('start: процесс вышел до готовности — reject, убивать нечего', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn({ exitBeforeReady: true });
    const kills = [];
    const sc = createSidecar(
      common(dir, manifest, { spawn: sp.spawn, httpGet: notReady, killTree: (pid) => kills.push(pid) }),
    );
    await assert.rejects(sc.start(), /завершился до готовности/);
    assert.deepStrictEqual(kills, []);
    assert.strictEqual(sc.state().status, 'stopped');
  });
});

test('stop: killTree по своему pid, идемпотентно', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const kills = [];
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn, killTree: (pid) => kills.push(pid) }));
    await sc.start();
    sc.stop();
    assert.deepStrictEqual(kills, [sp.children[0].pid]);
    assert.strictEqual(sc.state().status, 'stopped');
    sc.stop();
    assert.strictEqual(kills.length, 1, 'повторный stop ничего не убивает');
  });
});

test('гашение при exit OfflineForeman: зарегистрировано через processOn и гасит процесс', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const kills = [];
    const hooks = {};
    const sc = createSidecar(
      common(dir, manifest, {
        spawn: sp.spawn,
        killTree: (pid) => kills.push(pid),
        processOn: (ev, fn) => {
          hooks[ev] = fn;
        },
      }),
    );
    await sc.start();
    assert.strictEqual(typeof hooks.exit, 'function');
    hooks.exit();
    assert.deepStrictEqual(kills, [sp.children[0].pid]);
    assert.strictEqual(sc.state().status, 'stopped');
  });
});

test('transcribe: prompt из wakeWords в теле, WAV собран из PCM', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const posts = [];
    const httpPost = async (o) => {
      posts.push(o);
      return { status: 200, text: '{"text":" Марвин, открой блокнот "}' };
    };
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn, httpPost }));
    await sc.start();
    const pcm = new Int16Array([0, 100, -100]);
    const text = await sc.transcribe(pcm, { language: 'ru' });
    assert.strictEqual(text, 'Марвин, открой блокнот');
    const p = posts[0];
    assert.strictEqual(p.port, 45555);
    assert.strictEqual(p.path, '/inference');
    assert.ok(p.body.toString('utf8').includes('name="prompt"\r\n\r\nМарвин, открой, '), 'слово активации + словарь команд');
    assert.ok(p.body.includes(Buffer.from(pcm.buffer)), 'PCM попал в WAV');
    assert.ok(p.body.includes(Buffer.from('WAVE')));
    sc.stop();
  });
});

test('transcribe: готовый WAV (Buffer с RIFF) уходит как есть', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const posts = [];
    const sc = createSidecar(
      common(dir, manifest, {
        spawn: sp.spawn,
        httpPost: async (o) => {
          posts.push(o);
          return { status: 200, text: '{"text":"ok"}' };
        },
      }),
    );
    await sc.start();
    const wav = buildWav(new Int16Array([7, 8]));
    assert.strictEqual(await sc.transcribe(wav), 'ok');
    assert.ok(posts[0].body.includes(wav));
    sc.stop();
  });
});

test('transcribe: не запущен — ошибка', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sc = createSidecar(common(dir, manifest, { spawn: fakeSpawn().spawn }));
    await assert.rejects(sc.transcribe(new Int16Array(2)), /не запущен/);
  });
});

// Подмена spawnSync для taskkill: пишет вызовы синхронно.
function fakeSpawnSync() {
  const calls = [];
  const spawnSync = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { status: 0 };
  };
  return { spawnSync, calls };
}

// Кладёт DLL в whisper/ и закрепляет её sha256 в files манифеста движка.
function addDll(dir, manifest, name, bytes, pinSha) {
  fs.writeFileSync(path.join(dir, 'whisper', name), bytes);
  manifest.items[1].files[name] = pinSha ?? sha(bytes);
}

test('win32: stop() синхронно зовёт taskkill /PID /T /F через spawnSync по своему pid', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const ss = fakeSpawnSync();
    const sc = createSidecar(
      common(dir, manifest, { spawn: sp.spawn, killTree: undefined, platform: 'win32', spawnSync: ss.spawnSync }),
    );
    await sc.start();
    sc.stop();
    assert.strictEqual(ss.calls.length, 1, 'taskkill вызван до возврата из stop()');
    assert.strictEqual(ss.calls[0].cmd, 'taskkill');
    assert.deepStrictEqual(ss.calls[0].args, ['/PID', String(sp.children[0].pid), '/T', '/F']);
    assert.strictEqual(ss.calls[0].opts.windowsHide, true);
    sc.stop();
    assert.strictEqual(ss.calls.length, 1, 'повторный stop ничего не убивает');
  });
});

test('win32: при exit OfflineForeman гасим тем же sync taskkill', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    const sp = fakeSpawn();
    const ss = fakeSpawnSync();
    const hooks = {};
    const sc = createSidecar(
      common(dir, manifest, {
        spawn: sp.spawn,
        killTree: undefined,
        platform: 'win32',
        spawnSync: ss.spawnSync,
        processOn: (ev, fn) => {
          hooks[ev] = fn;
        },
      }),
    );
    await sc.start();
    hooks.exit();
    assert.strictEqual(ss.calls.length, 1);
    assert.deepStrictEqual(ss.calls[0].args, ['/PID', String(sp.children[0].pid), '/T', '/F']);
    assert.strictEqual(sc.state().status, 'stopped');
  });
});

test('engine DLL: sha256 не совпал — reject с именем файла, процесс не запущен', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    addDll(dir, manifest, 'ggml-base.dll', Buffer.from('dll-bytes'), 'd'.repeat(64));
    const sp = fakeSpawn();
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn }));
    await assert.rejects(sc.start(), /sha256 ggml-base\.dll не совпал/);
    assert.strictEqual(sp.calls.length, 0);
    assert.strictEqual(sc.state().status, 'stopped');
  });
});

test('engine DLL: файл из files отсутствует — reject с именем файла, процесс не запущен', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    manifest.items[1].files['ggml-cpu.dll'] = 'c'.repeat(64);
    const sp = fakeSpawn();
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn }));
    await assert.rejects(sc.start(), /ggml-cpu\.dll из манифеста не найден/);
    assert.strictEqual(sp.calls.length, 0);
  });
});

test('engine DLL: все файлы совпали — запуск успешен', () => {
  return withTmp(async (b) => {
    const { dir, manifest } = setup(b);
    addDll(dir, manifest, 'ggml-base.dll', Buffer.from('dll-bytes'));
    const sp = fakeSpawn();
    const sc = createSidecar(common(dir, manifest, { spawn: sp.spawn }));
    const r = await sc.start();
    assert.strictEqual(r.port, 45555);
    assert.strictEqual(sp.calls.length, 1);
    sc.stop();
  });
});
