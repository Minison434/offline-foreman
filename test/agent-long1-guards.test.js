// сторож «нет продвижения» и сторож повторов не режут законную работу.
// Сервер-подделка отдаёт заранее заданный сценарий вызовов; workspace — фейковый, в памяти.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const LIMIT = 32768;
const MODEL = 'llama:main';
const TASK = { title: 'T', role: 'agent', goal: 'Write the files.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agguards-'));
const call = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
/** The script: the k-th answer is calls[k]; after the script the model reports. */
const script = (calls) => (k) => (k < calls.length ? calls[k] : { content: 'Done.' });

/**
 * Fake run. run(name, args, state) gives the tool result; files is an in-memory project (path -> text).
 */
function harness({ calls, run, allowShell = false, files = new Map(), goal = 'Write the files.' }) {
  const dataDir = tmp();
  let k = 0;
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [],
    readText: (p) => files.get(p) || '',
    run: async (name, args) => run(name, args, files),
  };
  const opts = {
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, reviewEnabled: false, agentModel: MODEL, llamaContextTokens: LIMIT, agentAudit: false, agentGate: false, agentStrictReview: false, agentSecondReview: false, allowShell }),
    dataDir,
    ensureServer: async () => {},
    chat: async (req) => {
      if (req.format) return { content: JSON.stringify({ unmet: [] }) };
      const sys = req.messages && req.messages[0] ? String(req.messages[0].content) : '';
      if (/You condense the work log/.test(sys)) return { content: 'SUMMARY' };
      const reply = calls(k);
      k += 1;
      return { ...reply, stats: { promptTokens: 100, evalTokens: 10 } };
    },
  };
  const eng = createEngine(opts);
  eng.resume('chat-1', []);
  return {
    async run() {
      const events = [];
      const done = await eng.run({ ...TASK, goal }, (ev) => events.push(ev), undefined);
      return { events, doneEv: events.filter((e) => e.type === 'done').pop() || done, errEv: events.filter((e) => e.type === 'error').pop(), answers: () => k };
    },
  };
}

const ok = (result) => ({ ok: true, result });
const reflects = (evs) => evs.filter((e) => e.type === 'nudge' && e.kind === 'reflect').length;
const edit = (files, path0, text) => { files.set(path0, text); return { ok: true, result: `edited ${path0}`, edit: { path: path0, created: false, id: `e${Math.random()}`, preview: '' } }; };

