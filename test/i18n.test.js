const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { SCHEMA } = require('../src/main/settings');

const dir = path.join(__dirname, '..', 'src', 'renderer');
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
const MISSING = '__missing__';

test('every setting, group and option has a Russian text', () => {
  const i = load();
  i.setLang('ru');
  for (const s of SCHEMA) {
    assert.notStrictEqual(i.t(`set.${s.key}.title`, null, MISSING), MISSING, `title ${s.key}`);
    assert.notStrictEqual(i.t(`set.${s.key}.desc`, null, MISSING), MISSING, `desc ${s.key}`);
    for (const o of s.options || []) assert.notStrictEqual(i.t(`opt.${o}`, null, MISSING), MISSING, `option ${o}`);
  }
  for (const g of new Set(SCHEMA.map((s) => s.group))) assert.notStrictEqual(i.t(`grp.${g}`, null, MISSING), MISSING, `group ${g}`);
});

test('every key used by the page exists in both languages', () => {
  const i = load();
  const src = ['index.html', 'renderer.js', 'board.js'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const keys = new Set([...src.matchAll(/data-i18n(?:-ph|-title)?="([\w.]+)"/g)].map((m) => m[1]));
  for (const m of src.matchAll(/\bt\('([\w.]+)'/g)) keys.add(m[1]);
  for (const m of src.matchAll(/t\(`(st|opt|grp)\.\$\{/g)) void m; // dynamic keys are covered by the test above and below
  assert.ok(keys.size > 40);
  for (const lang of ['en', 'ru']) {
    i.setLang(lang);
    for (const k of keys) assert.notStrictEqual(i.t(k, null, MISSING), MISSING, `${lang}: ${k}`);
  }
  for (const k of ['decision', 'fact', 'preference', 'result']) for (const lang of ['en', 'ru']) { i.setLang(lang); assert.notStrictEqual(i.t(`memory.kind.${k}`, null, MISSING), MISSING, `${lang}: memory.kind.${k}`); }
  for (const r of ['agent', 'manager', 'coder', 'general', 'operator', 'decision', 'vision', 'reviewer', 'fallback']) for (const lang of ['en', 'ru']) { i.setLang(lang); assert.notStrictEqual(i.t(`role.${r}`, null, MISSING), MISSING, `${lang}: role.${r}`); }
  for (const k of ['active', 'done', 'failed', 'archived']) for (const lang of ['en', 'ru']) { i.setLang(lang); assert.notStrictEqual(i.t(`memory.status.${k}`, null, MISSING), MISSING, `${lang}: memory.status.${k}`); }
  for (const st of ['idle', 'queued', 'working', 'done', 'error', 'planned', 'active', 'offline', 'starting', 'ready', 'killing']) {
    for (const lang of ['en', 'ru']) {
      i.setLang(lang);
      assert.notStrictEqual(i.t(`st.${st}`, null, MISSING), MISSING, `${lang}: st.${st}`);
    }
  }
});

test('placeholders are filled and the choice is remembered', () => {
  const i = load();
  i.setLang('ru');
  assert.strictEqual(i.t('models.ready', { model: 'm', s: 3 }), 'm готова за 3 с');
  assert.strictEqual(i.lang, 'ru');
  i.setLang('xx');
  assert.strictEqual(i.lang, 'ru');
  i.setLang('en');
  assert.strictEqual(i.t('models.kill'), 'Kill');
});

test('the Strata start error codes and the inject card have both languages', () => {
  const i = load();
  for (const lang of ['en', 'ru']) {
    i.setLang(lang);
    for (const k of ['strata.err.no-url', 'strata.err.no-launch-cmd', 'strata.err.no-stop-cmd', 'strata.err.start-failed', 'strata.err.timeout', 'inject.card', 'plan.listTitle']) {
      assert.notStrictEqual(i.t(k, null, MISSING), MISSING, `${lang}: ${k}`);
    }
  }
});
