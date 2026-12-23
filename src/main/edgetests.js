// Extra edge-case tests for a coder answer: the prompt, the parser, the oracle lookup and the fix prompt.
// Pure functions: no files, no network.

const { EDGE_CHECKLIST } = require('./codermatrix');
const { extractCode, testSyntaxError } = require('./checks');

const EDGE_TESTS_SCHEMA = {
  type: 'object',
  properties: { tests: { type: 'array', items: { type: 'string' } } },
  required: ['tests'],
};

const EDGE_TESTS_SYSTEM = `You write extra edge-case tests for a worker's code.
Each element of the "tests" array is ONE separate, self-contained test script in the same style as the visible tests: it requires './solution' and uses assert; the process fails with an error when the check fails. One check per script.
Take expected values ONLY from the text of the task. Do not guess behaviour that the task does not state.
STEP 1, before any other edge test: go through the text of the task and list every error, exception or refusal it REQUIRES (the error type, the message if it is given, and when it occurs). For EACH one write a separate test with assert.throws and the concrete error class, for example assert.throws(() => s.f(x), RangeError). Only after those, write the other edge tests. Include only what the task text states explicitly; do not invent errors.
Reply with JSON only, in the form {"tests":["...", "..."]}.`;

const FORMAT_LINE =
  'FORMAT: same format and same require as the visible tests: CommonJS, const s = require(\'./solution\'), no import, no ``` fence, no top-level await, do not wrap the script in markdown.';

const PRIORITY_LINE =
  'Priority: errors and exceptions named in the task (the exact class), empty and boundary values, unicode and encodings, -0 and NaN, order, performance if the task requires it.';

/** [{role:'system'}, {role:'user'}]: the request for edge tests on top of the visible ones. */
function edgeTestsMessages(task, visibleTests, max) {
  const vis = String(visibleTests == null ? '' : visibleTests);
  const example = vis.trim() ? vis.split('\n').slice(0, 12).join('\n').slice(0, 800) : '';
  const lines = [
    `TASK: ${task.title}`,
    `GOAL: ${task.goal}`,
    `LANGUAGE: ${task.language}`,
    task.constraints && task.constraints.length ? `CONSTRAINTS:\n${task.constraints.map((x) => `- ${x}`).join('\n')}` : '',
    task.acceptance && task.acceptance.length ? `ACCEPTANCE CRITERIA:\n${task.acceptance.map((x) => `- ${x}`).join('\n')}` : '',
    `VISIBLE TESTS (already pass, do not repeat them):\n${String(visibleTests == null ? '' : visibleTests).slice(0, 6000)}`,
    example ? `EXAMPLE (first lines of the visible tests):\n${example}` : '',
    FORMAT_LINE,
    EDGE_CHECKLIST,
    PRIORITY_LINE,
    `Write from 6 to ${max} tests.`,
  ].filter(Boolean);
  return [
    { role: 'system', content: EDGE_TESTS_SYSTEM },
    { role: 'user', content: lines.join('\n\n') },
  ];
}

const JSON_ESCAPES = '"\\/bfnrt';

function escapeRaw(ch) {
  if (ch === '\n') return '\\n';
  if (ch === '\r') return '\\r';
  if (ch === '\t') return '\\t';
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/**
 * One pass over a JSON-like text: invalid escapes (\' and the like) lose their backslash, raw control characters
 * inside strings are escaped. Also records where each complete array element (a string closed inside an array) ends,
 * with the closers needed to finish the text right there (for a cut answer).
 */
function scanJsonText(src) {
  let out = '';
  const stack = [];
  const elems = [];
  let inStr = false;
  const closers = () => stack.map((c) => (c === '{' ? '}' : ']')).reverse().join('');
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (!inStr) {
      if (c === '"') {
        inStr = true;
        out += c;
      } else {
        if (c === '{' || c === '[') stack.push(c);
        else if ((c === '}' || c === ']') && stack.length) stack.pop();
        out += c;
      }
      continue;
    }
    if (c === '\\') {
      const n = src[i + 1];
      if (n === undefined) break; // the text ends with a lone backslash: cut
      if (JSON_ESCAPES.includes(n)) {
        out += c + n;
        i += 1;
      } else if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        out += `\\u${src.slice(i + 2, i + 6)}`;
        i += 5;
      } else {
        out += n === '\n' || n === '\r' || n === '\t' ? escapeRaw(n) : n;
        i += 1;
      }
      continue;
    }
    if (c === '"') {
      inStr = false;
      out += c;
      if (stack[stack.length - 1] === '[') elems.push({ end: out.length, closers: closers() });
      continue;
    }
    out += c < ' ' ? escapeRaw(c) : c;
  }
  return { out, elems };
}

