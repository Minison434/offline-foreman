'use strict';
// A check whose model call fails is reported as check-unavailable; the task's result is the same as without it.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createEngine } = require('../src/main/engine');
const { defaults } = require('../src/main/settings');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'check-unavailable-'));
const task = { title: 'Explain', role: 'general', goal: 'Explain recursion', inputs: [], constraints: [], acceptance: [], output_format: 'text', language: 'none', tests: '', skill: '', reply_language: '', source: '', subtasks: [], analysis: false };

// The critic (asked with the fulfilled schema) is down when down is true; the worker answers "first version".
async function runWith(down) {
  const events = [];
  const dataDir = tmp();
  const eng = createEngine({
    getSettings: () => ({ ...defaults(), gpuLock: false, criticEnabled: true, reviewEnabled: false, allowTestRun: false, autoRefine: false }),
    dataDir,
    chat: async (req) => {
      if (req.format && req.format.properties && req.format.properties.fulfilled) {
        if (down) throw new Error('model is down');
        return { content: JSON.stringify({ reason: 'fine', missing: [], fulfilled: 'yes', score: 9 }) };
      }
      return { content: 'first version' };
    },
  });
  await eng.run({ ...task }, (e) => events.push(e));
  for (let i = 0; i < 40 && down && !events.some((e) => e.type === 'check-unavailable'); i += 1) await new Promise((r) => setTimeout(r, 25));
  fs.rmSync(dataDir, { recursive: true, force: true });
  return events;
}

test('a critic whose model call fails: check-unavailable is sent; the task result is the same', async () => {
  const down = await runWith(true);
  const ok = await runWith(false);
  const unavailable = down.filter((e) => e.type === 'check-unavailable');
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].check, 'critic');
  assert.equal(unavailable[0].model, defaults().reviewerModel);
  assert.equal(ok.some((e) => e.type === 'check-unavailable'), false, 'a working critic sends no such event');
  const doneDown = down.find((e) => e.type === 'done');
  const doneOk = ok.find((e) => e.type === 'done');
  assert.ok(doneDown && doneOk, 'both runs finish');
  assert.equal(doneDown.content, doneOk.content);
});
