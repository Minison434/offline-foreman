#!/usr/bin/env node
// Прогон набора проверок зрения против любого OpenAI-совместимого сервера.
// node tools/visionbench/run.js --url http://127.0.0.1:8080/v1 [--model NAME] [--out result.json] [--only id,id]
//   [--repeat N] [--max-tokens 600] [--timeout-sec 600] [--no-cache-test] [--force] [--min-pass N]
// Ключ: env VISIONBENCH_KEY -> Authorization: Bearer.
// Коды выхода: 0 прогон завершён; 1 сервер недоступен (все проверки с ошибкой запроса) или плохие аргументы;
// 2 сервер без зрения (/health images=false, без --force); 3 passed < --min-pass.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CASES = require('./cases.js');
const { score } = require('./score.js');

const IMG_DIR = path.join(__dirname, 'images');
const USAGE = 'usage: node tools/visionbench/run.js --url <адрес:порт/v1> [--model NAME] [--out FILE] ' +
  '[--only id,id] [--repeat N] [--max-tokens N] [--timeout-sec N] [--no-cache-test] [--force] [--min-pass N]';

const DEFAULTS = { repeat: 1, maxTokens: 600, timeoutSec: 600, noCacheTest: false, force: false, minPass: null };

// Вопросы для кэш-теста (короткие, без картинок, кроме шага image и followUp).
const CACHE_Q = {
  q1: 'Прочитай справочник и ответь одним словом: ОК.',
  q2: 'Ответь одним словом: ОК2.',
  q3: 'Что изображено на картинке? Ответь одним словом.',
  q4: 'Повтори одним словом: ладно.',
  q5: 'Что изображено на картинке? Ответь одним словом, подробнее не надо.',
  q6: 'Ответь одним словом: готово.',
};

function imageDataUrl(name, cache) {
  if (!cache.has(name)) {
    const file = path.join(IMG_DIR, name);
    if (!fs.existsSync(file)) throw Object.assign(new Error(`missing image ${name}`), { kind: 'image' });
    cache.set(name, 'data:image/png;base64,' + fs.readFileSync(file).toString('base64'));
  }
  return cache.get(name);
}

function baseOf(url) {
  const u = new URL(url);
  let p = u.pathname.replace(/\/+$/, '');
  if (p.endsWith('/v1')) p = p.slice(0, -3);
  return u.origin + p;
}

