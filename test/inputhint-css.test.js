// The hint under the input must wrap, not be cut with an ellipsis.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'design.css'), 'utf8');

test('#inputhint has no text-overflow: ellipsis', () => {
  const blocks = [...css.matchAll(/#inputhint\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(blocks.length > 0, 'the rule for #inputhint exists');
  for (const b of blocks) assert.doesNotMatch(b, /text-overflow\s*:\s*ellipsis/);
});

test('#inputhint wraps its text', () => {
  const blocks = [...css.matchAll(/#inputhint\s*\{([^}]*)\}/g)].map((m) => m[1]).join(';');
  assert.doesNotMatch(blocks, /white-space\s*:\s*nowrap/);
});
