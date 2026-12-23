'use strict';
// Swarm task card: pure functions only. No I/O, no imports, arguments are never mutated.

const KINDS = ['fix', 'feature', 'text', 'answer', 'plan', 'data', 'research'];
const ROLES = ['agent', 'general', 'operator'];
const CHECK_TYPES = ['test', 'cmd', 'file', 'grep', 'diff', 'judge', 'owner'];
const STATUSES = ['new', 'running', 'accepted', 'returned', 'failed', 'blocked'];
const EXECUTABLE = ['test', 'cmd', 'file', 'grep', 'diff'];

const PLACEHOLDERS = ['none', 'n/a', 'null', 'nothing', 'empty', '-', 'нет', 'ничего', 'пусто', 'нема'];
const ID_RE = /^[\w-]{4,40}$/;
const RESULT_REPORT_MAX = 2000;
const RESULT_TAIL_MAX = 400;
const QUOTE_MAX = 120;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const { isTest } = require('./mapparse');
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isExecutable = (type) => EXECUTABLE.includes(type);

// Deep copy of plain data, so the result never shares objects with the arguments.
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// JSON with object keys sorted at every level, so the same object always gives the same text.
function stableJson(v) {
  const sort = (x) => {
    if (Array.isArray(x)) return x.map(sort);
    if (isObj(x)) {
      const out = {};
      for (const k of Object.keys(x).sort()) out[k] = sort(x[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(sort(v));
}

function createCard(fields, { now = new Date(), rand = Math.random, agentOn = false } = {}) {
  const f = isObj(fields) ? fields : {};
  const ms = now.getTime().toString(36);
  const r = Math.min(Math.max(Number(rand()) || 0, 0), 0.999999);
  const suffix = Math.floor(r * 36 ** 4).toString(36).padStart(4, '0');
  const kind = KINDS.includes(f.kind) ? f.kind : 'feature';
  let role = f.role;
  if (role === undefined || role === null) {
    role = agentOn && ['fix', 'feature', 'data', 'research'].includes(kind) ? 'agent' : 'general';
  }
  const fixOrFeature = kind === 'fix' || kind === 'feature';
  const hasTestCommand = isNonEmptyStr(f.test_command);

  const items = (Array.isArray(f.items) ? f.items : []).map((raw, i) => {
    if (!isObj(raw)) return raw;
    const item = {
      n: raw.n === undefined ? i + 1 : raw.n,
      text: raw.text,
      quote: raw.quote,
      check: clone(raw.check),
      status: 'open',
      evidence: '',
      extra_checks: Array.isArray(raw.extra_checks) ? clone(raw.extra_checks) : [],
    };
    // Project rule: fix/feature with a test command and a judge check also get a test check.
    if (fixOrFeature && hasTestCommand && isObj(raw.check) && raw.check.type === 'judge' && item.extra_checks.length === 0) {
      item.extra_checks = [{ type: 'test', value: '' }];
    }
    return item;
  });

  return {
    id: `c${ms}${suffix}`,
    parent: f.parent === undefined ? null : clone(f.parent),
    round: 1,
    owner_words: typeof f.owner_words === 'string' ? f.owner_words : '',
    kind,
    role,
    goal: typeof f.goal === 'string' ? f.goal : '',
    items,
    paths: clone(Array.isArray(f.paths) ? f.paths : []),
    facts: clone(Array.isArray(f.facts) ? f.facts : []),
    analogs: clone(Array.isArray(f.analogs) ? f.analogs : []),
    test_command: typeof f.test_command === 'string' ? f.test_command : '',
    do_not_touch: clone(Array.isArray(f.do_not_touch) ? f.do_not_touch : []),
    assumptions: clone(Array.isArray(f.assumptions) ? f.assumptions : []),
    excluded: clone(Array.isArray(f.excluded) ? f.excluded : []),
    budget: f.budget === undefined ? null : clone(f.budget),
    // the owner's request parts the brief did not take (owner-facing line, kept on the card for a resume)
    lost_line: typeof f.lost_line === 'string' ? f.lost_line : '',
    result: null,
    verdict: null,
    status: 'new',
    createdAt: now.toISOString(),
  };
}

// Returns { ok, errors: [{ field, message }] }. Never throws, whatever the input is.
function validateCard(card, { maxRounds = 2 } = {}) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  if (!isObj(card)) {
    err('card', 'card must be an object');
    return { ok: false, errors };
  }

  if (typeof card.id !== 'string' || !ID_RE.test(card.id)) err('id', 'bad id');
  if (!isNonEmptyStr(card.owner_words)) err('owner_words', 'owner_words must be a non-empty string');

  if (!isNonEmptyStr(card.goal)) {
    err('goal', 'goal is empty');
  } else if (PLACEHOLDERS.includes(card.goal.trim().toLowerCase().replace(/[.!\s]+$/, ''))) {
    err('goal', 'goal is a placeholder');
  }

  if (!KINDS.includes(card.kind)) err('kind', 'unknown kind');
  if (!ROLES.includes(card.role)) err('role', 'unknown role');
  if (!STATUSES.includes(card.status)) err('status', 'unknown status');
  if (!Number.isInteger(card.round) || card.round < 1 || card.round > maxRounds + 1) {
    err('round', `round must be an integer from 1 to ${maxRounds + 1}`);
  }

  if (!Array.isArray(card.items) || card.items.length === 0) {
    err('items', 'items must be a non-empty array');
  } else {
    const seen = new Set();
    card.items.forEach((item, i) => {
      const p = `items[${i}]`;
      if (!isObj(item)) {
        err(p, 'item must be an object');
        return;
      }
      if (!Number.isInteger(item.n) || item.n <= 0) err(`${p}.n`, 'n must be a positive integer');
      else if (seen.has(item.n)) err(`${p}.n`, 'duplicate n');
      else seen.add(item.n);
      if (!isNonEmptyStr(item.text)) err(`${p}.text`, 'text must be a non-empty string');
      if (!isNonEmptyStr(item.quote)) err(`${p}.quote`, 'quote must be a non-empty string');
      checkCheck(item.check, `${p}.check`, errors, true);
      if (item.extra_checks !== undefined) {
        if (!Array.isArray(item.extra_checks)) {
          err(`${p}.extra_checks`, 'extra_checks must be an array');
        } else {
          item.extra_checks.forEach((c, j) => checkCheck(c, `${p}.extra_checks[${j}]`, errors, true));
        }
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

// Checks one check object: type from the list, value shape by type.
function checkCheck(check, p, errors, required) {
  const err = (field, message) => errors.push({ field, message });
  if (!isObj(check)) {
    if (required) err(p, 'check must be an object');
    return;
  }
  if (!CHECK_TYPES.includes(check.type)) {
    err(`${p}.type`, 'unknown check type');
    return;
  }
  const v = check.value;
  const vp = `${p}.value`;
  switch (check.type) {
    case 'test':
      if (v !== undefined && typeof v !== 'string') err(vp, 'test value must be a string or absent');
      break;
    case 'cmd':
    case 'file':
    case 'judge':
      if (!isNonEmptyStr(v)) err(vp, `${check.type} value must be a non-empty string`);
      break;
    case 'owner':
      if (v !== undefined && typeof v !== 'string') err(vp, 'owner value must be a string or absent');
      break;
    case 'grep':
      if (!isObj(v)) {
        err(vp, 'grep value must be an object');
        break;
      }
      if (!isNonEmptyStr(v.path)) err(`${vp}.path`, 'path must be a non-empty string');
      if (!isNonEmptyStr(v.pattern)) err(`${vp}.pattern`, 'pattern must be a non-empty string');
      if (v.expect !== 'present' && v.expect !== 'absent') err(`${vp}.expect`, 'expect must be present or absent');
      break;
    case 'diff': {
      if (!isObj(v)) {
        err(vp, 'diff value must be an object');
        break;
      }
      const listOk = (a) => Array.isArray(a) && a.length > 0 && a.every(isNonEmptyStr);
      const hasOnly = v.only !== undefined;
      const hasUntouched = v.untouched !== undefined;
      if (hasOnly === hasUntouched) {
        err(vp, 'diff value needs exactly one of only or untouched');
      } else if (hasOnly && !listOk(v.only)) {
        err(`${vp}.only`, 'only must be a non-empty array of strings');
      } else if (hasUntouched && !listOk(v.untouched)) {
        err(`${vp}.untouched`, 'untouched must be a non-empty array of strings');
      }
      break;
    }
    default:
      break;
  }
}

const ROLE_HEADERS = {
  executor: 'ROLE: executor. Do the task in the project files, inside the scope below.',
  checker: 'ROLE: checker. Check the work against the items below. Do not change any file. Give PASS, FAIL or UNCLEAR for each item, with evidence.',
};

const pathKey = (p) => str(p).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
const str = (v) => (v === undefined || v === null ? '' : String(v));

// Text for the worker. Same role -> same first bytes, so the model cache can be reused.
function render(card, role) {
  if (!Object.prototype.hasOwnProperty.call(ROLE_HEADERS, role)) throw new Error(`unknown role: ${role}`);
  const c = isObj(card) ? card : {};
  const isChecker = role === 'checker';
  const out = [ROLE_HEADERS[role]];
  const section = (title, lines) => {
    if (lines.length) out.push('', `${title}:`, ...lines);
  };
  const list = (arr) => (Array.isArray(arr) ? arr.map((x) => `- ${str(x)}`) : []);
  // Second and later rounds: the reasons of the failed round go first, under their own title (the excluded list is not shown again).
  if (!isChecker && Array.isArray(c.excluded) && c.excluded.length) {
    out.push('', `PREVIOUS ATTEMPT FAILED (round ${str(c.round - 1)}). Your earlier edits are still in the files. Fix exactly these:`, ...list(c.excluded));
  }

  if (isNonEmptyStr(c.owner_words)) {
    if (c.context_only === true) out.push('', 'owner_words (reference only, not your task; do only the items below):', c.owner_words);
    else out.push('', 'owner_words:', c.owner_words);
  }
  if (isNonEmptyStr(c.kind)) out.push('', `kind: ${c.kind}`);
  if (isNonEmptyStr(c.goal)) out.push('', 'goal:', c.goal);

  if (Array.isArray(c.items) && c.items.length) {
    const lines = [];
    for (const it of c.items) {
      if (!isObj(it)) continue;
      lines.push(`${str(it.n)}. ${str(it.text)}`);
      lines.push(`   quote: ${str(it.quote)}`);
      lines.push(`   check: ${checkLine(it.check)}`);
      if (Array.isArray(it.extra_checks)) {
        for (const e of it.extra_checks) lines.push(`   extra check: ${checkLine(e)}`);
      }
    }
    if (!isChecker) out.push('', 'check = how the hub will verify the item after you finish; do not ask the owner because of it');
    section('items', lines);
  }

  section('paths', list(c.paths));
  section('facts', Array.isArray(c.facts) ? c.facts.map((f) => `- ${str(f && f.file)}:${str(f && f.line)} — ${str(f && f.text)}`) : []);
  if (isNonEmptyStr(c.test_command)) out.push('', 'test_command:', c.test_command);
  section('do_not_touch', list(c.do_not_touch));
  section('assumptions', list(c.assumptions));
  return out.join('\n');
}

function checkLine(check) {
  if (!isObj(check)) return '';
  const v = check.value;
  let text = '';
  if (v === undefined || v === null || v === '') text = '';
  else if (typeof v === 'object') text = stableJson(v);
  else text = String(v);
  return text ? `${str(check.type)}: ${text}` : str(check.type);
}

// Keeps only well-formed check records from a result.
function cleanChecks(checks) {
  if (!Array.isArray(checks)) return [];
  const out = [];
  for (const c of checks) {
    if (!isObj(c) || !Number.isInteger(c.n) || c.n < 0 || !CHECK_TYPES.includes(c.type)) continue;
    const ok = c.ok === true || c.ok === false ? c.ok : null;
    const rec = { n: c.n, type: c.type, ok, tail: str(c.tail).slice(-RESULT_TAIL_MAX) };
    if (isNonEmptyStr(c.name)) rec.name = c.name;
    if (c.proof === true) rec.proof = true;
    out.push(rec);
  }
  return out;
}

// Returns a new card with result filled from the worker's event data.
function applyResult(card, result) {
  const r = isObj(result) ? result : {};
  const uniq = (arr) => [...new Set((Array.isArray(arr) ? arr : []).filter(isNonEmptyStr))];
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
  const next = clone(isObj(card) ? card : {});
  // A general card answers the owner: its report is kept whole. Other reports are cut.
  const report = str(r.report);
  next.result = {
    report: next.role === 'general' ? report : report.slice(0, RESULT_REPORT_MAX),
    files_changed: uniq(r.files_changed),
    tests_added: uniq(r.tests_added),
    checks: cleanChecks(r.checks),
    seconds: num(r.seconds),
    steps: num(r.steps),
  };
  return next;
}

// the card's own proof with no new test. The project tests were red when the card started (baseline false), are
// green now, and the card changed a file that is not a test; no existing test file was changed or deleted (a new one is fine).
// A card with one item: that item. With more: the one item that a failed test name or test file name (without .test/.spec)
// of the start run is named in (text, quote or check value); exactly one such item, or none.
function redGreenItems(card, checks, changedFiles, items) {
  const roll = isObj(card.roll) ? card.roll : {};
  if (roll.baseline !== false) return new Set();
  if (!checks.some((x) => x.n === 0 && x.type === 'test' && x.ok === true)) return new Set();
  if (!changedFiles.some((p) => !isTest(p))) return new Set();
  const files = isObj(roll.files) ? roll.files : {};
  for (const p of changedFiles.filter((f) => isTest(f))) {
    const e = files[p];
    // a file the card did not start with is a new test; anything else (changed, unknown) is an existing test
    if (!isObj(e) || e.orig_unknown === true || e.orig !== null) return new Set();
  }
  if (items.length === 1) return new Set([items[0].n]);
  const names = (Array.isArray(roll.baselineNames) ? roll.baselineNames : []).map((x) => str(x).toLowerCase()).filter((x) => x.length > 0);
  const hit = items.filter((it) => {
    const text = [it.text, it.quote, isObj(it.check) ? it.check.value : ''].map((x) => str(x)).join(' ').toLowerCase();
    return names.some((nm) => text.includes(nm));
  });
  return hit.length === 1 ? new Set([hit[0].n]) : new Set();
}

// Verdict from code checks plus the checker's items. Does not mutate the card.
// An item is done by code only with its own proof: a new or changed test that is red on the original and green now,
// and changed files. A proven checker PASS counts too: its quote is in a changed file (with no changes: any proven quote).
function computeVerdict(card, checkerItems = [], { sideEffects = [] } = {}) {
  const c = isObj(card) ? card : {};
  const checks = cleanChecks(c.result && c.result.checks);
  const changedFiles = (c.result && Array.isArray(c.result.files_changed) ? c.result.files_changed : [])
    .filter(isNonEmptyStr).map(pathKey);
  const cItems = Array.isArray(checkerItems) ? checkerItems.filter(isObj) : [];
  const commonRed = checks.some((x) => x.n === 0 && x.ok === false);
  // A test proves an item only when the card has one item: with more, each item needs its own checker PASS.
  const oneItem = (Array.isArray(c.items) ? c.items.filter(isObj) : []).length === 1;
  const redGreen = redGreenItems(c, checks, changedFiles, Array.isArray(c.items) ? c.items.filter(isObj) : []);
  const items = [];

  for (const item of Array.isArray(c.items) ? c.items : []) {
    if (!isObj(item)) continue;
    const n = item.n;
    const main = isObj(item.check) ? item.check : {};
    const extras = Array.isArray(item.extra_checks) ? item.extra_checks.filter(isObj) : [];
    if (main.type === 'owner') {
      items.push({ n, status: 'unchecked', by: 'none', evidence: '' });
      continue;
    }
    const required = [];
    if (isExecutable(main.type)) required.push(main.type);
    for (const e of extras) if (isExecutable(e.type)) required.push(e.type);

    const cf = cItems.find((x) => x.n === n);
    const checkerFail = !!cf && cf.status === 'fail' && cf.proven === true;
    const checkerPass = !!cf && cf.status === 'pass' && cf.proven === true
      && (changedFiles.length === 0 || changedFiles.includes(pathKey(cf.file)));
    const mine = checks.filter((x) => x.n === n && required.includes(x.type));
    const bad = mine.find((x) => x.ok === false);
    const reqOk = required.every((t) => mine.some((x) => x.type === t && x.ok === true));
    const proof = oneItem ? checks.filter((x) => x.n === n && x.proof === true && x.ok === true).pop() : undefined;

    if (bad) {
      items.push({ n, status: 'failed', by: 'code', evidence: bad.tail });
    } else if (checkerFail) {
      // a proven FAIL against green checks is disputed: the files stay, the owner decides
      const note = str(cf.note);
      if (!commonRed && reqOk) {
        items.push({ n, status: 'disputed', by: 'checker', evidence: `${str(cf.evidence)}${note ? ` — ${note}` : ''}` });
      } else {
        items.push({ n, status: 'failed', by: 'checker', evidence: str(cf.evidence) });
      }
    } else if (!commonRed && reqOk && required.length > 0 && changedFiles.length > 0 && proof) {
      items.push({ n, status: 'done', by: 'code', evidence: proof.tail });
    } else if (!commonRed && redGreen.has(n) && (required.length === 0 || reqOk)) {
      items.push({ n, status: 'done', by: 'code', evidence: '', proof: 'redgreen' });
    } else if (!commonRed && checkerPass) {
      items.push({ n, status: 'done', by: 'checker', evidence: str(cf.evidence) });
    } else {
      // the checks ran green but there is no proof of this item: the owner is told so
      items.push({ n, status: 'unchecked', by: 'none', evidence: '', reason: !commonRed && reqOk && required.length > 0 ? 'no_proof' : '' });
    }
  }

  const blockers = checks
    .filter((x) => x.n === 0 && x.ok === false)
    .map((x) => `${x.name || x.type}: ${x.tail}`);

  const itemList = Array.isArray(c.items) ? c.items.filter(isObj) : [];
  const verdictItems = items;
  const allOwner = itemList.length > 0 && itemList.every((it) => isObj(it.check) && it.check.type === 'owner');
  const needsCode = itemList.filter((it) => {
    const m = isObj(it.check) ? it.check : {};
    const ex = Array.isArray(it.extra_checks) ? it.extra_checks.filter(isObj) : [];
    return isExecutable(m.type) || ex.some((e) => isExecutable(e.type));
  }).map((it) => it.n);
  const accepted = itemList.length > 0
    && blockers.length === 0
    && !verdictItems.some((v) => v.status === 'failed' || v.status === 'disputed')
    && needsCode.every((n) => verdictItems.some((v) => v.n === n && v.status === 'done'))
    && (verdictItems.some((v) => v.status === 'done') || allOwner);

  return {
    items: verdictItems,
    side_effects: (Array.isArray(sideEffects) ? sideEffects : []).filter(isNonEmptyStr),
    blockers,
    accepted,
  };
}

// Returns a new card with the verdict stored and item status/evidence taken from it.
function applyVerdict(card, verdict) {
  const next = clone(isObj(card) ? card : {});
  const v = isObj(verdict) ? verdict : {};
  next.verdict = clone(v);
  const byN = new Map((Array.isArray(v.items) ? v.items : []).filter(isObj).map((x) => [x.n, x]));
  if (Array.isArray(next.items)) {
    for (const it of next.items) {
      if (!isObj(it) || !byN.has(it.n)) continue;
      const src = byN.get(it.n);
      it.status = str(src.status) || it.status;
      it.evidence = str(src.evidence);
    }
  }
  return next;
}

const PHRASES = {
  Russian: {
    summary: (x, y) => `Сделано ${x} из ${y}.`,
    test: 'сделано, проверено тестом',
    cmd: 'проверено командой',
    code: 'проверено кодом',
    checker: 'проверено чтением',
    partial: 'сделано частично, не принято',
    failed: 'не сделал: ',
    unchecked: 'не проверено, посмотри сам: ',
    notStarted: 'не начинал',
    blockers: 'Не принято: ',
    assumptions: 'Решил сам: ',
    files: 'Что менял: ',
    checkerNoRun: 'проверено чтением кода, не запуском',
    already: 'уже было',
    disputed: 'спорно: ',
    noProof: 'тесты и раньше были зелёными, посмотри сам',
    notProven: 'не проверено, посмотри сам',
    redGreen: 'сделано, проверено тестом: был красный, стал зелёный',
  },
  Ukrainian: {
    summary: (x, y) => `Зроблено ${x} з ${y}.`,
    test: 'зроблено, перевірено тестом',
    cmd: 'перевірено командою',
    code: 'перевірено кодом',
    checker: 'перевірено читанням',
    partial: 'зроблено частково, не прийнято',
    failed: 'не зробив: ',
    unchecked: 'не перевірено, подивись сам: ',
    notStarted: 'не починав',
    blockers: 'Не прийнято: ',
    assumptions: 'Вирішив сам: ',
    files: 'Що змінював: ',
    checkerNoRun: 'перевірено читанням коду, не запуском',
    already: 'вже було',
    disputed: 'спірно: ',
    noProof: 'тести й раніше були зеленими, подивись сам',
    notProven: 'не перевірено, подивись сам',
    redGreen: 'зроблено, перевірено тестом: був червоний, став зелений',
  },
  English: {
    summary: (x, y) => `Done ${x} of ${y}.`,
    test: 'done, verified by test',
    cmd: 'verified by command',
    code: 'verified by code',
    checker: 'verified by reading',
    partial: 'done partly, not accepted',
    failed: 'not done: ',
    unchecked: 'not verified, check it yourself: ',
    notStarted: 'not started',
    blockers: 'Not accepted: ',
    assumptions: 'Decided myself: ',
    files: 'Changed: ',
    checkerNoRun: 'verified by reading the code, not run',
    already: 'already done before',
    disputed: 'disputed: ',
    noProof: 'the tests were green before too, check it yourself',
    notProven: 'not verified, check it yourself',
    redGreen: 'done, checked by a test: it was red, now it is green',
  },
};

// Final owner-facing lines. Only code-proven items get the "done" wording.
function finalLines(cards, { language = 'Russian' } = {}) {
  const P = Object.prototype.hasOwnProperty.call(PHRASES, language) ? PHRASES[language] : PHRASES.English;
  const list = (Array.isArray(cards) ? cards : []).filter(isObj);

  let total = 0;
  let doneCount = 0;
  const body = [];
  for (const card of list) {
    const verdictBy = new Map((card.verdict && Array.isArray(card.verdict.items) ? card.verdict.items : []).filter(isObj).map((x) => [x.n, x]));
    const blockers = card.verdict && Array.isArray(card.verdict.blockers) ? card.verdict.blockers : [];
    const notAccepted = blockers.length > 0 && card.status !== 'accepted';
    const changedCount = card.result && Array.isArray(card.result.files_changed) ? card.result.files_changed.length : 0;
    const items = Array.isArray(card.items) ? card.items.filter(isObj) : [];
    for (const it of items) {
      total += 1;
      const v = verdictBy.get(it.n);
      const check = isObj(it.check) ? it.check : {};
      const extras = Array.isArray(it.extra_checks) ? it.extra_checks.filter(isObj) : [];
      const exec = [check, ...extras].find((x) => isExecutable(x.type));
      const quote = str(it.quote).replace(/\s+/g, ' ').trim().slice(0, QUOTE_MAX);
      let text;
      if (it.status === 'done' && v && v.status === 'done' && (v.by === 'code' || v.by === 'checker')) {
        doneCount += 1;
        let phrase;
        if (v.proof === 'redgreen') phrase = P.redGreen;
        else if (v.by === 'checker') phrase = card.test_command ? P.checker : P.checkerNoRun;
        else if (exec && exec.type === 'test') phrase = P.test;
        else if (exec && exec.type === 'cmd') phrase = P.cmd;
        else phrase = P.code;
        // Card not accepted: the word "done" is replaced by the partial wording.
        if (notAccepted) {
          const rest = phrase === P.test ? phrase.slice(phrase.indexOf(',') + 2) : phrase;
          phrase = `${P.partial}, ${rest}`;
        } else if (v.by === 'checker' && changedCount === 0) {
          phrase = `${P.already}, ${phrase}`;
        }
        text = phrase;
      } else if (it.status === 'failed') {
        text = P.failed + str(it.evidence);
      } else if (it.status === 'disputed') {
        text = P.disputed + str(it.evidence);
      } else if (v && v.reason === 'no_proof') {
        // the phrase about green tests before the card is for a card whose tests were green at its start only
        text = card.roll && card.roll.baseline === true ? P.noProof : P.notProven;
      } else if (it.status === 'open' && card.status === 'new' && !card.verdict) {
        text = P.notStarted;
      } else {
        const shown = check.type === 'owner' ? str(check.value) : str(it.evidence);
        text = P.unchecked + shown;
      }
      body.push(total + '. ' + quote + ': ' + text);
    }
    if (blockers.length) body.push(P.blockers + blockers.join('; '));
  }

  const lines = [P.summary(doneCount, total), ...body];
  const assumptions = [];
  const files = [];
  for (const card of list) {
    if (Array.isArray(card.assumptions)) assumptions.push(...card.assumptions.map(str));
    if (card.result && Array.isArray(card.result.files_changed)) files.push(...card.result.files_changed.filter(isNonEmptyStr));
  }
  if (assumptions.length) lines.push(P.assumptions + assumptions.join('; '));
  const uniqFiles = [...new Set(files)];
  if (uniqFiles.length) lines.push(P.files + uniqFiles.join(', '));
  return lines;
}

module.exports = {
  KINDS,
  ROLES,
  CHECK_TYPES,
  STATUSES,
  EXECUTABLE,
  createCard,
  validateCard,
  render,
  applyResult,
  computeVerdict,
  applyVerdict,
  finalLines,
};
