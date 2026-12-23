const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadRules, rulesBlock, appendLearned } = require('../src/main/rules');

/** A fresh project folder with the given files (relative path -> text). */
function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  }
  return root;
}

test('AGENTS.md wins over CLAUDE.md, rules.md is added after it', () => {
  const root = project({ 'AGENTS.md': 'use tabs', 'CLAUDE.md': 'use spaces', '.localhub/rules.md': '# Project rules\n- no globals' });
  const r = loadRules(root);
  assert.deepStrictEqual(r.files, ['AGENTS.md', '.localhub/rules.md']);
  assert.strictEqual(r.truncated, false);
  assert.ok(r.text.startsWith('## AGENTS.md\nuse tabs'));
  assert.ok(!r.text.includes('use spaces'));
  assert.ok(r.text.includes('## .localhub/rules.md\n# Project rules\n- no globals'));
});

test('CLAUDE.md is used when there is no AGENTS.md', () => {
  const root = project({ 'CLAUDE.md': 'be short' });
  assert.deepStrictEqual(loadRules(root).files, ['CLAUDE.md']);
  assert.strictEqual(loadRules(root).text, '## CLAUDE.md\nbe short');
});

test('only rules.md: it is the one file', () => {
  const root = project({ '.localhub/rules.md': 'only this' });
  const r = loadRules(root);
  assert.deepStrictEqual(r.files, ['.localhub/rules.md']);
  assert.strictEqual(r.text, '## .localhub/rules.md\nonly this');
});

test('no rules files: empty text and no block', () => {
  const root = project({ 'readme.txt': 'nothing' });
  const r = loadRules(root);
  assert.deepStrictEqual(r, { text: '', files: [], truncated: false });
  assert.strictEqual(rulesBlock(r), '');
});

test('limit cuts the text and says how much is left out', () => {
  const root = project({ 'AGENTS.md': 'x'.repeat(100) });
  const full = `## AGENTS.md\n${'x'.repeat(100)}`;
  const r = loadRules(root, { limit: 20 });
  assert.strictEqual(r.truncated, true);
  assert.strictEqual(r.text, `${full.slice(0, 20)}\n[rules truncated: ${full.length - 20} more characters]`);
});

test('rulesBlock names the files and is the same on every call', () => {
  const root = project({ 'AGENTS.md': 'be exact' });
  const r = loadRules(root);
  const a = rulesBlock(r);
  assert.strictEqual(a, `Project rules (from AGENTS.md; follow them):\n## AGENTS.md\nbe exact`);
  assert.strictEqual(rulesBlock(loadRules(root)), a);
});

test('appendLearned creates the file and the Learned section', () => {
  const root = project({});
  const r = appendLearned(root, 'run tests with npm test');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(r.path, 'utf8'), '# Project rules\n\n## Learned\n- run tests with npm test\n');
});

test('appendLearned adds to the end of an existing Learned section, before the next section', () => {
  const root = project({ '.localhub/rules.md': '# Project rules\n\n## Learned\n- first\n\n## Other\nkeep me\n' });
  appendLearned(root, 'second');
  assert.strictEqual(fs.readFileSync(path.join(root, '.localhub', 'rules.md'), 'utf8'), '# Project rules\n\n## Learned\n- first\n- second\n\n## Other\nkeep me\n');
});

test('appendLearned adds a Learned section at the end when there is none', () => {
  const root = project({ '.localhub/rules.md': '# Project rules\n\n## Style\n- tabs\n' });
  appendLearned(root, 'new fact');
  assert.strictEqual(fs.readFileSync(path.join(root, '.localhub', 'rules.md'), 'utf8'), '# Project rules\n\n## Style\n- tabs\n\n## Learned\n- new fact\n');
});

test('appendLearned does not write the same line twice', () => {
  const root = project({});
  appendLearned(root, 'same line');
  const again = appendLearned(root, 'same line');
  assert.strictEqual(again.ok, true);
  assert.strictEqual(again.result, 'already');
  const text = fs.readFileSync(again.path, 'utf8');
  assert.strictEqual(text.split('- same line').length - 1, 1);
});

test('appendLearned: one line, at most 300 characters; empty text is refused', () => {
  const root = project({});
  const r = appendLearned(root, `a\nb  ${'z'.repeat(400)}`);
  const line = fs.readFileSync(r.path, 'utf8').split('\n').find((l) => l.startsWith('- '));
  assert.ok(line.startsWith('- a b '));
  assert.ok(line.length <= 302);
  assert.deepStrictEqual(appendLearned(root, '   ').ok, false);
});
