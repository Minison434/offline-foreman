// Can the model look at pictures? OfflineForeman asks before it sends a picture, so a model without eyes is told so
// instead of inventing a description. Also: old pictures of a long direct chat are folded to a short note.
const zlib = require('zlib');
const { isCloudModel } = require('./cloud');
const { isLlamaModel, llamaName, llamaBase } = require('./llamacpp');

const CACHE_MS = 5 * 60 * 1000;
const PROBE_PROMPT = 'Name the colour of the left half and the colour of the right half of the picture. Answer with two words only, left first.';
const COLOURS = {
  red: [255, 0, 0],
  green: [0, 170, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
};
const COLOUR_WORDS = {
  red: /\bred\b|красн/i,
  green: /\bgreen\b|зел/i,
  blue: /\bblue\b|син|голуб/i,
  yellow: /\byellow\b|жел|жёл/i,
};
const NAMES = Object.keys(COLOURS);
const cache = new Map(); // "base|model" -> {value, at} for the yes/no of the real probe only

function resetProbeCache() { cache.clear(); }

// ---- PNG by hand: 64x64, left half one colour, right half another ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function makePng(left, right, size = 64) {
  const stride = 1 + size * 3;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    const row = y * stride; // filter byte 0 stays 0
    for (let x = 0; x < size; x++) {
      const px = x < size / 2 ? left : right;
      raw[row + 1 + x * 3] = px[0];
      raw[row + 2 + x * 3] = px[1];
      raw[row + 3 + x * 3] = px[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

/** Two different colours, picked with [random]; returns the names in the order left, right. */
function pickColours(random) {
  const r = (x) => Math.min(0.999999, Math.max(0, Number(x) || 0));
  const a = Math.floor(r(random()) * NAMES.length);
  let b = Math.floor(r(random()) * (NAMES.length - 1));
  if (b >= a) b += 1;
  return [NAMES[a], NAMES[b]];
}

/** The answer names the left colour, and after it the right colour. */
function answerMatches(content, left, right) {
  const text = String(content);
  const l = COLOUR_WORDS[left].exec(text);
  if (!l) return false;
  const rest = text.slice(l.index + l[0].length);
  return COLOUR_WORDS[right].test(rest);
}

// ---- requests with a timeout ----
async function call(fetchFn, url, init, ms) {
  const ctrl = new AbortController();
  let timer;
  const work = (async () => {
    const res = await fetchFn(url, { ...init, signal: ctrl.signal });
    const body = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
    return { status: res.status, body: String(body ?? '') };
  })();
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => { ctrl.abort(); rej(new Error('timeout')); }, ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
async function getJson(fetchFn, url, ms) {
  const r = await call(fetchFn, url, { method: 'GET' }, ms);
  return parseJson(r.body);
}

async function llamaProbe(model, settings, { fetchFn, timeoutMs, random, now }) {
  let base;
  let root;
  try {
    base = llamaBase(settings.llamaServerUrl);
    root = base.replace(/\/v1$/, '');
  } catch {
    return 'unknown';
  }
  // a) the health answer may say it outright
  try {
    const h = await getJson(fetchFn, `${root}/health`, 3000);
    if (h && typeof h.images === 'boolean') return h.images ? 'yes' : 'no';
  } catch { /* try the next way */ }
  // b) the server properties
  try {
    const p = await getJson(fetchFn, `${root}/props`, 3000);
    if (p && p.modalities && typeof p.modalities.vision === 'boolean') return p.modalities.vision ? 'yes' : 'no';
  } catch { /* try the real probe */ }
  // c) the real probe, cached for a while
  const key = `${base}|${model}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < CACHE_MS) return hit.value;
  const [left, right] = pickColours(random);
  const body = {
    model: llamaName(model),
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: PROBE_PROMPT },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${makePng(COLOURS[left], COLOURS[right])}` } },
      ],
    }],
    stream: false,
    temperature: 0,
    max_tokens: 60,
    chat_template_kwargs: { enable_thinking: false },
  };
  let r;
  try {
    r = await call(fetchFn, `${base}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs);
  } catch {
    return 'unknown';
  }
  let value;
  if ([400, 415, 422, 501].includes(r.status)) {
    value = 'no';
  } else if (r.status === 200) {
    const j = parseJson(r.body);
    const content = j && Array.isArray(j.choices) && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : null;
    if (typeof content !== 'string' || !content.trim()) return 'unknown';
    value = answerMatches(content, left, right) ? 'yes' : 'no';
  } else {
    return 'unknown';
  }
  cache.set(key, { value, at: now() });
  return value;
}

async function ollamaProbe(model, { fetchFn, timeoutMs }) {
  const base = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
  try {
    const r = await call(fetchFn, `${base}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) }, timeoutMs);
    const j = parseJson(r.body);
    if (!j || !Array.isArray(j.capabilities)) return 'unknown';
    return j.capabilities.includes('vision') ? 'yes' : 'no';
  } catch {
    return 'unknown';
  }
}

