// a report must rest on checks of the files as they are. In a live run the report said "no errors, exit code 0,
// 22 tests" while the delivered script ended with code 1 and there were 32 tests: the last edit was never run again.
// The hub keeps which check commands ran and whether the code changed after them. Pure functions, no model calls.

const { parseCommand } = require('./runcmd');
const { isTestPath } = require('./agentboost');

const TEMP = /\.tmp(\.|$)/i; // a scratch file of the agent: nothing run with it is a check
const test = (family, whole, more = {}) => ({ type: 'test', family, whole, files: [], dirs: [], ...more });
const BUILD = { type: 'build' };

/** Positional arguments: not a flag and not the value of a flag of [valued]. */
function positional(args, valued) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--') continue;
    if (args[i].startsWith('-')) { if (valued.test(args[i])) i += 1; } else out.push(args[i]);
  }
  return out;
}
const isDir = (p) => /[\\/]$/.test(p) || p === '.' || p.includes('*') || !/\.[A-Za-z0-9]+$/.test(p);
const flag = (args, re) => args.some((a) => re.test(a));
/** A test run over [paths]: whole when nothing filters it and it names no single file. */
function testRun(family, paths, filtered) {
  const files = paths.filter((x) => !isDir(x));
  return test(family, !filtered && !files.length, { files, dirs: paths.filter(isDir) });
}
/** A script of the project run by its path; null when there is no such file now. */
function script(file, family, exists) {
  if (!file || !exists(file)) return null;
  return isTestPath(file) || /(^|[\\/_.-])tests?([\\/_.-]|$)/i.test(file) ? test(family, false, { files: [file] }) : { type: 'run', files: [file] };
}

/**
 * What kind of check a command is: tests, a build or a lint, or a run of a project file that exists. null for all the
 * rest (file commands, one-off -e/-c code, scratch files, looking around): the hub does not repeat or mention those.
 */
