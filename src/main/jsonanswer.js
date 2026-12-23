// Tolerant reader of a model's JSON answer. Shared by the audit, the brief and the other callers that need a list of
// objects out of a model answer. Pure functions: no files, no network, no state. Never throws.
const { tryJson, scanJsonText } = require('./edgetests');

/** True for a JSON object that has an items array, or a bare array (the answer is taken from either). */
function isItemsValue(v) {
  return Array.isArray(v) || (v !== null && typeof v === 'object' && Array.isArray(v.items));
}

function itemsOf(v) {
  return Array.isArray(v) ? v : v.items;
}

/** The answer text without a ``` fence and without the text around its outer brackets. */
function unwrapped(raw) {
  const s = raw.trim().replace(/^```[A-Za-z0-9_-]*[ \t]*\r?\n?/, '').replace(/\r?\n?```\s*$/, '');
  const out = [];
  const o1 = s.indexOf('{');
  const c1 = s.lastIndexOf('}');
  if (o1 >= 0 && c1 > o1) out.push(s.slice(o1, c1 + 1));
  const o2 = s.indexOf('[');
  const c2 = s.lastIndexOf(']');
  if (o2 >= 0 && c2 > o2) out.push(s.slice(o2, c2 + 1));
  return out;
}

/** The items of a cut answer: every complete object that is a top-level element of the items array, in order. */
function salvageItems(raw) {
  let start = -1;
  const k = raw.indexOf('"items"');
  if (k >= 0) start = raw.indexOf('[', k);
  if (start < 0) {
    const m = raw.match(/\[\s*\{/);
    start = m ? m.index : -1;
  }
  if (start < 0) return [];
  const found = [];
  let depth = 0; // brackets open from the start of the array (the array itself is depth 1)
  let objStart = -1;
  let inStr = false;
  for (let i = start; i < raw.length; i += 1) {
    const c = raw[i];
    if (inStr) {
      if (c === '\\') i += 1;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') {
      if (c === '{' && depth === 1) objStart = i;
      depth += 1;
    } else if (c === '}' || c === ']') {
      depth -= 1;
      if (c === '}' && depth === 1 && objStart >= 0) {
        const piece = raw.slice(objStart, i + 1);
        objStart = -1;
        const r = tryJson(piece);
        const v = r.ok ? r.value : (() => { const q = tryJson(scanJsonText(piece).out); return q.ok ? q.value : null; })();
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) found.push(v);
      }
      if (depth === 0) break;
    }
  }
  return found;
}

/**
 * Reads an audit or check answer tolerantly. Returns {items: [objects], partial} or null: the whole text as an object
 * with an items array, or a bare array; then the same after removing a fence and the text around the brackets (with
 * the invalid escapes repaired); then the complete items of a cut answer (partial: true). Never throws.
 * value: the whole parsed object or array when it was read in full; null for a cut answer.
 */
function parseItems(text) {
  try {
    const raw = text == null ? '' : String(text);
    const whole = tryJson(raw);
    if (whole.ok && isItemsValue(whole.value)) return { items: itemsOf(whole.value), partial: false, value: whole.value };
    for (const cand of unwrapped(raw)) {
      for (const attempt of [cand, scanJsonText(cand).out]) {
        const r = tryJson(attempt);
        if (r.ok && isItemsValue(r.value)) return { items: itemsOf(r.value), partial: false, value: r.value };
      }
    }
    const pieces = salvageItems(raw);
    if (pieces.length) return { items: pieces, partial: true, value: null };
    return null;
  } catch (e) {
    return null;
  }
}

/**
 * Reads a model answer that must be one JSON object (not an array, not null). Same order as parseItems: the whole text, then the
 * text without a fence and without the text around the outer brackets (the invalid escapes repaired too). A cut answer gives null.
 * Never throws.
 */
function parseObject(text) {
  try {
    const raw = text == null ? '' : String(text);
    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const whole = tryJson(raw);
    if (whole.ok && isObj(whole.value)) return whole.value;
    for (const cand of unwrapped(raw)) {
      for (const attempt of [cand, scanJsonText(cand).out]) {
        const r = tryJson(attempt);
        if (r.ok && isObj(r.value)) return r.value;
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}

/**
 * An example of the answer form for a JSON schema, as text for the prompt: object -> {"key":<value>,...}; string -> "...";
 * string with enum -> "a|b|c"; integer or number -> 0; boolean -> true; array -> [<value of items>].
 */
function shapeOf(schema) {
  if (!schema || typeof schema !== 'object') return '"..."';
  if (schema.type === 'object') {
    const props = schema.properties || {};
    return `{${Object.keys(props).map((k) => `${JSON.stringify(k)}:${shapeOf(props[k])}`).join(',')}}`;
  }
  if (schema.type === 'array') return `[${schema.items ? shapeOf(schema.items) : ''}]`;
  if (schema.type === 'integer' || schema.type === 'number') return '0';
  if (schema.type === 'boolean') return 'true';
  if (Array.isArray(schema.enum)) return `"${schema.enum.join('|')}"`;
  return '"..."';
}

module.exports = { parseItems, parseObject, shapeOf, isItemsValue, itemsOf, unwrapped, salvageItems };
