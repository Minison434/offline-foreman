// Every skill has a Russian description; in English the skill's own description is the fallback.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'src', 'renderer');

function load() {
  const store = {};
  const ctx = {
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    navigator: { language: 'en-US' },
    document: { documentElement: {}, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  return vm.runInContext(fs.readFileSync(path.join(dir, 'i18n.js'), 'utf8') + '\n;I18N', ctx);
}

/** name and description from the front matter of every skills/<folder>/SKILL.md */
function skills() {
  const base = path.join(root, 'skills');
  return fs.readdirSync(base).filter((d) => fs.existsSync(path.join(base, d, 'SKILL.md'))).map((d) => {
    const text = fs.readFileSync(path.join(base, d, 'SKILL.md'), 'utf8');
    const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(front, `front matter in ${d}`);
    const field = (k) => {
      const m = front[1].match(new RegExp(`^${k}:\\s*(.+)$`, 'm'));
      return m ? m[1].trim() : '';
    };
    return { folder: d, name: field('name'), description: field('description') };
  });
}

test('every skill has a Russian description that is not the English one', () => {
  const i = load();
  i.setLang('ru');
  const list = skills();
  assert.strictEqual(list.length, 19);
  for (const s of list) {
    assert.strictEqual(s.name, s.folder, `name matches folder ${s.folder}`);
    const ru = i.t(`skill.${s.name}.desc`, null, '__missing__');
    assert.notStrictEqual(ru, '__missing__', `ru for ${s.name}`);
    assert.notStrictEqual(ru, s.description, `ru differs for ${s.name}`);
  }
});

test('in English a skill without a translation gets the fallback text', () => {
  const i = load();
  i.setLang('en');
  assert.strictEqual(i.t('skill.code-review.desc', null, 'own description'), 'own description');
  assert.strictEqual(i.t('skill.user-added.desc', null, 'added by the person'), 'added by the person');
});

test('a Russian skill without a translation falls back to the given text', () => {
  const i = load();
  i.setLang('ru');
  assert.strictEqual(i.t('skill.user-added.desc', null, 'added by the person'), 'added by the person');
});