/** The text without a ```json fence, from the first { to the last } (or to the end when the closing brace is missing). */
function stripWrapper(raw) {
  let s = raw.trim().replace(/^```[A-Za-z0-9_-]*[ \t]*\r?\n?/, '').replace(/\r?\n?```\s*$/, '');
  const i = s.indexOf('{');
  if (i < 0) return s;
  const j = s.lastIndexOf('}');
  return j > i ? s.slice(i, j + 1) : s.slice(i);
}

function tryJson(s) {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/**
 * The tests of a model answer, with a repair log. Never throws.
 * {tests: string[] (cleaned, deduplicated, at most [max]), error: string|null (why nothing was read), repaired: boolean (a repair was needed)}.
 * Repairs in order: a ```json fence and text around the object; invalid escapes and raw newlines in strings; a cut answer
 * (cut after the last complete array element, the rest closed).
 */
function parseEdgeTestsDetailed(text, max = 8) {
  const raw = text == null ? '' : String(text);
  let value = null;
  let repaired = false;
  const first = tryJson(raw);
  let error = first.ok ? null : first.error;
  if (first.ok) {
    value = first.value;
  } else {
    const base = stripWrapper(raw);
    const attempts = [base];
    const scanned = scanJsonText(base);
    attempts.push(scanned.out);
    for (const elem of scanned.elems.slice().reverse()) attempts.push(scanned.out.slice(0, elem.end) + elem.closers);
    let parsedNoTests = false;
    for (const cand of attempts) {
      const r = tryJson(cand);
      if (!r.ok) continue;
      if (r.value && Array.isArray(r.value.tests)) {
        value = r.value;
        repaired = true;
        error = null;
        break;
      }
      parsedNoTests = true;
    }
    if (!repaired && parsedNoTests) error = 'no tests array';
  }
  if (!value || typeof value !== 'object' || !Array.isArray(value.tests)) {
    return { tests: [], error: error || 'no tests array', repaired };
  }
  const out = [];
  for (const item of value.tests) {
    if (typeof item !== 'string') continue;
    const s = item.replace(/```[A-Za-z0-9_+.-]*/g, '').trim();
    if (!s || s.length > 6000 || out.includes(s)) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return { tests: out, error: null, repaired };
}

/** The string tests from {"tests":[...]}, cleaned, deduplicated, at most [max]. Never throws; a broken answer gives []. */
function parseEdgeTests(text, max = 8) {
  return parseEdgeTestsDetailed(text, max).tests;
}

const LANG_ALIASES = {
  javascript: ['javascript', 'js'],
  python: ['python', 'py'],
};

/** The code of the first fenced block for [language] in task.inputs, then in task.source, or null. */
function findOracleCode(task, language) {
  const wanted = LANG_ALIASES[language] || [language];
  const texts = [];
  if (task && Array.isArray(task.inputs)) texts.push(...task.inputs.filter((x) => typeof x === 'string'));
  if (task && typeof task.source === 'string') texts.push(task.source);
  for (const text of texts) {
    for (const m of text.matchAll(/```([^\n]*)\n([\s\S]*?)```/g)) {
      const info = (m[1].trim().split(/\s+/)[0] || '').toLowerCase();
      if (wanted.includes(info)) return m[2];
    }
  }
  return null;
}

const BEHAVIOUR_RE =
  /same behaviou?r|behaviou?r (must )?(stay|remain|be preserved|unchanged)|preserve|refactor|without changing|must not change|не меняя|без изменени|сохран|рефактор/i;

/** true when the goal, constraints or acceptance say the existing behaviour must stay the same. */
function preservesBehaviour(task) {
  if (!task) return false;
  const parts = [task.goal, ...(Array.isArray(task.constraints) ? task.constraints : []), ...(Array.isArray(task.acceptance) ? task.acceptance : [])];
  return BEHAVIOUR_RE.test(parts.filter((x) => typeof x === 'string').join('\n'));
}

/** The follow-up message with the failed edge tests (at most 6, each cut to 600 characters). */
function edgeFixPrompt(failures) {
  const list = (Array.isArray(failures) ? failures : []).slice(0, 6).map((f) => String(f).slice(0, 600));
  return (
    'Your code passes the given tests but fails these extra edge-case tests:\n' +
    `${list.map((f) => `- ${f}`).join('\n')}\n\n` +
    'The edge cases come from the task text. Fix the code so they pass without breaking the earlier behaviour. Give the complete corrected answer in the same format as before.'
  );
}

/**
 * Runs each edge test on [code] by itself. {passed, failures}: failures are "<first line of the test, 120 chars> => <output, 300 chars>".
 * [runTestsFn] is the same runner as for the visible tests: ({language, code, tests, timeoutSec}) -> {ok, output}.
 */
async function runEdgeTests({ tests, code, language, runTestsFn, timeoutSec }) {
  let passed = 0;
  const failures = [];
  for (const test of Array.isArray(tests) ? tests : []) {
    const r = await runTestsFn({ language, code, tests: test, timeoutSec });
    if (r && r.ok === true) {
      passed += 1;
    } else {
      const head = String(test).split('\n')[0].slice(0, 120);
      failures.push(`${head} => ${String(r && r.output != null ? r.output : '').slice(0, 300)}`);
    }
  }
  return { passed, failures };
}

// `import ... from 'm'` forms -> CommonJS require, line by line
function importsToRequire(code) {
  return code
    .replace(/^([ \t]*)import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\3[ \t]*;?/gm, (_, ind, name, q, mod) => `${ind}const ${name} = require(${q}${mod}${q});`)
    .replace(/^([ \t]*)import\s*\{([^}]*)\}\s*from\s+(['"])([^'"]+)\3[ \t]*;?/gm, (_, ind, names, q, mod) => `${ind}const {${names.replace(/\s*\bas\b\s*/g, ': ')}} = require(${q}${mod}${q});`)
    .replace(/^([ \t]*)import\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\3[ \t]*;?/gm, (_, ind, name, q, mod) => `${ind}const ${name} = require(${q}${mod}${q});`)
    .replace(/^([ \t]*)import\s+(['"])([^'"]+)\2[ \t]*;?/gm, (_, ind, q, mod) => `${ind}require(${q}${mod}${q});`);
}

const TOP_REQUIRE_RE = /^(const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(.*\)\s*;?\s*$/;

/** The names declared by a top-level `const|let|var X = require(...)` line: [X], or the names inside {a, b: c}. null for other lines. */
function requireNames(line) {
  const m = TOP_REQUIRE_RE.exec(line);
  if (!m) return null;
  const target = m[2];
  if (target[0] !== '{') return [target];
  return target
    .slice(1, -1)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => (x.includes(':') ? x.split(':')[1].trim() : x))
    .filter(Boolean);
}

/**
 * Makes an edge test runnable: for JavaScript takes the code out of ``` fences, turns import lines into require,
 * and wraps top-level await in an async function (a failure still exits with 1). Other languages are returned as they are.
 */
function normalizeEdgeTest(test, language = 'javascript') {
  let s = String(test == null ? '' : test);
  if (language !== 'javascript') return s;
  if (s.includes('```')) {
    const code = extractCode(s, 'javascript');
    s = code !== null ? code : s.split('\n').filter((l) => !/^\s*```/.test(l)).join('\n');
  }
  s = importsToRequire(s);
  // (a) a one-line answer with escaped newlines (literal backslash-n): unescape, keep only if it then compiles
  if (testSyntaxError(s) && !s.includes('\n') && s.includes('\\n')) {
    const un = s.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
    if (!testSyntaxError(un)) s = un;
  }
  // (b) a top-level `const X = require(...)` (or a destructuring one) whose name is already declared by an earlier
  // require line: drop the repeated line, keep the first one; the result is kept only if it compiles
  const declErr = testSyntaxError(s);
  if (declErr && /has already been declared/.test(declErr)) {
    const seen = new Set();
    const dedup = s.split('\n').filter((l) => {
      const names = requireNames(l);
      if (!names) return true;
      if (names.some((n) => seen.has(n))) return false;
      names.forEach((n) => seen.add(n));
      return true;
    }).join('\n');
    if (dedup !== s && !testSyntaxError(dedup)) s = dedup;
  }
  // (c) still a repeated name: drop the later top-level `const|let|var NAME = ...` and `function NAME(` lines, keep the first
  const dupErr = testSyntaxError(s);
  const dup = dupErr && /Identifier '([A-Za-z_$][\w$]*)' has already been declared/.exec(dupErr);
  if (dup) {
    const name = dup[1].replace(/\$/g, '\\$');
    const declRe = new RegExp(`^(const|let|var)\\s+${name}\\s*=|^function\\s+${name}\\s*\\(`);
    let kept = false;
    const cut = s.split('\n').filter((l) => {
      if (!declRe.test(l)) return true;
      if (!kept) {
        kept = true;
        return true;
      }
      return false;
    }).join('\n');
    if (cut !== s && !testSyntaxError(cut)) s = cut;
  }
  if (testSyntaxError(s) && /\bawait\b/.test(s)) {
    const wrapped = `(async () => {\n${s}\n})().catch((e) => { console.error(e); process.exit(1); });`;
    if (!testSyntaxError(wrapped)) s = wrapped;
  }
  return s.trim();
}

module.exports = { EDGE_TESTS_SCHEMA, edgeTestsMessages, parseEdgeTests, parseEdgeTestsDetailed, findOracleCode, preservesBehaviour, edgeFixPrompt, runEdgeTests, normalizeEdgeTest, importsToRequire, stripWrapper, scanJsonText, tryJson };
