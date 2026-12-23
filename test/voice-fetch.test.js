'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { sha256File, verifyFile, fetchAll, checkUrl, checkName, ALLOWED_HOSTS, DEFAULT_MANIFEST } = require('../tools/voice-fetch');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function withTmp(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vfetch-'));
  try {
    return await fn(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function item(over = {}) {
  return {
    name: 't.bin',
    file: 't.bin',
    url: 'https://github.com/o/r/releases/download/v1/t.bin',
    size: null,
    sha256: '',
    license: 'MIT',
    source: '',
    kind: 'model',
    note: '',
    ...over,
  };
}

test('sha256File совпадает с crypto', () => withTmp(async (base) => {
  const f = path.join(base, 'a.bin');
  fs.writeFileSync(f, 'hello');
  assert.strictEqual(await sha256File(f), sha('hello'));
}));

test('sha256 не совпал: файл удалён, ошибка', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  const it = item({ sha256: sha('good') });
  let calls = 0;
  const download = async (url, dest) => { calls++; fs.writeFileSync(dest, 'evil'); };
  await assert.rejects(fetchAll({ manifest: { items: [it] }, dir, download }), /sha256/);
  assert.strictEqual(calls, 1);
  assert.strictEqual(fs.existsSync(path.join(dir, 't.bin')), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 't.bin.part')), false);
}));

test('верный sha256: ok, файл на месте', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  const it = item({ sha256: sha('good') });
  const download = async (url, dest) => { fs.writeFileSync(dest, 'good'); };
  const res = await fetchAll({ manifest: { items: [it] }, dir, download });
  assert.deepStrictEqual(res, [{ name: 't.bin', status: 'ok' }]);
  assert.strictEqual(fs.readFileSync(path.join(dir, 't.bin'), 'utf8'), 'good');
}));

test('пустой sha256 без --pin: .unpinned, основного файла нет, манифест не записан', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  const mPath = path.join(base, 'manifest.json');
  const it = item();
  const manifest = { items: [it] };
  const download = async (url, dest) => { fs.writeFileSync(dest, 'data'); };
  const res = await fetchAll({ manifest, manifestPath: mPath, dir, download });
  assert.strictEqual(res[0].status, 'unpinned');
  assert.strictEqual(fs.existsSync(path.join(dir, 't.bin')), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 't.bin.unpinned')), true);
  assert.strictEqual(fs.existsSync(mPath), false);
  assert.strictEqual(it.sha256, '');
}));

test('с --pin: файл переименован, в манифест записаны sha256 и size', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  const mPath = path.join(base, 'manifest.json');
  const it = item();
  const manifest = { items: [it] };
  const download = async (url, dest) => { fs.writeFileSync(dest, 'data'); };
  const res = await fetchAll({ manifest, manifestPath: mPath, dir, pin: true, download });
  assert.strictEqual(res[0].status, 'ok');
  assert.strictEqual(fs.existsSync(path.join(dir, 't.bin')), true);
  const saved = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  assert.strictEqual(saved.items[0].sha256, sha('data'));
  assert.strictEqual(saved.items[0].size, 4);
}));

test('уже лежащий верный файл не качается заново', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 't.bin'), 'good');
  const it = item({ sha256: sha('good') });
  let calls = 0;
  const download = async () => { calls++; };
  const res = await fetchAll({ manifest: { items: [it] }, dir, download });
  assert.strictEqual(calls, 0);
  assert.strictEqual(res[0].status, 'ok');
}));

test('verifyFile: size не совпал — ошибка', () => withTmp(async (base) => {
  const f = path.join(base, 'a.bin');
  fs.writeFileSync(f, 'abc');
  const v = await verifyFile(f, item({ size: 10, sha256: sha('abc') }));
  assert.strictEqual(v.ok, false);
}));

test('небезопасное имя файла — отказ, download не вызван', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  let calls = 0;
  const download = async () => { calls++; };
  for (const bad of ['../evil.bin', 'sub/x.bin', 'a\\b.bin', '..']) {
    const it = item({ file: bad });
    await assert.rejects(fetchAll({ manifest: { items: [it] }, dir, download }), /небезопасное имя/);
  }
  assert.strictEqual(calls, 0);
  assert.throws(() => checkName({ file: '../x' }), /небезопасное/);
}));

test('чужой хост и http — отказ, download не вызван', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  let calls = 0;
  const download = async () => { calls++; };
  const evil = item({ url: 'https://evil.example.com/x.bin' });
  await assert.rejects(fetchAll({ manifest: { items: [evil] }, dir, download }), /белом списке/);
  const plain = item({ url: 'http://github.com/o/r/t.bin' });
  await assert.rejects(fetchAll({ manifest: { items: [plain] }, dir, download }), /только https/);
  assert.strictEqual(calls, 0);
  assert.throws(() => checkUrl('https://github.com.evil.example/x'), /белом списке/);
  assert.doesNotThrow(() => checkUrl('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/x.bin'));
}));

test('kind separate пропускается, download не вызван', () => withTmp(async (base) => {
  const dir = path.join(base, 'voice');
  let calls = 0;
  const download = async () => { calls++; };
  const it = item({ kind: 'separate', url: '', file: '' });
  const res = await fetchAll({ manifest: { items: [it] }, dir, download });
  assert.deepStrictEqual(res, [{ name: 't.bin', status: 'separate' }]);
  assert.strictEqual(calls, 0);
}));

test('manifest.json валиден: не separate — https url, basename-файл, sha256 строка', () => {
  const m = JSON.parse(fs.readFileSync(DEFAULT_MANIFEST, 'utf8'));
  assert.strictEqual(m.version, 1);
  assert.ok(Array.isArray(m.items) && m.items.length > 0);
  for (const it of m.items) {
    assert.strictEqual(typeof it.sha256, 'string');
    if (it.kind === 'separate') continue;
    assert.ok(['engine', 'model'].includes(it.kind));
    const u = checkUrl(it.url);
    assert.ok(ALLOWED_HOSTS.has(u.hostname));
    assert.doesNotThrow(() => checkName(it));
    assert.strictEqual(it.file, path.basename(it.file));
  }
});
