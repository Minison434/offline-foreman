'use strict';
// Загрузка бинарей и моделей голоса по manifest.json. Качаем в <file>.part, сверяем sha256/size.
// CLI: node tools/voice-fetch.js [--dir P] [--manifest P] [--pin] [--only NAME]

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_MANIFEST = path.join(__dirname, '..', 'src', 'main', 'voice', 'manifest.json');
// Только эти хосты. Точное совпадение имени, без поддоменов по маске.
const ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'huggingface.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.hf.co',
  'cas-bridge.xethub.hf.co',
  'us.aws.cdn.hf.co', // HF CDN redirect
  'eu.aws.cdn.hf.co',
  'cdn-lfs-eu-1.hf.co',
]);
const MAX_REDIRECTS = 5;

function defaultDir() {
  if (process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'OfflineForeman', 'voice');
  return path.join(os.homedir(), '.local-ai-hub-voice');
}

/** sha256 файла потоком. */
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('error', reject);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/** Проверка url: только https и хост из белого списка. Бросает при отказе. */
function checkUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`плохой url: ${url}`);
  }
  if (u.protocol !== 'https:') throw new Error(`только https: ${url}`);
  if (!ALLOWED_HOSTS.has(u.hostname)) throw new Error(`хост не в белом списке: ${u.hostname}`);
  return u;
}

/** Имя файла — только basename, без путей и «..». Бросает при отказе. */
function checkName(item) {
  const f = item.file;
  if (typeof f !== 'string' || !f || f !== path.basename(f) || f.includes('..') || f.includes('/') || f.includes('\\')) {
    throw new Error(`небезопасное имя файла: ${f}`);
  }
  return f;
}

/**
 * Сверка файла с манифестом.
 * Возвращает {ok, sha256, size, pinned?, unpinned?, reason?}.
 * sha256 пустой: без pin — unpinned (ok false); с pin — ok true, pinned true (записать в манифест).
 */
async function verifyFile(filePath, item, { pin = false } = {}) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return { ok: false, reason: 'файла нет' };
  }
  const size = st.size;
  const sha256 = await sha256File(filePath);
  const wantSha = typeof item.sha256 === 'string' ? item.sha256 : '';
  const wantSize = typeof item.size === 'number' ? item.size : null;
  if (wantSize !== null && size !== wantSize) {
    return { ok: false, sha256, size, reason: `size ${size} не совпал с ${wantSize}` };
  }
  if (wantSha) {
    if (sha256 !== wantSha) return { ok: false, sha256, size, reason: `sha256 ${sha256} не совпал с ${wantSha}` };
    return { ok: true, sha256, size };
  }
  if (pin) return { ok: true, sha256, size, pinned: true };
  return { ok: false, sha256, size, unpinned: true, reason: 'sha256 не закреплён, нужен --pin' };
}