/**
 * 'yes' | 'no' | 'unknown' for "can [model] look at pictures". Never throws.
 * Cloud models are 'unknown' without any request (they are not asked here).
 */
async function probeVision(model, settings, { fetchFn = fetch, timeoutMs = 60000, random = Math.random, now = Date.now } = {}) {
  try {
    if (isCloudModel(model)) return 'unknown';
    const s = settings || {};
    if (isLlamaModel(model)) return await llamaProbe(model, s, { fetchFn, timeoutMs, random, now });
    return await ollamaProbe(String(model), { fetchFn, timeoutMs });
  } catch {
    return 'unknown';
  }
}

const RUSSIAN = (model) => `Модель «${model}» не видит картинки: зрение на сервере не включено или модель его не поддерживает. Картинку никто не смотрел, поэтому описывать её не буду. Включите зрение на сервере (для Strata: запуск с --vision cpu или gpu, файл mmproj в папке модели) или выберите другую модель в настройке «Модель, которая смотрит картинки». Вопрос без картинки можно отправить сразу.`;
const ENGLISH = (model) => `Model "${model}" cannot see pictures: vision is not turned on on the server, or the model does not support it. Nobody looked at the picture, so I will not describe it. Turn vision on on the server (for Strata: start with --vision cpu or gpu, an mmproj file in the model folder) or choose another model in the setting "Vision model". A question without the picture can be sent at once.`;

/** The text the person gets when a picture goes to a model that cannot see. */
function refusal(model, language) {
  return language === 'Russian' || language === 'Ukrainian' ? RUSSIAN(model) : ENGLISH(model);
}

/**
 * Old pictures of a conversation are removed to save context. A user message keeps its pictures only when it is among the
 * last [keepTurns] user messages and the running total of kept pictures stays within [maxImages]; the newest message with
 * pictures is kept if it is within [keepTurns], even when it alone is over the limit. Returns a new array; the input is not changed.
 */
function foldOldImages(messages, { keepTurns = 3, maxImages = 4 } = {}) {
  const out = messages.slice();
  let rank = 0; // position among the user messages, the newest is 0
  let kept = 0; // pictures kept so far
  let keptAny = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const r = rank++;
    if (!Array.isArray(m.images) || !m.images.length) continue;
    const n = m.images.length;
    const fits = r < keepTurns && (!keptAny || kept + n <= maxImages);
    if (fits) {
      kept += n;
      keptAny = true;
      continue;
    }
    const next = messages[i + 1];
    const said = next && next.role === 'assistant' && String(next.content || '').trim()
      ? ` What was answered about them then: "${String(next.content).trim().slice(0, 300).replace(/\r?\n/g, ' ')}".`
      : '';
    const { images, ...rest } = m;
    out[i] = { ...rest, content: `${m.content ?? ''}\n\n[Earlier picture(s): ${n}, removed from the history to save context.${said} Ask the person to attach again if details are needed.]` };
  }
  return out;
}

module.exports = { probeVision, refusal, foldOldImages, resetProbeCache };