test('а) 25 разных успешных поисков без правок, потом отчёт: доходит до конца', async () => {
  const calls = script([...Array.from({ length: 25 }, (_, i) => call('ws_search', { query: `term${i}` }))]);
  const h = harness({ calls, goal: 'Find where the names are used.', run: async (name, args) => ok(`found ${args.query} in src/a.txt`) });
  const r = await h.run();
  assert.strictEqual(r.errEv, undefined, `error: ${r.errEv && r.errEv.message}`);
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(!String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(r.answers(), 26, `answers: ${r.answers()}`);
  assert.strictEqual(reflects(r.events), 0, 'the no-progress reflection came for a run with a new search each step');
});

test('б) после 20 правок: перечитывание изменённых файлов (15 чтений) и запись CHANGELOG доходят до конца', async () => {
  const names = Array.from({ length: 15 }, (_, i) => `src/f${i}.txt`);
  const steps = [
    ...names.map((p) => call('ws_read', { path: p })),
    ...Array.from({ length: 20 }, (_, i) => call('ws_edit', { path: names[i % 15], old_text: `v${i}`, new_text: `v${i + 1}` })),
    ...names.map((p) => call('ws_read', { path: p })),
    call('ws_write', { path: 'CHANGELOG.md', content: 'done\n' }),
  ];
  const files = new Map(names.map((p) => [p, 'v0 text']));
  const h = harness({
    calls: script(steps),
    files,
    run: async (name, args, fs0) => {
      if (name === 'ws_read') return ok(fs0.get(args.path) || '');
      if (name === 'ws_edit') return edit(fs0, args.path, `${fs0.get(args.path) || ''}\n${args.new_text}`);
      if (name === 'ws_write') return edit(fs0, args.path, args.content);
      return ok('');
    },
  });
  const r = await h.run();
  assert.strictEqual(r.errEv, undefined, `error: ${r.errEv && r.errEv.message}`);
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(!String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.ok(r.answers() >= steps.length + 1, `answers: ${r.answers()}`);
  assert.strictEqual(reflects(r.events), 0, 'the no-progress reflection came for a run with edits and reads');
});

test('в) 14 раз «ws_run красный → ws_read → ws_edit», вывод разный, команда одна: все 14 правок, не stuck', async () => {
  const names = Array.from({ length: 14 }, (_, i) => `src/t${i}.txt`);
  const steps = names.flatMap((p) => [
    call('ws_run', { command: 'node run-tests.js' }),
    call('ws_read', { path: p }),
    call('ws_edit', { path: p, old_text: 'BROKEN', new_text: 'fixed' }),
  ]);
  const files = new Map(names.map((p) => [p, 'BROKEN']));
  let runs = 0;
  let edits = 0;
  const h = harness({
    calls: script(steps),
    allowShell: true,
    files,
    run: async (name, args, fs0) => {
      if (name === 'ws_run') { runs += 1; return { ok: false, result: `FAIL run ${runs}: ${runs * 7} checks failed` }; }
      if (name === 'ws_read') return ok(fs0.get(args.path) || '');
      if (name === 'ws_edit') { edits += 1; return edit(fs0, args.path, String(fs0.get(args.path) || '').replace(args.old_text, args.new_text)); }
      return ok('');
    },
  });
  const r = await h.run();
  assert.strictEqual(r.errEv, undefined, `error: ${r.errEv && r.errEv.message}`);
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(!String(r.doneEv.content).includes('repeating a failing call'), String(r.doneEv.content).slice(0, 300));
  assert.strictEqual(edits, 14, `edits: ${edits}`);
  assert.strictEqual(runs, 14, `runs: ${runs}`);
  assert.strictEqual(reflects(r.events), 0, 'the no-progress reflection came for a run with an edit after each red run');
});

test('г) круг «чтение A, чтение B, поиск» с одинаковыми результатами останавливается как раньше: no progress', async () => {
  const steps = Array.from({ length: 60 }, (_, k) => (k % 3 === 0 ? call('ws_read', { path: 'src/a.txt' }) : k % 3 === 1 ? call('ws_read', { path: 'src/b.txt' }) : call('ws_search', { query: 'legacyLog', max: 5 })));
  const files = new Map([['src/a.txt', 'a text'], ['src/b.txt', 'b text']]);
  const h = harness({ goal: 'Find where the legacy log is called.',
    calls: script(steps),
    files,
    run: async (name, args, fs0) => {
      if (name === 'ws_read') return ok(fs0.get(args.path) || '');
      if (name === 'ws_search') return ok('src/a.txt:1: legacyLog');
      return ok('');
    },
  });
  const r = await h.run();
  assert.ok(String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.ok(r.answers() < steps.length, `answers: ${r.answers()}`);
});

// Пункт 7: пропущенные круги. Правка туда-обратно и заметки подряд не считаются продвижением.
const pingPongRun = (files) => (name, args, fs0) => {
  if (name === 'ws_read') return ok(fs0.get(args.path) || '');
  if (name === 'ws_edit') return edit(fs0, args.path, String(fs0.get(args.path) || '').replace(args.old_text, args.new_text));
  if (name === 'ws_test') return { ok: false, result: 'FAIL: 1 test failed\n# pass 3\n# fail 1' };
  return ok('');
};

test('д) пинг-понг: одна и та же пара правок туда-обратно с красным тестом между ними останавливается no progress заметно раньше 70 правок', async () => {
  const steps = Array.from({ length: 140 }, (_, k) => (k % 4 === 0 ? call('ws_edit', { path: 'src/a.js', old_text: 'legacyLog', new_text: 'log.info' })
    : k % 4 === 2 ? call('ws_edit', { path: 'src/a.js', old_text: 'log.info', new_text: 'legacyLog' }) : call('ws_test', {})));
  const files = new Map([['src/a.js', "legacyLog('mod000 start', input);"]]);
  let edits = 0;
  const run = pingPongRun(files);
  const h = harness({
    goal: 'Fix the logging.',
    calls: script(steps),
    files,
    run: async (name, args, fs0) => {
      if (name === 'ws_edit') edits += 1;
      return run(name, args, fs0);
    },
  });
  const r = await h.run();
  assert.ok(String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.ok(edits < 70, `edits: ${edits}`);
});

test('е) 120 заметок подряд без правок останавливаются no progress', async () => {
  const steps = Array.from({ length: 120 }, (_, k) => call('ws_note', { text: `thought ${k}` }));
  const h = harness({ goal: 'Find where the legacy log is called.', calls: script(steps), run: async () => ok('') });
  const r = await h.run();
  assert.ok(String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
  assert.ok(r.answers() < 120, `answers: ${r.answers()}`);
});

test('ж) законная работа: 20 разных правок одного файла, заметка после каждой, не останавливается', async () => {
  const steps = Array.from({ length: 20 }, (_, i) => [
    call('ws_edit', { path: 'src/a.txt', old_text: `v${i}`, new_text: `v${i + 1}` }),
    call('ws_note', { text: `step ${i} done` }),
  ]).flat();
  const files = new Map([['src/a.txt', 'v0 text']]);
  const h = harness({
    calls: script(steps),
    files,
    run: async (name, args, fs0) => (name === 'ws_edit' ? edit(fs0, args.path, String(fs0.get(args.path) || '').replace(args.old_text, args.new_text)) : ok('')),
  });
  const r = await h.run();
  assert.ok(String(r.doneEv.content).includes('Done.'), String(r.doneEv.content).slice(0, 300));
  assert.ok(!String(r.doneEv.content).includes('no progress'), String(r.doneEv.content).slice(0, 300));
});