/** Загрузка url в destTmp по https, с редиректами (каждый хост проверяется). */
function downloadHttps(url, destTmp, hops = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = checkUrl(url);
    } catch (e) {
      return reject(e);
    }
    https
      .get(u, (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          if (hops >= MAX_REDIRECTS) return reject(new Error('слишком много редиректов'));
          const next = new URL(res.headers.location, u).toString();
          return downloadHttps(next, destTmp, hops + 1).then(resolve, reject);
        }
        if (code !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${code}`));
        }
        const out = fs.createWriteStream(destTmp);
        res.on('error', reject);
        out.on('error', reject);
        out.on('finish', () => resolve());
        res.pipe(out);
      })
      .on('error', reject);
  });
}

function pinItem(item, v) {
  item.sha256 = v.sha256;
  item.size = v.size;
}

/**
 * Скачивает все items (кроме kind separate) в dir.
 * Возвращает [{name, status: 'ok'|'unpinned'|'separate'}]. Ошибки (хэш, хост, имя) — throw.
 * manifestPath нужен, чтобы записать закреплённые size/sha256 при pin.
 */
async function fetchAll({
  manifest,
  manifestPath = null,
  dir,
  pin = false,
  only = null,
  download = downloadHttps,
  log = () => {},
} = {}) {
  if (!manifest || !Array.isArray(manifest.items)) throw new Error('в манифесте нет items');
  if (!dir) throw new Error('нужен dir');
  fs.mkdirSync(dir, { recursive: true });
  const results = [];
  let changed = false;

  for (const item of manifest.items) {
    if (only && item.name !== only) continue;
    if (item.kind === 'separate') {
      log(`${item.name}: отдельно (${item.note || ''})`);
      results.push({ name: item.name, status: 'separate' });
      continue;
    }
    const file = checkName(item);
    checkUrl(item.url);
    const dest = path.join(dir, file);
    const unp = dest + '.unpinned';
    const tmp = dest + '.part';

    if (fs.existsSync(dest)) {
      const v = await verifyFile(dest, item, { pin });
      if (v.ok) {
        if (v.pinned) {
          pinItem(item, v);
          changed = true;
          log(`${item.name}: закреплён sha256=${v.sha256} size=${v.size}`);
        } else {
          log(`${item.name}: уже есть, сверка ок`);
        }
        results.push({ name: item.name, status: 'ok' });
        continue;
      }
      if (v.unpinned) {
        log(`${item.name}: sha256=${v.sha256} size=${v.size}. ${v.reason}`);
        results.push({ name: item.name, status: 'unpinned' });
        continue;
      }
      // Лежит битый файл — удаляем и качаем заново.
      log(`${item.name}: битый файл (${v.reason}), качаю заново`);
      fs.rmSync(dest, { force: true });
    }

    // С --pin можно взять уже скачанный без закрепления файл.
    const reuse = pin && fs.existsSync(unp);
    let src = tmp;
    if (reuse) {
      src = unp;
    } else {
      fs.rmSync(tmp, { force: true });
      log(`${item.name}: качаю`);
      try {
        await download(item.url, tmp);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
    }

    const v = await verifyFile(src, item, { pin });
    if (v.unpinned) {
      if (src === tmp) fs.renameSync(tmp, unp);
      log(`${item.name}: sha256=${v.sha256} size=${v.size}. Файл: ${unp}. Проверь и запусти с --pin`);
      results.push({ name: item.name, status: 'unpinned' });
      continue;
    }
    if (!v.ok) {
      fs.rmSync(src, { force: true });
      throw new Error(`${item.name}: ${v.reason}`);
    }
    fs.renameSync(src, dest);
    if (v.pinned) {
      pinItem(item, v);
      changed = true;
      log(`${item.name}: закреплён sha256=${v.sha256} size=${v.size}`);
    } else {
      log(`${item.name}: ок`);
    }
    results.push({ name: item.name, status: 'ok' });
  }

  if (changed && manifestPath) {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
  return results;
}

function parseArgs(argv) {
  const o = { dir: null, manifest: DEFAULT_MANIFEST, pin: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') o.dir = argv[++i];
    else if (a === '--manifest') o.manifest = argv[++i];
    else if (a === '--only') o.only = argv[++i];
    else if (a === '--pin') o.pin = true;
    else throw new Error(`неизвестный аргумент: ${a}`);
  }
  if (!o.dir) o.dir = defaultDir();
  return o;
}

async function main(argv) {
  const o = parseArgs(argv);
  const manifest = JSON.parse(fs.readFileSync(o.manifest, 'utf8'));
  const results = await fetchAll({
    manifest,
    manifestPath: o.manifest,
    dir: o.dir,
    pin: o.pin,
    only: o.only,
    log: console.log,
  });
  const unpinned = results.filter((r) => r.status === 'unpinned');
  if (unpinned.length) {
    console.log(`не закреплены: ${unpinned.map((r) => r.name).join(', ')} (запусти с --pin)`);
    return 2;
  }
  return 0;
}

module.exports = {
  sha256File,
  verifyFile,
  fetchAll,
  downloadHttps,
  checkUrl,
  checkName,
  parseArgs,
  defaultDir,
  ALLOWED_HOSTS,
  DEFAULT_MANIFEST,
};

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(`ошибка: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
