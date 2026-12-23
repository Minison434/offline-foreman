const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SCHEMA, defaults, normalize, load, save } = require('../src/main/settings');
const { assertUrlAllowed } = require('../src/main/policy');
const { listModels } = require('../src/main/ollama');

test('every setting has a safe, valid default and a description', () => {
  const keys = new Set();
  for (const s of SCHEMA) {
    assert.ok(!keys.has(s.key), `duplicate ${s.key}`);
    keys.add(s.key);
    assert.ok(s.title && s.description && s.group);
    assert.ok(['active', 'planned'].includes(s.status));
  }
  const { values, problems } = normalize(defaults());
  assert.deepStrictEqual(values, defaults());
  assert.deepStrictEqual(problems, []);
});

test('project agent: local qwen4 by default, reasoning budget 1024', () => {
  assert.strictEqual(defaults().agentModel, 'llama:qwen4-35b-a3b-ud-q4_k_xl');
  assert.strictEqual(defaults().agentReasoningBudget, 1024);
});

test('the chat roles default to the local llama qwen4 (reviewerModel too)', () => {
  const L = 'llama:qwen4-35b-a3b-ud-q4_k_xl';
  for (const k of ['managerModel', 'visionModel', 'agentFallbackModel', 'decisionModel', 'operatorModel', 'generalModel']) assert.strictEqual(defaults()[k], L, k);
  assert.strictEqual(defaults().reviewerModel, 'llama:qwen4-35b-a3b-ud-q4_k_xl');
});

test('the largest context is 32768 tokens by default', () => {
  assert.strictEqual(defaults().contextTokens, 32768);
});

test('risky capabilities are off by default', () => {
  const d = defaults();
  assert.strictEqual(d.localOnly, true);
  assert.strictEqual(d.allowShell, false);
  assert.strictEqual(d.allowFileWrite, false);
  assert.strictEqual(d.allowFileRead, false);
  assert.strictEqual(d.webSearchEnabled, false);
  assert.strictEqual(d.browserEnabled, false);
  assert.strictEqual(d.voiceEnabled, false);
  // running tasks needs no click; what is dangerous has its own switch, off by default, and a confirmation window
  for (const k of ['allowDataRun', 'allowTestRun', 'allowComputerActions']) assert.strictEqual(d[k], false, k);
});

test('bad values fall back, numbers are clamped, unknown keys are reported', () => {
  const { values, problems } = normalize({
    localOnly: 'yes',
    maxPagesPerResearch: 5000,
    secretAction: 'ignore',
    allowedHosts: [' a:1 ', 'a:1', ''],
    nonsense: 1,
  });
  assert.strictEqual(values.localOnly, true);
  assert.strictEqual(values.maxPagesPerResearch, 100);
  assert.strictEqual(values.secretAction, 'block');
  assert.deepStrictEqual(values.allowedHosts, ['a:1']);
  assert.strictEqual(problems.length, 3);
});

test('the owner may lower a protection and it is kept', () => {
  const { values } = normalize({ allowShell: true, localOnly: false });
  assert.strictEqual(values.allowShell, true);
  assert.strictEqual(values.localOnly, false);
});

test('save and load round trip; missing or broken file gives defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const file = path.join(dir, 'sub', 'security.json');
  assert.deepStrictEqual(load(file), { values: defaults(), problems: [] });
  save(file, { maxPromptChars: 5000 });
  assert.strictEqual(load(file).values.maxPromptChars, 5000);
  fs.writeFileSync(file, '{ not json');
  const broken = load(file);
  assert.deepStrictEqual(broken.values, defaults());
  assert.strictEqual(broken.problems.length, 1);
  fs.rmSync(dir, { recursive: true });
});

