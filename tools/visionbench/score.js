// Строгая автоматическая оценка ответа модели.
// parseAnswer(text) -> объект или null. score(case, text) -> {pass, fields, reason}.
'use strict';

// Ищем все верхнеуровневые {...} (с учётом строк в кавычках), берём последний, который JSON.parse принимает.
function parseAnswer(text) {
  if (typeof text !== 'string') return null;
  const src = text.replace(/```[a-zA-Z]*[ \t]*\n?/g, '').replace(/```/g, '');
  const candidates = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inStr = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) candidates.push(src.slice(start, i + 1));
    }
  }
  for (let k = candidates.length - 1; k >= 0; k--) {
    try {
      const obj = JSON.parse(candidates[k]);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {
      /* не JSON, берём предыдущий */
    }
  }
  return null;
}

// NFC, обрезка краёв, схлопывание пробелов.
function normStr(s) {
  return String(s).normalize('NFC').trim().replace(/\s+/g, ' ');
}

// Число: настоящее число или строка, которая после удаления пробелов и NBSP — число.
function matchNumber(got, want) {
  if (typeof got === 'number') return Number.isFinite(got) && got === want;
  if (typeof got !== 'string') return false;
  const s = got.replace(/[\s\u00A0\u202F]/g, '');
  if (!/^-?\d+([.,]\d+)?$/.test(s)) return false;
  return Number(s.replace(',', '.')) === want;
}

function checkField(got, want, ci, present) {
  if (!present) return { pass: false, got: undefined, want, why: 'missing' };
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.some((x) => typeof x !== 'string')) {
      return { pass: false, got, want, why: 'not-array' };
    }
    if (got.length !== want.length) return { pass: false, got, want, why: 'length' };
    const a = got.map((x) => normStr(x).toLowerCase()).sort();
    const b = want.map((x) => normStr(x).toLowerCase()).sort();
    const same = a.every((x, i) => x === b[i]);
    return { pass: same, got, want, why: same ? null : 'set' };
  }
  if (typeof want === 'number') {
    const ok = matchNumber(got, want);
    return { pass: ok, got, want, why: ok ? null : 'number' };
  }
  if (typeof want === 'string') {
    if (typeof got !== 'string') return { pass: false, got, want, why: 'not-string' };
    const g = normStr(got);
    const w = normStr(want);
    const ok = ci ? g.toLowerCase() === w.toLowerCase() : g === w;
    return { pass: ok, got, want, why: ok ? null : 'value' };
  }
  return { pass: false, got, want, why: 'bad-expect' };
}

function score(caseObj, text) {
  const expect = (caseObj && caseObj.expect) || {};
  const ci = new Set((caseObj && caseObj.ci) || []);
  const parsed = parseAnswer(text);
  if (!parsed) return { pass: false, fields: {}, reason: 'no-json' };
  const fields = {};
  const bad = [];
  for (const name of Object.keys(expect)) {
    const present = Object.prototype.hasOwnProperty.call(parsed, name);
    const r = checkField(parsed[name], expect[name], ci.has(name), present);
    fields[name] = { pass: r.pass, got: r.got, want: r.want };
    if (!r.pass) bad.push(`${name}:${r.why}`);
  }
  const pass = Object.keys(fields).length > 0 && bad.length === 0;
  return { pass, fields, reason: pass ? 'ok' : `mismatch: ${bad.join(', ')}` };
}

module.exports = { parseAnswer, score, normStr, matchNumber };
