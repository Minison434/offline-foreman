const test = require('node:test');
const assert = require('node:assert');
const { agentDeep } = require('../src/main/engine');
const { defaults, SCHEMA } = require('../src/main/settings');

const base = { s: { agentThinking: true }, model: 'llama:main-model', step: 1, lastStepFailed: false, lastTestBad: false, budget: 1024 };

test('agentThinking true: step 1 with a llama model and a budget thinks, as before', () => {
  assert.strictEqual(agentDeep(base), true);
  assert.strictEqual(agentDeep({ ...base, s: {} }), true);
  assert.strictEqual(agentDeep({ ...base, step: 2, lastStepFailed: true }), true);
  assert.strictEqual(agentDeep({ ...base, step: 3, lastTestBad: true }), true);
  assert.strictEqual(agentDeep({ ...base, step: 3 }), false);
  assert.strictEqual(agentDeep({ ...base, budget: 0 }), false);
});

test('agentThinking false: never thinks, on any step', () => {
  const s = { agentThinking: false };
  assert.strictEqual(agentDeep({ ...base, s }), false);
  assert.strictEqual(agentDeep({ ...base, s, step: 2, lastStepFailed: true }), false);
  assert.strictEqual(agentDeep({ ...base, s, step: 3, lastTestBad: true }), false);
});

test('a model that is not llama never thinks', () => {
  assert.strictEqual(agentDeep({ ...base, model: 'qwen3:8b' }), false);
  assert.strictEqual(agentDeep({ ...base, model: 'gpt-x', lastStepFailed: true }), false);
});

test('the agentThinking setting exists, default true', () => {
  const def = SCHEMA.find((x) => x.key === 'agentThinking');
  assert.ok(def, 'setting is declared');
  assert.strictEqual(def.group, 'Models');
  assert.strictEqual(def.type, 'boolean');
  assert.strictEqual(defaults().agentThinking, true);
});

test('agentThinkOnEdit: thinks on the steps before the first code edit, once there is a plan', () => {
  const on = { ...base, thinkOnEdit: true, step: 2, planReady: true, editedCode: false, preEditSteps: 0 };
  assert.strictEqual(agentDeep(on), true);
  assert.strictEqual(agentDeep({ ...on, preEditSteps: 2 }), true);
  assert.strictEqual(agentDeep({ ...on, planReady: false }), false);
});

test('agentThinkOnEdit: no thinking after the first code edit', () => {
  const edited = { ...base, thinkOnEdit: true, step: 4, planReady: true, editedCode: true, preEditSteps: 1 };
  assert.strictEqual(agentDeep(edited), false);
});

test('agentThinkOnEdit: the cap is three steps before the edit', () => {
  const capped = { ...base, thinkOnEdit: true, step: 5, planReady: true, editedCode: false, preEditSteps: 3 };
  assert.strictEqual(agentDeep(capped), false);
  assert.strictEqual(agentDeep({ ...capped, preEditSteps: 2 }), true);
});

test('agentThinkOnEdit: the step right after a gate return thinks, even without a plan', () => {
  const after = { ...base, thinkOnEdit: true, step: 6, planReady: false, afterGate: true };
  assert.strictEqual(agentDeep(after), true);
  assert.strictEqual(agentDeep({ ...after, afterGate: false }), false);
});

test('agentThinkOnEdit false: none of the extra conditions makes the agent think', () => {
  const off = { ...base, thinkOnEdit: false, step: 6 };
  assert.strictEqual(agentDeep({ ...off, planReady: true, editedCode: false, preEditSteps: 0 }), false);
  assert.strictEqual(agentDeep({ ...off, afterGate: true }), false);
});

test('agentThinking false: no thinking even with agentThinkOnEdit', () => {
  const s = { agentThinking: false };
  assert.strictEqual(agentDeep({ ...base, s, thinkOnEdit: true, step: 2, planReady: true, editedCode: false, preEditSteps: 0 }), false);
  assert.strictEqual(agentDeep({ ...base, s, thinkOnEdit: true, step: 6, afterGate: true }), false);
});

test('the agentThinkOnEdit setting exists, default false', () => {
  const def = SCHEMA.find((x) => x.key === 'agentThinkOnEdit');
  assert.ok(def, 'setting is declared');
  assert.strictEqual(def.group, 'Models');
  assert.strictEqual(def.type, 'boolean');
  assert.strictEqual(defaults().agentThinkOnEdit, false);
});
