const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const task = (goal) => ({ title: 'T', role: 'agent', goal, inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false });
const isAgentCall = (m) => String(m[0].content).startsWith('You are a project agent');

function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { const f = findFile(p, name); if (f) return f; } else if (entry.name === name) return p;
  }
  return null;
}

test('a long tool result is kept in full in a file and the model gets the head, the tail and the path', async () => {
  const seen = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-'));
  const big = 'a'.repeat(10000) + 'MIDDLE' + 'b'.repeat(10000);
  const ws = {
    enabled: () => true, root: () => 'P:/p', canEdit: () => true, canTest: () => false, tools: () => [], lint: () => [], readText: () => '',
    run: async (name) => ({ ok: true, result: name === 'ws_read_result' ? 'y'.repeat(20000) : name === 'ws_read' ? 'r'.repeat(12000) : big }),
  };
  let i = 0;
  const script = [
    { content: '', toolCalls: [{ function: { name: 'ws_search', arguments: { query: 'x' } } }] },
    { content: '', toolCalls: [{ function: { name: 'ws_read', arguments: { path: 'big.txt' } } }] },
    { content: '', toolCalls: [{ function: { name: 'ws_read_result', arguments: { path: 'x', start: 0 } } }] },
    { content: 'done' },
  ];
  const eng = createEngine({
    workspace: ws,
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: false }),
    dataDir,
    chat: async ({ messages }) => { seen.push(messages); return script[Math.min(i++, script.length - 1)]; },
  });
  eng.resume('chat-big', []);
  await eng.run(task('Explain the module'), () => {});
  const agent = seen.filter(isAgentCall);
  const afterRead = agent[1].filter((m) => m.role === 'tool');
  assert.strictEqual(afterRead.length, 1);
  assert.ok(afterRead[0].content.length < 6500, String(afterRead[0].content.length));
  assert.match(afterRead[0].content, /full result saved: /);
  assert.match(afterRead[0].content, /\[\d+ characters omitted\]/);
  const file = findFile(dataDir, '1-ws_search.txt');
  assert.ok(file, 'the full result is in a file named 1-ws_search.txt');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), big);
  assert.ok(afterRead[0].content.includes(file));
  // ws_read is never moved to a file: its result stays in the context whole, even when it is long
  const afterReadFile = agent[2].filter((m) => m.role === 'tool').at(-1);
  assert.strictEqual(afterReadFile.content, 'r'.repeat(12000));
  assert.strictEqual(findFile(dataDir, '2-ws_read.txt'), null, 'ws_read is not saved to a file');
  const afterResult = agent[3].filter((m) => m.role === 'tool').at(-1);
  assert.strictEqual(afterResult.content.length, 20000, 'ws_read_result is not shortened again');
});
