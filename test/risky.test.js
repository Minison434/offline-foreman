const test = require('node:test');
const assert = require('node:assert');
const { RISKY_ON, RISKY_OFF, turning } = require('../src/main/risky');
const { defaults } = require('../src/main/settings');

test('new risky switches are on the list', () => {
  for (const k of ['browserEnabled', 'voiceEnabled', 'agentNodeTool']) assert.ok(RISKY_ON.includes(k), k);
  assert.ok(RISKY_OFF.includes('localOnly'));
});

test('turning on a risky switch that was off is reported', () => {
  const cur = defaults();
  for (const k of ['browserEnabled', 'voiceEnabled', 'agentNodeTool']) {
    assert.deepStrictEqual(turning({ [k]: true }, { ...cur, [k]: false }), [k], k);
  }
});

test('a risky switch that is already on is not reported again', () => {
  const cur = { ...defaults(), voiceEnabled: true, browserEnabled: true, agentNodeTool: true };
  assert.deepStrictEqual(turning({ voiceEnabled: true, browserEnabled: true, agentNodeTool: true }, cur), []);
});

test('turning a protection off is reported; turning it back on is not', () => {
  assert.deepStrictEqual(turning({ localOnly: false }, { ...defaults(), localOnly: true }), ['localOnly']);
  assert.deepStrictEqual(turning({ localOnly: true }, { ...defaults(), localOnly: false }), []);
});
