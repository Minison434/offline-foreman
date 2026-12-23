const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { EDGE_CHECKLIST, coderMatrixPrompt } = require('../src/main/codermatrix');

const root = path.join(__dirname, '..');
const skillsDir = path.join(root, 'skills');

// The body is the text after the front matter (the second '---' line).
function bodyOf(text) {
  const lines = text.split('\n');
  const end = lines.indexOf('---', 1);
  return lines.slice(end + 1).join('\n').trim();
}

test('(a) bodies of the path-safety, refactor-preserve, perf and input-contract skills are at most 900 characters', () => {
  for (const name of ['path-safety', 'refactor-preserve', 'perf', 'input-contract']) {
    const body = bodyOf(fs.readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8'));
    assert.ok(body.length <= 900, `${name} body is ${body.length} characters`);
  }
});

test('(c) EDGE_CHECKLIST mentions Object.is and path.relative', () => {
  assert.match(EDGE_CHECKLIST, /Object\.is/);
  assert.match(EDGE_CHECKLIST, /path\.relative/);
  assert.ok(coderMatrixPrompt('javascript').includes('Object.is'));
});

test('(d) path-safety body mentions relative and not resolvePublic', () => {
  const body = bodyOf(fs.readFileSync(path.join(skillsDir, 'path-safety', 'SKILL.md'), 'utf8'));
  assert.match(body, /relative/);
  assert.doesNotMatch(body, /resolvePublic/);
});