function checkKind(command, exists = () => true) {
  const argv = parseCommand(command).argv;
  if (!argv || argv.some((x) => TEMP.test(x.replace(/^.*[\\/]/, '')))) return null;
  let tool = argv[0].replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  let args = argv.slice(1);
  if (tool === 'npx') { tool = String(args[0] || '').toLowerCase(); args = args.slice(1); }
  const first = args.find((x) => !x.startsWith('-')) || '';
  const rest = args.slice(args.indexOf(first) + 1);
  if (tool === 'node') {
    if (flag(args, /^(-e|-p|--eval|--print)(=|$)/)) return null;
    if (args.includes('--test')) {
      return testRun('node', positional(args, /^(--test-(name-pattern|skip-pattern|reporter|reporter-destination|concurrency|timeout|shard)|--require|--import)$/), flag(args, /^--test-(name-pattern|skip-pattern|only|shard)/));
    }
    if (args.includes('--check')) return first && exists(first) ? BUILD : null;
    return script(first, 'node', exists);
  }
  if (/^(python[\d.]*|py|pytest)$/.test(tool)) {
    let mod = tool === 'pytest' ? 'pytest' : '';
    let tail = args;
    if (!mod) {
      if (args.includes('-c')) return null;
      const m = args.indexOf('-m');
      if (m < 0) return script(first, 'python', exists);
      mod = args[m + 1] || '';
      tail = args.slice(m + 2);
    }
    if (mod === 'pytest') return testRun('python', positional(tail, /^(-k|-m|-p|-c|-o|--maxfail|--tb|--rootdir)$/), flag(tail, /^(-k|-m|--lf|--last-failed)/));
    if (mod === 'unittest') {
      const pos = positional(tail, /^(-k|-s|-p|-t)$/);
      const discover = !pos.length || pos[0] === 'discover';
      const s = tail.indexOf('-s');
      const dirs = s >= 0 && tail[s + 1] ? [tail[s + 1]] : pos.slice(1, 2);
      return test('python', discover && !flag(tail, /^(-k|-p|--pattern)/), { files: discover ? [] : pos, dirs: discover ? dirs : [] });
    }
    return /^(py_compile|compileall|mypy|ruff|flake8|pylint)$/.test(mod) ? BUILD : null;
  }
  if (/^(npm|yarn|pnpm)$/.test(tool)) {
    const name = first === 'run' || first === 'run-script' ? rest.find((x) => !x.startsWith('-')) || '' : first;
    if (/^(t|test)(:|$)/.test(name)) return test('node', !args.includes('--') && !name.includes(':'));
    return /^(build|lint|check|typecheck|type-check|tsc|compile)(:|$)/.test(name) ? BUILD : null;
  }
  if (/^(jest|vitest|mocha)$/.test(tool)) return testRun('node', positional(args, /^(-t|-g|--grep|--testNamePattern|--config|--reporter)$/).filter((x) => x !== 'run'), flag(args, /^(-t|-g|--grep|--testNamePattern|--onlyChanged)/));
  if (tool === 'go') {
    if (first === 'test') return test('go', !flag(args, /^-run/) && rest.every((x) => x.startsWith('-') || x === './...'));
    return first === 'build' || first === 'vet' ? BUILD : null;
  }
  if (tool === 'cargo') {
    if (first === 'test') return test('rust', !positional(rest, /^(-p|--package|--features|--manifest-path)$/).length);
    return /^(build|check|clippy)$/.test(first) ? BUILD : null;
  }
  if (tool === 'flutter' || tool === 'dart') {
    if (first === 'test') return testRun('dart', positional(rest, /^(--name|--plain-name|--tags|-n|-N|-t|-r|--reporter)$/), flag(rest, /^(--name|--plain-name|--tags|-n$|-N$|-t$)/));
    return /^(analyze|build|compile)$/.test(first) ? BUILD : null;
  }
  if (tool === 'dotnet') return first === 'test' ? test('dotnet', !flag(args, /^--filter/)) : first === 'build' ? BUILD : null;
  if (/^(mvnw?|gradlew?)$/.test(tool)) {
    if (args.some((x) => /(^|:)test$/.test(x))) return test('jvm', !flag(args, /^(-Dtest|--tests)/));
    return args.some((x) => /(^|:)(build|package|verify|compile|assemble|check|lint)\w*$/.test(x)) ? BUILD : null;
  }
  if (tool === 'ctest') return test('c', !flag(args, /^-(R|E|L)/));
  if (tool === 'make') return /^(test|check)$/.test(first) ? test('*', true) : !first || /^(all|build|lint|compile)$/.test(first) ? BUILD : null;
  if (/^(tsc|eslint|ruff|flake8|mypy|pylint)$/.test(tool)) return BUILD;
  if (tool === 'deno' || tool === 'bun') return first === 'test' ? testRun('node', positional(rest, /^(--filter|-t)$/), flag(rest, /^(--filter|-t$)/)) : script(first === 'run' ? rest.find((x) => !x.startsWith('-')) : first, 'node', exists);
  if (/^(bash|sh|pwsh|powershell|ruby|php)$/.test(tool)) return flag(args, /^(-c|-e|-r|-command)$/i) ? null : script(first, '*', exists);
  return /[\\/]/.test(argv[0]) ? script(argv[0], '*', exists) : null;
}

// a report is text about the work: editing it does not make the checks of the code old
const isReport = (p) => /\.(md|markdown|rst)$/i.test(String(p)) || /(^|[\\/])(report|отч[её]т|звіт|zvit|otchet)[^\\/]*\.txt$/i.test(String(p));