function median(nums) {
  const a = nums.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

async function getHealth(healthUrl, headers, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, { headers, signal: ctrl.signal });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text.slice(0, 300);
    }
    return { httpStatus: res.status, body };
  } catch (e) {
    return { error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

// Один стриминговый запрос в chat/completions. Ошибки: kind 'request' (сеть/таймаут) или 'http'.
async function chatStream(ctx, messages, maxTokens) {
  const body = {
    messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0,
    max_tokens: maxTokens,
    chat_template_kwargs: { enable_thinking: false },
  };
  if (ctx.model) body.model = ctx.model;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ctx.timeoutSec * 1000);
  const t0 = Date.now();
  let msFirst = null;
  let text = '';
  let usage = null;
  let last = null;
  try {
    let res;
    try {
      res = await fetch(ctx.chatUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...ctx.headers },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      const why = e.name === 'AbortError' ? 'timeout' : (e.cause && e.cause.code) || e.message;
      throw Object.assign(new Error(`request-error: ${why}`), { kind: 'request' });
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw Object.assign(new Error(`http-${res.status}: ${t.slice(0, 200)}`), { kind: 'http' });
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let done = false;
    while (!done) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          done = true;
          break;
        }
        let chunk;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        last = chunk;
        const d = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
        if (d) {
          const piece = (typeof d.content === 'string' ? d.content : '') +
            (typeof d.reasoning_content === 'string' ? d.reasoning_content : '') +
            (typeof d.reasoning === 'string' ? d.reasoning : '');
          if (piece && msFirst === null) msFirst = Date.now() - t0;
          if (typeof d.content === 'string') text += d.content;
        }
        if (chunk.usage) usage = chunk.usage;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  const ms = Date.now() - t0;
  const promptTokens = usage && typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null;
  const completionTokens = usage && typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null;
  let cachedTokens = null;
  if (usage && usage.prompt_tokens_details && typeof usage.prompt_tokens_details.cached_tokens === 'number') {
    cachedTokens = usage.prompt_tokens_details.cached_tokens;
  } else if (last && last.timings && typeof last.timings.cache_n === 'number') {
    cachedTokens = last.timings.cache_n;
  }
  return { text, promptTokens, completionTokens, cachedTokens, ms, msFirst };
}

function userParts(c, withImage, question, ctx) {
  const parts = [];
  if (withImage) {
    for (const name of c.images) parts.push({ type: 'image_url', image_url: { url: imageDataUrl(name, ctx.imgCache) } });
  }
  parts.push({ type: 'text', text: question });
  return parts;
}

async function runCase(c, ctx) {
  const question = c.question;
  const runs = [];
  for (let r = 0; r < ctx.repeat; r++) {
    const run = { pass: false, reason: null, fields: {}, answer: null, ms: null, msFirst: null,
      promptTokens: null, completionTokens: null, cachedTokens: null, imageTokens: null, error: null, errorKind: null };
    try {
      const withImg = await chatStream(ctx, [{ role: 'user', content: userParts(c, true, question, ctx) }], ctx.maxTokens);
      run.answer = withImg.text;
      run.ms = withImg.ms;
      run.msFirst = withImg.msFirst;
      run.promptTokens = withImg.promptTokens;
      run.completionTokens = withImg.completionTokens;
      run.cachedTokens = withImg.cachedTokens;
      const s = score(c, withImg.text);
      run.pass = s.pass;
      run.fields = s.fields;
      run.reason = s.reason;
      try {
        const noImg = await chatStream(ctx, [{ role: 'user', content: userParts(c, false, question, ctx) }], 1);
        if (withImg.promptTokens !== null && noImg.promptTokens !== null) {
          run.imageTokens = withImg.promptTokens - noImg.promptTokens;
        }
      } catch (e) {
        run.imageTokens = null;
      }
    } catch (e) {
      run.error = e.message;
      run.errorKind = e.kind || 'other';
      run.reason = e.message;
      run.pass = false;
    }
    runs.push(run);
  }
  const first = runs[0];
  return {
    id: c.id,
    category: c.category,
    width: c.width,
    height: c.height,
    images: c.images,
    pass: runs.every((x) => x.pass),
    reason: runs.every((x) => x.pass) ? 'ok' : (first.reason || 'fail'),
    fields: first.fields,
    answer: first.answer,
    ms: first.ms,
    msFirst: first.msFirst,
    promptTokens: first.promptTokens,
    completionTokens: first.completionTokens,
    cachedTokens: first.cachedTokens,
    imageTokens: first.imageTokens,
    error: first.error,
    errorKind: first.errorKind,
    runs: runs.map((x) => ({ pass: x.pass, ms: x.ms, reason: x.reason, error: x.error })),
  };
}

function verdictOf(step, warm) {
  if (typeof step.cachedTokens !== 'number') return 'unknown';
  if (typeof warm.promptTokens !== 'number') return 'unknown';
  return step.cachedTokens >= 0.5 * warm.promptTokens ? 'reused' : 'not-reused';
}

async function runCacheTest(ctx) {
  const nonce = crypto.randomBytes(8).toString('hex');
  // Примерно 3000 токенов: 320 различных пронумерованных строк.
  const lines = [];
  for (let i = 1; i <= 320; i++) lines.push(`${i}. справочная строка ${nonce}-${i}: значение ${(i * 7919) % 100003}`);
  const system = { role: 'system', content: 'Справочник для проверки кэша.\n' + lines.join('\n') };
  const u = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const uImg = (text) => ({ role: 'user', content: userParts({ images: ['big-en.png'] }, true, text, ctx) });
  const steps = [];
  let warm = null;
  let a1 = 'ок';
  const exec = async (name, messages, withVerdict) => {
    const step = { name, promptTokens: null, cachedTokens: null, ms: null, msFirst: null, error: null };
    let text = '';
    try {
      const r = await chatStream(ctx, messages, ctx.maxTokens);
      Object.assign(step, { promptTokens: r.promptTokens, cachedTokens: r.cachedTokens, ms: r.ms, msFirst: r.msFirst });
      text = r.text;
    } catch (e) {
      step.error = e.message;
    }
    if (withVerdict) step.verdict = warm ? verdictOf(step, warm) : 'unknown';
    steps.push(step);
    return { step, text };
  };
  warm = (await exec('warm', [system, u(CACHE_Q.q1)], false)).step;
  await exec('textControl', [system, u(CACHE_Q.q2)], true);
  const img = await exec('image', [system, uImg(CACHE_Q.q3)], false);
  if (img.text && img.text.trim()) a1 = img.text;
  await exec('textAfterImage', [system, u(CACHE_Q.q4)], true);
  await exec('followUp', [system, uImg(CACHE_Q.q3), { role: 'assistant', content: a1 }, u(CACHE_Q.q5)], true);
  await exec('folded', [system, u(CACHE_Q.q3 + ' [earlier picture removed]'), { role: 'assistant', content: a1 }, u(CACHE_Q.q6)], true);
  return steps;
}

function summarise(cases, totalMs) {
  const byCategory = {};
  for (const c of cases) {
    byCategory[c.category] = byCategory[c.category] || { passed: 0, total: 0 };
    byCategory[c.category].total++;
    if (c.pass) byCategory[c.category].passed++;
  }
  const imgMs = [];
  for (const c of cases) for (const r of c.runs) if (typeof r.ms === 'number') imgMs.push(r.ms);
  const tok = cases.map((c) => c.imageTokens).filter((x) => typeof x === 'number');
  return {
    passed: cases.filter((c) => c.pass).length,
    total: cases.length,
    byCategory,
    failed: cases.filter((c) => !c.pass).map((c) => c.id),
    totalMs,
    medianImageMs: median(imgMs),
    imageTokensMin: tok.length ? Math.min(...tok) : null,
    imageTokensMax: tok.length ? Math.max(...tok) : null,
  };
}

function tokenWarnings(cases) {
  const out = [];
  for (const c of cases) {
    if (typeof c.imageTokens !== 'number') continue;
    if (c.width * c.height < 1000000) continue;
    const per = c.imageTokens / c.images.length;
    if (per < 900) {
      out.push(`${c.id}: ${c.width}x${c.height} (>=1 MP) used ${Math.round(per)} image tokens per picture; picture token limit looks too low: set vision.max_tokens`);
    }
  }
  return out;
}

// Основной прогон. Возвращает результат с полем exitCode; ничего не печатает.
async function run(options) {
  const o = { ...DEFAULTS, ...options };
  if (!o.url) throw new Error('url is required');
  const url = o.url.replace(/\/+$/, '');
  const apiKey = process.env.VISIONBENCH_KEY || '';
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const startedAt = new Date().toISOString();
  const base = { url: options.url, model: o.model || null, startedAt };
  const health = await getHealth(baseOf(url) + '/health', headers, 30000);
  base.health = health;
  if (health.body && typeof health.body === 'object' && health.body.images === false && !o.force) {
    return { ...base, error: 'no-vision', cases: [], cache: [], summary: null, warnings: [], exitCode: 2 };
  }
  let list = CASES;
  if (o.only && o.only.length) list = CASES.filter((c) => o.only.includes(c.id));
  const ctx = { chatUrl: url + '/chat/completions', headers, model: o.model || null, maxTokens: o.maxTokens,
    timeoutSec: o.timeoutSec, repeat: o.repeat, imgCache: new Map() };
  const t0 = Date.now();
  const cases = [];
  for (const c of list) cases.push(await runCase(c, ctx));
  const totalMs = Date.now() - t0;
  const cache = o.noCacheTest ? [] : await runCacheTest(ctx);
  const summary = summarise(cases, totalMs);
  const warnings = tokenWarnings(cases);
  const allDown = cases.length > 0 && cases.every((c) => c.errorKind === 'request' || c.errorKind === 'http');
  let exitCode = 0;
  if (allDown) exitCode = 1;
  else if (o.minPass !== null && o.minPass !== undefined && summary.passed < o.minPass) exitCode = 3;
  return { ...base, cases, cache, summary, warnings, exitCode };
}

function parseArgs(argv) {
  const o = { ...DEFAULTS, url: null, out: null, only: null, model: null, minPass: null };
  const valued = new Set(['--url', '--model', '--out', '--only', '--repeat', '--max-tokens', '--timeout-sec', '--min-pass']);
  const bools = new Set(['--no-cache-test', '--force', '--help', '-h']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (bools.has(a)) {
      if (a === '--no-cache-test') o.noCacheTest = true;
      else if (a === '--force') o.force = true;
      else o.help = true;
      continue;
    }
    if (!valued.has(a)) throw new Error(`unknown argument ${a}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    if (a === '--url') o.url = v;
    else if (a === '--model') o.model = v;
    else if (a === '--out') o.out = v;
    else if (a === '--only') o.only = v.split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--repeat') o.repeat = intArg(a, v, 1);
    else if (a === '--max-tokens') o.maxTokens = intArg(a, v, 1);
    else if (a === '--timeout-sec') o.timeoutSec = intArg(a, v, 1);
    else if (a === '--min-pass') o.minPass = intArg(a, v, 0);
  }
  if (o.help) return o;
  if (!o.url) throw new Error('--url is required');
  let u;
  try {
    u = new URL(o.url);
  } catch {
    throw new Error(`bad --url ${o.url}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`bad --url protocol ${o.url}`);
  if (o.only) {
    const ids = new Set(CASES.map((c) => c.id));
    const unknown = o.only.filter((x) => !ids.has(x));
    if (unknown.length) throw new Error(`unknown case id: ${unknown.join(', ')}`);
  }
  return o;
}

function intArg(name, v, min) {
  if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`${name} must be an integer >= ${min}`);
  return Number(v);
}

function pad(s, n) {
  const t = String(s === null || s === undefined ? '-' : s);
  return t.length >= n ? t.slice(0, n) : t + ' '.repeat(n - t.length);
}

function printReport(res) {
  const lines = [];
  lines.push(`visionbench ${res.url}  model=${res.model || '-'}`);
  lines.push(`health: ${res.health && res.health.error ? 'error ' + res.health.error : JSON.stringify(res.health && res.health.body)}`);
  if (res.error === 'no-vision') {
    lines.push('server has no vision (/health images=false). Not running. Use --force to run anyway.');
    return lines.join('\n');
  }
  lines.push(`${pad('id', 16)}${pad('ok', 5)}${pad('ms', 8)}${pad('imgTok', 8)}${pad('cached', 8)}answer / reason`);
  for (const c of res.cases) {
    const snippet = (c.answer || c.error || c.reason || '').replace(/\s+/g, ' ').slice(0, 90);
    lines.push(`${pad(c.id, 16)}${pad(c.pass ? 'PASS' : 'FAIL', 5)}${pad(c.ms, 8)}${pad(c.imageTokens, 8)}${pad(c.cachedTokens, 8)}${snippet}`);
  }
  if (res.summary) {
    const s = res.summary;
    lines.push('');
    lines.push(`passed ${s.passed}/${s.total}  failed: ${s.failed.join(', ') || '-'}`);
    lines.push('by category: ' + Object.entries(s.byCategory).map(([k, v]) => `${k} ${v.passed}/${v.total}`).join(', '));
    lines.push(`totalMs ${s.totalMs}  medianImageMs ${s.medianImageMs}  imageTokens ${s.imageTokensMin}..${s.imageTokensMax}`);
  }
  if (res.cache && res.cache.length) {
    lines.push('');
    lines.push('cache:');
    for (const st of res.cache) {
      lines.push(`  ${pad(st.name, 16)}prompt=${pad(st.promptTokens, 7)}cached=${pad(st.cachedTokens, 7)}ms=${pad(st.ms, 7)}${st.verdict ? 'verdict=' + st.verdict : ''}${st.error ? ' error=' + st.error : ''}`);
    }
  }
  for (const w of res.warnings || []) lines.push('WARN ' + w);
  return lines.join('\n');
}

async function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    console.error(USAGE);
    return 1;
  }
  if (o.help) {
    console.log(USAGE);
    return 0;
  }
  const res = await run(o);
  console.log(printReport(res));
  if (res.error === 'no-vision') {
    console.error('server has no vision');
    return res.exitCode;
  }
  if (o.out) fs.writeFileSync(o.out, JSON.stringify(res, null, 2) + '\n', 'utf8');
  console.log(`exit ${res.exitCode}`);
  return res.exitCode;
}

module.exports = { run, parseArgs, parseAnswer: require('./score.js').parseAnswer, CACHE_Q, verdictOf };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