test('network policy', () => {
  const s = defaults();
  assert.doesNotThrow(() => assertUrlAllowed('http://127.0.0.1:11434/api/tags', s));
  assert.throws(() => assertUrlAllowed('https://example.com/x', s), /not a local address/);
  assert.throws(() => assertUrlAllowed('http://localhost:9999/', s), /not in the allowed hosts/);
  const open = { ...s, localOnly: false, allowedHosts: ['example.com'] };
  assert.doesNotThrow(() => assertUrlAllowed('https://example.com/x', open));
});

test('listModels maps the list and honours the policy', async () => {
  const fake = async () => ({
    ok: true,
    json: async () => ({
      models: [{ name: 'a:1', size: 8.02e9, details: { parameter_size: '12B' }, capabilities: ['vision'] }],
    }),
  });
  const r = await listModels(defaults(), fake);
  assert.deepStrictEqual(r, {
    ok: true,
    models: [{ name: 'a:1', sizeGb: 8, params: '12B', capabilities: ['vision'] }],
  });
  const blocked = await listModels({ ...defaults(), allowedHosts: [] }, fake);
  assert.strictEqual(blocked.ok, false);
  assert.match(blocked.error, /allowed hosts/);
  assert.deepStrictEqual(await listModels(defaults(), async () => ({ ok: false, status: 500 })), { ok: false, error: 'HTTP 500' });
  assert.match((await listModels(defaults(), async () => { throw new Error('ECONNREFUSED'); })).error, /ECONNREFUSED/);
});

test('the project folder may have spaces and Cyrillic; the test command cannot chain or substitute commands', () => {
  const { normalize } = require('../src/main/settings');
  const v = normalize({ workspaceFolder: 'D:/Мои проекты/app 1', workspaceTestCommand: 'python -m pytest -q' }).values;
  assert.strictEqual(v.workspaceFolder, 'D:/Мои проекты/app 1');
  assert.strictEqual(v.workspaceTestCommand, 'python -m pytest -q');
  for (const bad of ['npm test && calc', 'npm test; del x', 'npm test | more', 'npm test > out', 'echo $(whoami)', 'a "b"', 'a `b`', '%PATH%', 'a ^ b']) {
    assert.strictEqual(normalize({ workspaceTestCommand: bad }).values.workspaceTestCommand, '', bad);
  }
  assert.strictEqual(normalize({ workspaceFolder: 'D:/a;calc' }).values.workspaceFolder, '');
});

test('empty project folder falls back to the first allowed folder', () => {
  assert.strictEqual(normalize({ allowedFolders: ['D:/a', 'D:/b'] }).values.workspaceFolder, 'D:/a');
  assert.strictEqual(normalize({ workspaceFolder: 'D:/c', allowedFolders: ['D:/a'] }).values.workspaceFolder, 'D:/c');
  assert.strictEqual(normalize({}).values.workspaceFolder, '');
});

test('llama context: llamaContextTokens defaults to empty (server window); strataSessionSave stays off', () => {
  assert.strictEqual(defaults().llamaContextTokens, null);
  assert.strictEqual(defaults().contextTokens, 32768);
  assert.strictEqual(defaults().strataSessionSave, false);
});

test('patch changes only the given key; the rest is what is on disk', () => {
  const { patch } = require('../src/main/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-patch-'));
  const file = path.join(dir, 'security.json');
  save(file, { maxPromptChars: 5000, allowShell: true });
  const r = patch(file, { planOnly: true });
  assert.deepStrictEqual(r.problems, []);
  const after = load(file).values;
  assert.strictEqual(after.planOnly, true);
  assert.strictEqual(after.maxPromptChars, 5000);
  assert.strictEqual(after.allowShell, true);
  fs.rmSync(dir, { recursive: true });
});

test('two processes: a patch from the other one is not lost', () => {
  const { patch } = require('../src/main/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-two-'));
  const file = path.join(dir, 'security.json');
  save(file, {});
  load(file); // process A read the file (its copy is not written back, patch reads the file again)
  patch(file, { voiceEnabled: true }); // process B saved one key
  patch(file, { planOnly: true }); // process A writes its key
  const after = load(file).values;
  assert.strictEqual(after.voiceEnabled, true);
  assert.strictEqual(after.planOnly, true);
  fs.rmSync(dir, { recursive: true });
});

