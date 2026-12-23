const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPlan, pcmToWav, createSamples, COMMANDS, SAMPLE_RATE } = require('../src/main/voice/samples');
const { createMatcher } = require('../src/main/quick/match');
const WAKE = require('../src/main/voice/wake-words.json');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vsamples-'));
}
// PCM int16 LE нужной длины (в секундах) — нули.
function pcm(seconds) {
  return Buffer.alloc(Math.round(seconds * SAMPLE_RATE) * 2);
}
function withTmp(fn) {
  const base = tmp();
  const dir = path.join(base, 'voice-samples');
  try {
    return fn(dir);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('без согласия save бросает и dir не создаётся', () => withTmp((dir) => {
  const s = createSamples({ dir });
  assert.throws(() => s.save('cmd-01', pcm(1)), /no consent/);
  assert.strictEqual(fs.existsSync(dir), false);
}));

test('без согласия isOn = false по умолчанию', () => withTmp((dir) => {
  assert.strictEqual(createSamples({ dir }).isOn(), false);
}));

test('grantConsent включает, revokeConsent выключает', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  assert.strictEqual(s.isOn(), true);
  s.revokeConsent();
  assert.strictEqual(s.isOn(), false);
}));

test('revokeConsent блокирует save, файлы остаются', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-01', pcm(1));
  s.revokeConsent();
  assert.throws(() => s.save('cmd-02', pcm(1)), /no consent/);
  assert.ok(fs.existsSync(path.join(dir, 'cmd-01.wav')));
  assert.strictEqual(s.count().done, 1);
}));

test('с согласием save пишет <id>.wav и возвращает id и bytes', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  const data = pcm(1);
  const r = s.save('cmd-01', data);
  assert.strictEqual(r.id, 'cmd-01');
  const file = fs.readFileSync(path.join(dir, 'cmd-01.wav'));
  assert.strictEqual(r.bytes, file.length);
  assert.strictEqual(file.length, 44 + data.length);
}));

test('WAV-заголовок: RIFF/WAVE, PCM, моно, 16000 Гц, 16 бит', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-02', pcm(0.5));
  const w = fs.readFileSync(path.join(dir, 'cmd-02.wav'));
  assert.strictEqual(w.toString('ascii', 0, 4), 'RIFF');
  assert.strictEqual(w.toString('ascii', 8, 12), 'WAVE');
  assert.strictEqual(w.toString('ascii', 12, 16), 'fmt ');
  assert.strictEqual(w.readUInt16LE(20), 1);
  assert.strictEqual(w.readUInt16LE(22), 1);
  assert.strictEqual(w.readUInt32LE(24), 16000);
  assert.strictEqual(w.readUInt32LE(28), 32000);
  assert.strictEqual(w.readUInt16LE(32), 2);
  assert.strictEqual(w.readUInt16LE(34), 16);
  assert.strictEqual(w.toString('ascii', 36, 40), 'data');
  assert.strictEqual(w.readUInt32LE(40), 16000);
  assert.strictEqual(w.readUInt32LE(4), 36 + 16000);
}));

test('pcmToWav: размер = 44 + данные, заголовок на 44 байта', () => {
  const data = Buffer.alloc(100);
  const w = pcmToWav(data);
  assert.strictEqual(w.length, 144);
  assert.strictEqual(w.readUInt32LE(40), 100);
  assert.strictEqual(w.readUInt32LE(24), 16000);
});

test('pcmToWav принимает Int16Array и другую частоту', () => {
  const arr = new Int16Array([1, -1, 300, -300]);
  const w = pcmToWav(arr, 22050);
  assert.strictEqual(w.length, 44 + 8);
  assert.strictEqual(w.readUInt32LE(24), 22050);
  assert.strictEqual(w.readInt16LE(44), 1);
  assert.strictEqual(w.readInt16LE(50), -300);
});

test('неизвестный id отвергается и ничего не пишет', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  assert.throws(() => s.save('evil-01', pcm(1)), /unknown/);
  assert.strictEqual(fs.existsSync(dir), false);
}));

test('путь вида ../x отвергается', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  assert.throws(() => s.save('../x', pcm(1)), /unknown/);
  assert.throws(() => s.save('../../etc/passwd', pcm(1)), /unknown/);
  assert.throws(() => s.save('cmd-01/../../x', pcm(1)), /unknown/);
  assert.throws(() => s.save('', pcm(1)), /unknown/);
  assert.throws(() => s.save(undefined, pcm(1)), /unknown/);
  assert.strictEqual(fs.existsSync(path.join(dir, '..', 'x.wav')), false);
}));

test('лимит длины: короткий пункт — больше 15 с отвергается', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  assert.throws(() => s.save('cmd-01', pcm(16)), /too long/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'cmd-01.wav')), false);
  s.save('cmd-01', pcm(15));
  assert.ok(fs.existsSync(path.join(dir, 'cmd-01.wav')));
}));

test('лимит длины: фон до 30 минут принимается, больше — нет', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  assert.throws(() => s.save('bg-01', pcm(30 * 60 + 1)), /too long/);
  s.save('bg-01', Buffer.alloc(0));
  assert.ok(fs.existsSync(path.join(dir, 'bg-01.wav')));
}));

