const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { createSandbox } = require('../src/main/sandbox');
const { defaults } = require('../src/main/settings');

const CHANGE = { title: 'Add uniqueBy', role: 'agent', goal: 'Add uniqueBy to src/sum.js: uniqueBy returns the unique items in order.', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };
const QUESTION = { ...CHANGE, title: 'Explain sum', goal: 'Explain what sum does in src/sum.js.' };
const SPEC_TOOL = (req) => Boolean(req.format && req.format.properties && req.format.properties.requirements);
const LEFTOVERS = ['.hub-orig', '.hub-accept', '.hub-tmp'];

/** A project folder with src/sum.js, and a workspace stub over a real sandbox. */
function makeProject(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-proj-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sum.js'), 'module.exports = { sum: (a, b) => a + b };\n');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-data-'));
  const sandbox = createSandbox({ root: () => root, dataDir });
  const setOrigCalls = [];
  const ws = {
    enabled: () => true,
    root: () => root,
    canEdit: () => true,
    canTest: () => false,
    tools: () => (extra.nodeTool ? [{ type: 'function', function: { name: 'ws_node', description: 'run a script', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } } }] : []),
    lint: () => [],
    sandbox: () => sandbox,
    setOrig: (o) => setOrigCalls.push(o),
    readText: (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } },
    run: async (name, args) => {
      if (name === 'ws_tree') return { ok: true, result: 'src/\n  sum.js' };
      if (name === 'ws_node') {
        const r = await sandbox.runCode({ code: args.code, timeoutSec: 10 });
        extra.seenTmp?.push(fs.existsSync(path.join(root, '.hub-tmp')));
        return { ok: r.ok, result: r.output };
      }
      return { ok: true, result: 'text' };
    },
  };
  return { root, ws, setOrigCalls };
}

test('a stop during the spec call: no .hub-orig, .hub-accept or .hub-tmp is left, and the workspace drops the copy', async () => {
  const { root, ws, setOrigCalls } = makeProject();
  const ac = new AbortController();
  let origSeenInSpec = false;
  const events = [];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentModel: 'llama:main-model', agentAcceptance: true, agentAcceptMax: 10 }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-eng-')),
    chat: async (req) => {
      if (SPEC_TOOL(req)) {
        origSeenInSpec = fs.existsSync(path.join(root, '.hub-orig'));
        ac.abort(); // the person presses Stop while the checks are being written
        throw new Error('stopped by the person');
      }
      return { content: 'Done.' };
    },
  });
  try { await eng.run(CHANGE, (e) => events.push(e), ac.signal); } catch { /* a stopped run may throw */ }
  assert.strictEqual(origSeenInSpec, true, 'the copy of the original files existed during the spec call');
  for (const name of LEFTOVERS) assert.strictEqual(fs.existsSync(path.join(root, name)), false, `${name} is removed`);
  assert.ok(setOrigCalls.length >= 1, 'setOrig was called');
  assert.strictEqual(setOrigCalls[setOrigCalls.length - 1], null, 'setOrig(null) is the last call');
});

test('node tool on, a task with a change: a scratch folder made by ws_node is removed after the run', async () => {
  const seenTmp = [];
  const { root, ws } = makeProject({ nodeTool: true, seenTmp });
  let step = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentNodeTool: true, agentNodeTimeoutSec: 10, agentNodeMaxRuns: 60 }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-eng-')),
    chat: async () => {
      step += 1;
      if (step === 1) return { content: '', toolCalls: [{ function: { name: 'ws_node', arguments: { code: "require('fs').writeFileSync(require('path').join(process.env.TMP, 'x.txt'), 'hi'); console.log('ok');" } } }] };
      return { content: 'Done.' };
    },
  });
  await eng.run(CHANGE, () => {});
  assert.deepStrictEqual(seenTmp, [true], 'the scratch folder existed during the run');
  assert.strictEqual(fs.existsSync(path.join(root, '.hub-tmp')), false, '.hub-tmp is removed');
});

test('node tool on, a task without changes: the scratch folder is removed after the run too', async () => {
  const seenTmp = [];
  const { root, ws } = makeProject({ nodeTool: true, seenTmp });
  let step = 0;
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false, agentNodeTool: true, agentNodeTimeoutSec: 10, agentNodeMaxRuns: 60 }),
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-eng-')),
    chat: async () => {
      step += 1;
      if (step === 1) return { content: '', toolCalls: [{ function: { name: 'ws_node', arguments: { code: "require('fs').writeFileSync(require('path').join(process.env.TMP, 'x.txt'), 'hi'); console.log('ok');" } } }] };
      return { content: 'sum adds two numbers.' };
    },
  });
  await eng.run(QUESTION, () => {});
  assert.deepStrictEqual(seenTmp, [true], 'the scratch folder existed during the run');
  assert.strictEqual(fs.existsSync(path.join(root, '.hub-tmp')), false, '.hub-tmp is removed');
});
