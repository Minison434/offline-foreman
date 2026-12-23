// The jump-to-bottom button: only with real content above the window, and only when the reader is well above the end.
const test = require('node:test');
const assert = require('node:assert');
const JumpVis = require('../src/renderer/jumpvis');

test('an empty chat hides the button', () => {
  assert.strictEqual(JumpVis.visible({ scrollHeight: 500, scrollTop: 0, clientHeight: 500 }), false);
});

test('content a little taller than the window (40 px or less) hides the button', () => {
  assert.strictEqual(JumpVis.visible({ scrollHeight: 540, scrollTop: 0, clientHeight: 500 }), false);
});

test('scrolled far above the end shows the button', () => {
  assert.strictEqual(JumpVis.visible({ scrollHeight: 2000, scrollTop: 100, clientHeight: 500 }), true);
});

test('less than 80 px above the end hides the button; exactly 80 shows it', () => {
  assert.strictEqual(JumpVis.visible({ scrollHeight: 2000, scrollTop: 1420, clientHeight: 500 }), true); // 80 px left
  assert.strictEqual(JumpVis.visible({ scrollHeight: 2000, scrollTop: 1430, clientHeight: 500 }), false); // 70 px left
});