test('patch: a bad value keeps the value on disk and reports a problem; others are written', () => {
  const { patch } = require('../src/main/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-bad-'));
  const file = path.join(dir, 'security.json');
  save(file, { maxPromptChars: 5000 });
  const r = patch(file, { maxPromptChars: 'abc', planOnly: true });
  const after = load(file).values;
  assert.strictEqual(after.maxPromptChars, 5000);
  assert.strictEqual(after.planOnly, true);
  assert.ok(r.problems.some((p) => /^maxPromptChars: /.test(p)), r.problems.join('; '));
  assert.strictEqual(r.values.maxPromptChars, 5000);
  fs.rmSync(dir, { recursive: true });
});

test('patch: an unknown key is ignored and reported', () => {
  const { patch } = require('../src/main/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-unk-'));
  const file = path.join(dir, 'security.json');
  save(file, { planOnly: true });
  const r = patch(file, { nonsense: 1 });
  assert.ok(r.problems.some((p) => /nonsense: unknown setting/.test(p)));
  assert.strictEqual(load(file).values.planOnly, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(load(file).values, 'nonsense'), false);
  fs.rmSync(dir, { recursive: true });
});

test('voiceEnabled is an active setting now', () => {
  const s = SCHEMA.find((x) => x.key === 'voiceEnabled');
  assert.strictEqual(s.status, 'active');
});

const LLAMA_DEFAULT = 'llama:qwen4-35b-a3b-ud-q4_k_xl';

test('reviewerModel: старое gemma4:12b без маркера переходит на новый default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const file = path.join(dir, 'security.json');
  fs.writeFileSync(file, JSON.stringify({ reviewerModel: 'gemma4:12b', maxPromptChars: 5000 }));
  const r = load(file);
  assert.strictEqual(r.values.reviewerModel, LLAMA_DEFAULT);
  assert.strictEqual(r.values.maxPromptChars, 5000);
  assert.deepStrictEqual(r.problems, []);
});

test('reviewerModel: старое gemma4:12b с llamaCtxMigrated, но без reviewerMigrated тоже переходит', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const file = path.join(dir, 'security.json');
  fs.writeFileSync(file, JSON.stringify({ reviewerModel: 'gemma4:12b', llamaCtxMigrated: true }));
  assert.strictEqual(load(file).values.reviewerModel, LLAMA_DEFAULT);
});

test('reviewerModel: другое значение не трогается', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const file = path.join(dir, 'security.json');
  fs.writeFileSync(file, JSON.stringify({ reviewerModel: 'qwen3.8:27b' }));
  assert.strictEqual(load(file).values.reviewerModel, 'qwen3.8:27b');
});

test('reviewerModel: gemma4:12b, выбранная после переноса (маркер есть), остаётся', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const file = path.join(dir, 'security.json');
  save(file, { reviewerModel: 'gemma4:12b' });
  assert.strictEqual(load(file).values.reviewerModel, 'gemma4:12b');
});

test('save пишет оба маркера, load их убирает без problems', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const file = path.join(dir, 'security.json');
  save(file, { maxPromptChars: 5000 });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(raw.llamaCtxMigrated, true);
  assert.strictEqual(raw.reviewerMigrated, true);
  const r = load(file);
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(r.values.maxPromptChars, 5000);
});

test('две новые настройки доводки: boolean, по умолчанию выключены, в Models, active', () => {
  for (const key of ['agentAuditNeedsEvidence']) {
    const s = SCHEMA.find((x) => x.key === key);
    assert.ok(s, key);
    assert.strictEqual(s.type, 'boolean', key);
    assert.strictEqual(s.group, 'Models', key);
    assert.strictEqual(s.status, 'active', key);
    assert.strictEqual(defaults()[key], false, key);
    assert.ok(s.title && s.description, key);
  }
});
