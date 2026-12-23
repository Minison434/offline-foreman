// Рисует каждый html из cases.js в tools/visionbench/images/<имя>.png через chrome-headless-shell.
// Запуск: nice -n 15 node tools/visionbench/make-images.js
// Путь к браузеру: env CHROME_BIN, иначе самый новый ~/.cache/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CASES = require('./cases.js');
const OUT_DIR = path.join(__dirname, 'images');

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (!fs.existsSync(base)) throw new Error('нет ~/.cache/ms-playwright, задай CHROME_BIN');
  const dirs = fs.readdirSync(base)
    .filter((d) => d.startsWith('chromium_headless_shell-'))
    .map((d) => ({ d, t: fs.statSync(path.join(base, d)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { d } of dirs) {
    const sub = fs.readdirSync(path.join(base, d)).map((x) => path.join(base, d, x));
    for (const s of sub) {
      const bin = path.join(s, 'chrome-headless-shell');
      if (fs.existsSync(bin)) return bin;
    }
  }
  throw new Error('chrome-headless-shell не найден, задай CHROME_BIN');
}

function renderOne(chrome, htmlText, width, height, outFile, tmpDir, tag) {
  const htmlPath = path.join(tmpDir, `${tag}.html`);
  fs.writeFileSync(htmlPath, htmlText, 'utf8');
  const args = [
    '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--force-device-scale-factor=1', `--window-size=${width},${height}`,
    `--screenshot=${outFile}`, `file://${htmlPath}`,
  ];
  const r = spawnSync('nice', ['-n', '15', chrome, ...args], { encoding: 'utf8', timeout: 120000 });
  if (r.error) throw r.error;
  if (r.status !== 0 || !fs.existsSync(outFile)) {
    throw new Error(`${tag}: chrome exit ${r.status}: ${(r.stderr || '').slice(0, 400)}`);
  }
  return outFile;
}

function main() {
  const chrome = findChrome();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'visionbench-'));
  try {
    for (const c of CASES) {
      c.images.forEach((name, i) => {
        const out = path.join(OUT_DIR, name);
        renderOne(chrome, c.html[i], c.width, c.height, out, tmpDir, `${c.id}-${i}`);
        console.log(`ok ${name} ${c.width}x${c.height}`);
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { findChrome, renderOne };