test('нечётная длина pcm и не-буфер отвергаются', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  assert.throws(() => s.save('cmd-01', Buffer.alloc(3)), /int16/);
  assert.throws(() => s.save('cmd-01', 'abc'), /Buffer/);
}));

test('повторная запись перезаписывает файл', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-03', pcm(1));
  const r = s.save('cmd-03', pcm(0.5));
  assert.strictEqual(r.bytes, 44 + 16000);
  assert.strictEqual(s.count().done, 1);
}));

test('count и list: пустой старт, потом после записи', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  const total = 4 * 15 + 20 + 1;
  assert.deepStrictEqual(s.count(), { done: 0, total });
  s.save('cmd-01', pcm(1));
  s.save('bg-01', pcm(1));
  assert.deepStrictEqual(s.count(), { done: 2, total });
  const l = s.list();
  assert.strictEqual(l.length, total);
  assert.strictEqual(l.find((x) => x.id === 'cmd-01').done, true);
  assert.strictEqual(l.find((x) => x.id === 'cmd-02').done, false);
}));

test('samples.json пишется с эталонными текстами записанных образцов', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-01', pcm(1));
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'samples.json'), 'utf8'));
  assert.deepStrictEqual(m, [{ id: 'cmd-01', text: 'открой блокнот' }]);
}));

test('deleteAll удаляет wav и samples.json, чужой note.txt остаётся', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-01', pcm(1));
  s.save('cmd-02', pcm(1));
  fs.writeFileSync(path.join(dir, 'note.txt'), 'чужое');
  const n = s.deleteAll();
  assert.strictEqual(n, 3);
  assert.ok(fs.existsSync(path.join(dir, 'note.txt')));
  assert.strictEqual(fs.existsSync(path.join(dir, 'cmd-01.wav')), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 'samples.json')), false);
  assert.strictEqual(s.count().done, 0);
}));

test('deleteAll не трогает подпапки и не удаляет непустой dir', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-01', pcm(1));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'a.wav'), 'x');
  s.deleteAll();
  assert.ok(fs.existsSync(path.join(dir, 'sub', 'a.wav')));
  assert.ok(fs.existsSync(dir));
}));

test('deleteAll: пустой dir удаляется сам', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-01', pcm(1));
  assert.strictEqual(s.deleteAll(), 2);
  assert.strictEqual(fs.existsSync(dir), false);
}));

test('deleteAll без dir возвращает 0 и не падает', () => withTmp((dir) => {
  const s = createSamples({ dir });
  assert.strictEqual(s.deleteAll(), 0);
}));

test('deleteAll работает и после revokeConsent (согласие не нужно)', () => withTmp((dir) => {
  const s = createSamples({ dir });
  s.grantConsent();
  s.save('cmd-01', pcm(1));
  s.revokeConsent();
  assert.strictEqual(s.deleteAll(), 2);
}));

test('план: 4×15 wake + 20 cmd + 1 bg', () => {
  const plan = buildPlan(WAKE);
  assert.strictEqual(plan.length, 4 * 15 + 20 + 1);
  assert.strictEqual(plan.filter((p) => p.kind === 'wake').length, 60);
  assert.strictEqual(plan.filter((p) => p.kind === 'cmd').length, 20);
  assert.strictEqual(plan.filter((p) => p.kind === 'bg').length, 1);
  assert.strictEqual(new Set(plan.map((p) => p.id)).size, plan.length);
});

test('план: каждое из 4 слов встречается 15 раз, фразы «<слово>, <команда>»', () => {
  const plan = buildPlan(WAKE);
  for (const w of WAKE.words) {
    const items = plan.filter((p) => p.kind === 'wake' && p.text.startsWith(w.canon + ', '));
    assert.strictEqual(items.length, 15, w.canon);
  }
  assert.ok(plan.filter((p) => p.kind === 'wake').every((p) => /^wake-[a-z0-9]+-\d{2}$/.test(p.id)));
});

test('план: все команды-образцы матчатся quick/match.js', () => {
  assert.strictEqual(COMMANDS.length, 20);
  for (const c of COMMANDS) {
    const intent = createMatcher().match(c);
    assert.ok(intent, `нет интента: ${c}`);
  }
  const plan = buildPlan(WAKE);
  for (const p of plan.filter((x) => x.kind === 'cmd')) {
    assert.ok(createMatcher().match(p.text), p.text);
  }
});

test('план: bg-01 — 30 минут фона с подсказкой, остальные 15 с', () => {
  const plan = buildPlan(WAKE);
  const bg = plan.find((p) => p.id === 'bg-01');
  assert.strictEqual(bg.text, '30 минут фона');
  assert.match(bg.hint, /без слов активации/);
  assert.strictEqual(bg.maxSec, 30 * 60);
  assert.ok(plan.filter((p) => p.kind !== 'bg').every((p) => p.maxSec === 15));
});

test('план: wakeWords из массива строк и без аргумента', () => {
  assert.strictEqual(buildPlan(['абв']).length, 15 + 20 + 1);
  assert.strictEqual(buildPlan().length, 81);
});

test('createSamples без dir — ошибка', () => {
  assert.throws(() => createSamples({}));
});
