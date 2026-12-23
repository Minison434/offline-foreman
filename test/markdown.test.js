const test = require('node:test');
const assert = require('node:assert');
const Markdown = require('../src/renderer/markdown');

test('headings, lists, quotes, rules and tables become blocks', () => {
  const b = Markdown.parse('### Plan\n\n- one\n- **two**\n\n1. a\n2. b\n\n> note\n\n---\n\n| a | b |\n| --- | --- |\n| 1 | 2 |');
  assert.deepStrictEqual(b.map((x) => x.type), ['heading', 'list', 'list', 'quote', 'rule', 'table']);
  assert.strictEqual(b[0].level, 3);
  assert.strictEqual(b[1].ordered, false);
  assert.strictEqual(b[2].ordered, true);
  assert.deepStrictEqual(b[1].items[1], [{ t: 'b', text: 'two' }]);
  assert.strictEqual(b[5].rows[0].length, 2);
});

test('inline marks; html is just text', () => {
  const p = Markdown.inline('a **b** `c` *d* [e](http://x.y) <img src=x onerror=alert(1)>');
  assert.deepStrictEqual(p.map((x) => x.t), ['text', 'b', 'text', 'code', 'text', 'i', 'text', 'link', 'text']);
  assert.ok(p.at(-1).text.includes('<img'));
  assert.strictEqual(p.find((x) => x.t === 'link').href, 'http://x.y');
});

test('plain text with stars and underscores in words is left alone, and nothing throws', () => {
  assert.deepStrictEqual(Markdown.inline('snake_case_name and 2*3*4'), [{ t: 'text', text: 'snake_case_name and 2*3*4' }]);
  assert.doesNotThrow(() => Markdown.parse('|\n||\n# \n- \n> '));
  assert.deepStrictEqual(Markdown.parse(''), []);
});