const COUNT_RE = [/\bRan (\d+) tests?\b/g, /^[#ℹ]\s*(?:tests|pass)\s+(\d+)/gm, /\b(\d+) passed\b/g];
const CLAIM_RE = /(?<![\p{L}\p{N}.])(\d+)\s+(?:unit[- ]?)?(?:тест(?:а|ов|ів|и|ы)?|tests?)(?![\p{L}])/giu;
const CLEAN_RE = /(код(?:ом)?(?: выхода| виходу| возврата)?|exit(?: code)?)\s*[:=—-]?\s*0(?!\d)|ошибок не (?:найдено|обнаружено)|помилок не (?:знайдено|виявлено)|no errors(?: were)? found/i;

const TEXTS = {
  Russian: { head: 'Проверка перед сдачей (пишет OfflineForeman):', more: (n) => `и ещё ${n}`, ran: (l, c) => `- \`${l}\`: перезапущена после последней правки, ${c}`, last: (l, c) => `- \`${l}\`: последний запуск, ${c}`, stale: (l) => `- \`${l}\`: после последней правки не перезапускалась, результат не проверен`, code: (c) => (c === 0 ? 'код 0' : c === null ? 'не закончилась вовремя' : `код ${c} (ОШИБКА)`), tests: (f, a, b) => `- в ${f} указано тестов: ${a}, а последний запуск дал: ${b}`, clean: (f, l) => `- в ${f} сказано, что ошибок нет или код 0, а \`${l}\` завершается ошибкой`, bad: 'Всё, что выше говорит об успехе, этим не подтверждается.' },
  Ukrainian: { head: 'Перевірка перед здачею (пише OfflineForeman):', more: (n) => `і ще ${n}`, ran: (l, c) => `- \`${l}\`: перезапущена після останньої правки, ${c}`, last: (l, c) => `- \`${l}\`: останній запуск, ${c}`, stale: (l) => `- \`${l}\`: після останньої правки не перезапускалася, результат не перевірено`, code: (c) => (c === 0 ? 'код 0' : c === null ? 'не закінчилася вчасно' : `код ${c} (ПОМИЛКА)`), tests: (f, a, b) => `- у ${f} вказано тестів: ${a}, а останній запуск дав: ${b}`, clean: (f, l) => `- у ${f} сказано, що помилок немає або код 0, а \`${l}\` завершується помилкою`, bad: 'Усе, що вище говорить про успіх, цим не підтверджується.' },
  English: { head: 'Check before delivery (by the hub):', more: (n) => `and ${n} more`, ran: (l, c) => `- \`${l}\`: run again after the last edit, ${c}`, last: (l, c) => `- \`${l}\`: last run, ${c}`, stale: (l) => `- \`${l}\`: not run again after the last edit, its result is not checked`, code: (c) => (c === 0 ? 'exit code 0' : c === null ? 'did not finish in time' : `exit code ${c} (ERROR)`), tests: (f, a, b) => `- ${f} gives the number of tests as ${a}, the last run had ${b}`, clean: (f, l) => `- ${f} says there are no errors or the exit code is 0, but \`${l}\` ends with an error`, bad: 'What is said above about success is not confirmed by this.' },
};

/**
 * The check commands of one run. read(path) gives the text of a project file. opts: exists(path) - a project file is
 * there now; testCommand - the project test command (ws_test).
 */
function createCheckLedger(read, { exists = () => true, testCommand = '' } = {}) {
  const checks = new Map(); // key -> {tool, args, kind, label, ver, seq, code, ok, everOk, output, byHub}
  const reports = new Set(); // report files the agent created
  let ver = 0; // changes of the code
  let seq = 0;
  let wholeMs = null; // how long the whole test suite took last time
  const partial = new Set(); // the different parts of the suite run one at a time since the last whole run

  function noteEdit(edit) {
    if (!edit) return;
    if (isReport(edit.path)) { if (edit.created) reports.add(edit.path); } else ver += 1;
  }

  const inCwd = (cwd) => (p) => exists(cwd ? `${cwd}/${p}` : p);
  function kindOf(tool, command, cwd) {
    if (tool === 'ws_test') return test(checkKind(testCommand, () => true)?.family || '*', true);
    if (testCommand && command === testCommand.trim()) return test(checkKind(command, inCwd(cwd))?.family || '*', true);
    return checkKind(command, inCwd(cwd));
  }

  /** Records a run of a check. Returns a hint for the agent when it runs the tests part by part, else ''. */
  function noteRun(tool, args, r, byHub = false, ms = null) {
    if ((tool !== 'ws_run' && tool !== 'ws_test') || !r || r.denied) return '';
    const command = tool === 'ws_test' ? '' : String((args || {}).command || '').trim();
    const cwd = String((args || {}).cwd || '').replace(/^\.?$/, '');
    const kind = kindOf(tool, command, cwd);
    if (!kind) return '';
    const output = String(r.result || '');
    const m = /exit code (-?\d+)/.exec(output);
    if (tool === 'ws_run' && !m && !/^timed out/.test(output)) return ''; // not run at all: refused by the parser or the settings
    // the same check asked more or less talkative is one check
    const key = `${tool} ${command.replace(/\s+(-v|-q|--verbose|--quiet)(?=\s|$)/g, '').replace(/\s+/g, ' ')} ${cwd}`;
    const prev = checks.get(key);
    checks.delete(key); // the newest is last
    seq += 1;
    checks.set(key, { tool, args: args || {}, kind, cwd, label: command || 'ws_test', ver, seq, ok: Boolean(r.ok), code: r.timedOut || /^timed out/.test(output) ? null : m ? Number(m[1]) : r.ok ? 0 : 1, everOk: Boolean(r.ok) || Boolean(prev && prev.everOk), output, byHub });
    if (kind.type !== 'test' || byHub) return '';
    if (kind.whole) { partial.clear(); if (ms !== null) wholeMs = ms; return ''; }
    const size = partial.size;
    partial.add(key);
    if (partial.size === size || partial.size % 4 !== 3 || (wholeMs !== null && wholeMs > 60000)) return '';
    const takes = wholeMs === null ? '' : ` It takes ${Math.max(1, Math.round(wholeMs / 1000))} s.`;
    return `[hub] You are running the tests part by part. Run the whole test suite once instead (ws_test or the full test command).${takes}`;
  }

  // a green run of the whole suite on the files as they are answers for its parts: -k, one file
  const under = (file, dirs) => !dirs.length || dirs.some((d) => d === '.' || d.includes('*') || file.startsWith(`${d.replace(/[\\/]+$/, '')}/`) || !/[\\/]/.test(file));
  const covered = (c) => c.kind.type === 'test' && !c.kind.whole && [...checks.values()].some((w) => w.kind.type === 'test' && w.kind.whole && w.ok
    && ((w.seq > c.seq && w.ver >= c.ver) || (w.ver === ver && c.ver < ver)) && w.cwd === c.cwd && (w.kind.family === '*' || c.kind.family === '*' || w.kind.family === c.kind.family)
    && c.kind.files.every((f) => under(f, w.kind.dirs)));
  // a file that is gone (moved, removed, a scratch one) has nothing left to check
  const missing = (c, f) => /\.(c|m)?[jt]sx?$|\.(py|dart|sh|rb|php|ps1)$/i.test(f) && !inCwd(c.cwd)(f);
  const gone = (c) => (c.kind.files || []).some((f) => missing(c, f.split('::')[0]));
  const all = () => [...checks.values()].filter((c) => !covered(c) && !gone(c));
  /** Drops the runs of one tool: someone else answers for it (the gate runs the project tests itself). */
  function forget(tool) {
    for (const [key, c] of checks) if (c.tool === tool) checks.delete(key);
  }
  const stale = () => all().filter((c) => c.ver < ver);
  const broken = () => all().filter((c) => c.ver === ver && !c.ok && c.everOk);

  /** What the report files of the agent claim against the last runs: [{kind, file, ...}]. */
  function mismatches() {
    const fresh = all().filter((c) => c.ver === ver);
    const counts = new Set(fresh.flatMap((c) => COUNT_RE.flatMap((re) => [...c.output.matchAll(re)].map((m) => Number(m[1])))));
    const failed = fresh.find((c) => !c.ok);
    const out = [];
    for (const file of reports) {
      let text = '';
      try { text = String(read(file) || ''); } catch { continue; }
      const claimed = [...text.matchAll(CLAIM_RE)].map((m) => Number(m[1]));
      if (claimed.length && counts.size && !claimed.some((n) => counts.has(n))) out.push({ kind: 'tests', file, claimed: Math.max(...claimed), real: Math.max(...counts) });
      if (failed && CLEAN_RE.test(text)) out.push({ kind: 'clean', file, label: failed.label });
    }
    return out;
  }

  const lineOf = (t, m) => (m.kind === 'tests' ? t.tests(m.file, m.claimed, m.real) : t.clean(m.file, m.label));

  /** The one message that sends the agent back before its report; '' when there is nothing to send it back for. */
  function askText() {
    const old = stale();
    const wrong = mismatches();
    if (!old.length && !wrong.length) return '';
    const run = old.length ? `Files were changed after these checks ran: ${old.map((c) => `\`${c.label}\``).join(', ')}. Run them again now.` : '';
    const fix = wrong.length ? ` Your report does not match the last runs:\n${wrong.map((m) => lineOf(TEXTS.English, m)).join('\n')}` : '';
    const files = reports.size ? ` Then correct ${[...reports].join(', ')} so that every number and status in it is what the last runs showed.` : ' Then report what these runs showed, not what an earlier one did.';
    return `Before you hand in: ${run}${fix}${files}`;
  }

  const short = (label) => (label.length > 60 ? `${label.slice(0, 57)}...` : label);
  /** Every row of the check, for the journal: failures first, then the checks not run again, then the green re-runs. */
  function rows(t, label) {
    const list = all();
    const bad = list.filter((c) => c.ver === ver && !c.ok && (c.everOk || c.byHub));
    return [
      ...bad.map((c) => (c.byHub ? t.ran : t.last)(label(c.label), t.code(c.code))),
      ...mismatches().map((m) => lineOf(t, m).replace(/^- /, '')),
      ...list.filter((c) => c.ver < ver).map((c) => t.stale(label(c.label))),
      ...list.filter((c) => c.ver === ver && c.ok && c.byHub).map((c) => t.ran(label(c.label), t.code(c.code))),
    ].map((x) => x.replace(/^- /, ''));
  }
  const textsOf = (language) => TEXTS[language] || TEXTS.English;
  const details = (language) => rows(textsOf(language), (l) => l);

  /** The hub's addition to the report, two lines at most; '' when every check is fresh, passes and the report files agree. */
  function note(language) {
    const t = textsOf(language);
    const list = rows(t, short);
    if (!list.length) return '';
    const bad = broken().length || stale().length || mismatches().length || all().some((c) => c.byHub && !c.ok);
    const more = list.length > 2 ? `; ${t.more(list.length - 2)}` : '';
    return `${t.head} ${list.slice(0, 2).join('; ')}${more}.${bad ? `\n${t.bad}` : ''}`;
  }

  /** Why the run cannot be called checked. */
  function problems() {
    return [
      ...stale().map((c) => `not checked after the last edit: ${c.label}`),
      ...all().filter((c) => c.ver === ver && !c.ok && (c.everOk || c.byHub)).map((c) => `a check fails after the last edit: ${c.label}`),
      ...mismatches().map((m) => `the report in ${m.file} does not match the last run`),
    ];
  }

  return { noteEdit, noteRun, forget, stale, askText, note, details, problems };
}

module.exports = { createCheckLedger, checkKind, isReport };
