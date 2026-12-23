// Settings sections: every schema key in exactly one section, the sizes, the search, and the i18n names.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { SCHEMA } = require('../src/main/settings');
const SetSections = require('../src/renderer/setsections.js');

const dir = path.join(__dirname, '..', 'src', 'renderer');

/** Loads i18n.js the way the window does, with the given language. */
function loadI18n(lang) {
  const store = { 'hub.lang': lang };
  const ctx = {
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    navigator: { language: 'en-US' },
    document: { documentElement: {}, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  return vm.runInContext(fs.readFileSync(path.join(dir, 'i18n.js'), 'utf8') + '\n;I18N', ctx);
}

const titleRu = (() => {
  const i = loadI18n('ru');
  return (spec) => i.t(`set.${spec.key}.title`);
})();

test('every schema key is in exactly one section, and the table has no extra keys', () => {
  const schemaKeys = SCHEMA.map((s) => s.key);
  assert.strictEqual(new Set(schemaKeys).size, schemaKeys.length);
  const tableKeys = Object.keys(SetSections.SECTION_OF);
  assert.strictEqual(tableKeys.length, 169); // + agentUnstick
  assert.deepStrictEqual(tableKeys.filter((k) => !schemaKeys.includes(k)), []);
  assert.deepStrictEqual(schemaKeys.filter((k) => !SetSections.SECTION_OF[k]), []);
  const seen = new Set();
  for (const grp of SetSections.sectionsOf(SCHEMA, '', null)) {
    for (const sub of grp.subs) for (const s of sub.items) {
      assert.ok(!seen.has(s.key), `key ${s.key} twice`);
      seen.add(s.key);
    }
  }
  assert.strictEqual(seen.size, 165); // agentSecondTry, agentStableTail and agentClaimsCheck are hidden from the window
});

test('section sizes are 5/39/54/23/10/6/2/5/1/17/3', () => {
  const sizes = {};
  for (const sec of SetSections.sectionsOf(SCHEMA, '', null)) {
    sizes[sec.id] = sec.subs.reduce((n, sub) => n + sub.items.length, 0);
  }
  assert.deepStrictEqual(sizes, {
    general: 5, models: 39, quality: 54, perms: 23, network: 10, browser: 6,
    voice: 2, memory: 5, skills: 1, limits: 17, advanced: 3,
  });
  assert.deepStrictEqual(SetSections.SECTIONS.map((s) => s.id),
    ['general', 'models', 'quality', 'perms', 'network', 'browser', 'voice', 'memory', 'skills', 'limits', 'advanced']);
});

test('without a query every key is shown, in SECTIONS order', () => {
  const out = SetSections.sectionsOf(SCHEMA, '', null);
  const all = out.flatMap((s) => s.subs.flatMap((b) => b.items.map((i) => i.key)));
  assert.strictEqual(all.length, 165);
  assert.deepStrictEqual(out.map((s) => s.id), SetSections.SECTIONS.map((s) => s.id));
  assert.deepStrictEqual(SetSections.sectionsOf(SCHEMA, '   ', null), out);
});

test('a key missing from the table falls into advanced', () => {
  const extra = [...SCHEMA, { key: 'brandNewKey', title: 'New thing' }];
  const adv = SetSections.sectionsOf(extra, 'brandNewKey', null);
  assert.strictEqual(adv.length, 1);
  assert.strictEqual(adv[0].id, 'advanced');
  assert.deepStrictEqual(adv[0].subs[0].items.map((i) => i.key), ['brandNewKey']);
});

test('search by key', () => {
  const out = SetSections.sectionsOf(SCHEMA, 'voiceEnabled', null);
  assert.deepStrictEqual(out.map((s) => s.id), ['voice']);
  assert.deepStrictEqual(out[0].subs[0].items.map((i) => i.key), ['voiceEnabled']);
});

test('search is case-insensitive', () => {
  const out = SetSections.sectionsOf(SCHEMA, 'VOICEENABLED', null);
  assert.deepStrictEqual(out[0].subs[0].items.map((i) => i.key), ['voiceEnabled']);
});

test('search by English title', () => {
  const spec = SCHEMA.find((s) => s.key === 'voiceEnabled');
  const out = SetSections.sectionsOf(SCHEMA, spec.title.toUpperCase(), null);
  assert.ok(out.some((s) => s.subs.some((b) => b.items.some((i) => i.key === 'voiceEnabled'))));
});

test('search by Russian title through titleOf', () => {
  const out = SetSections.sectionsOf(SCHEMA, 'слову активации', titleRu);
  const keys = out.flatMap((s) => s.subs.flatMap((b) => b.items.map((i) => i.key)));
  assert.ok(keys.includes('voiceEnabled'));
  assert.ok(keys.length < 145);
});

test('without titleOf the Russian title does not match', () => {
  assert.deepStrictEqual(SetSections.sectionsOf(SCHEMA, 'слову активации', null), []);
});

test('nonsense gives an empty result', () => {
  assert.deepStrictEqual(SetSections.sectionsOf(SCHEMA, 'zzqxwv-абракадабра', titleRu), []);
});

test('sect.* and sub.* exist for every id in both languages', () => {
  for (const lang of ['en', 'ru']) {
    const i = loadI18n(lang);
    for (const sec of SetSections.SECTIONS) {
      assert.notStrictEqual(i.t(`sect.${sec.id}`, null, '__missing__'), '__missing__', `${lang}: sect.${sec.id}`);
      for (const sub of sec.subs) {
        if (sub === null) continue;
        assert.notStrictEqual(i.t(`sub.${sub}`, null, '__missing__'), '__missing__', `${lang}: sub.${sub}`);
      }
    }
    assert.notStrictEqual(i.t('set.notEnforced', null, '__missing__'), '__missing__', `${lang}: set.notEnforced`);
  }
});

test('index.html loads setsections.js after setsave.js', () => {
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const a = html.indexOf('src="setsave.js"');
  const b = html.indexOf('src="setsections.js"');
  assert.ok(a > 0 && b > a);
});

// Risky settings: the same list as main (RISKY_ON / RISKY_OFF), in the window only counted.
const RISKY = { on: ['allowShell', 'voiceEnabled'], off: ['localOnly', 'secretScan'] };

test('riskyCount counts on-risky keys that are true and off-risky keys that are false', () => {
  const values = { allowShell: true, voiceEnabled: false, localOnly: false, secretScan: true };
  assert.strictEqual(SetSections.riskyCount(values, RISKY), 2);
});

test('riskyCount with keys counts only those keys', () => {
  const values = { allowShell: true, voiceEnabled: true, localOnly: false, secretScan: true };
  assert.strictEqual(SetSections.riskyCount(values, RISKY, ['allowShell', 'secretScan']), 1);
  assert.strictEqual(SetSections.riskyCount(values, RISKY, []), 0);
});

test('riskyCount ignores a non-risky key and a value that is not a real boolean', () => {
  const values = { planOnly: true, allowShell: 'true', localOnly: null };
  assert.strictEqual(SetSections.riskyCount(values, RISKY), 0);
});

test('riskyCount is null-safe', () => {
  assert.strictEqual(SetSections.riskyCount(null, RISKY), 0);
  assert.strictEqual(SetSections.riskyCount(undefined, undefined), 0);
  assert.strictEqual(SetSections.riskyCount({ allowShell: true }, null), 0);
  assert.strictEqual(SetSections.riskyCount({ allowShell: true }, {}), 0);
  assert.strictEqual(SetSections.riskyCount({ allowShell: true }, RISKY, null), 1);
});

test('isRisky gives the list type, or empty string for a non-risky key', () => {
  assert.strictEqual(SetSections.isRisky('allowShell', {}, RISKY), 'on');
  assert.strictEqual(SetSections.isRisky('localOnly', {}, RISKY), 'off');
  assert.strictEqual(SetSections.isRisky('planOnly', {}, RISKY), '');
  assert.strictEqual(SetSections.isRisky(undefined, null, undefined), '');
});

test('isRiskyNow: on-list needs true, off-list needs false', () => {
  assert.strictEqual(SetSections.isRiskyNow('allowShell', { allowShell: true }, RISKY), true);
  assert.strictEqual(SetSections.isRiskyNow('allowShell', { allowShell: false }, RISKY), false);
  assert.strictEqual(SetSections.isRiskyNow('localOnly', { localOnly: false }, RISKY), true);
  assert.strictEqual(SetSections.isRiskyNow('localOnly', { localOnly: true }, RISKY), false);
  assert.strictEqual(SetSections.isRiskyNow('planOnly', { planOnly: true }, RISKY), false);
  assert.strictEqual(SetSections.isRiskyNow('allowShell', null, RISKY), false);
});

test('sectionRisky counts risky-on settings of one section through SECTION_OF', () => {
  const schema = [{ key: 'allowShell' }, { key: 'voiceEnabled' }, { key: 'localOnly' }, { key: 'secretScan' }];
  const values = { allowShell: true, voiceEnabled: true, localOnly: false, secretScan: false };
  // allowShell is in perms, voiceEnabled in voice, localOnly and secretScan in network
  assert.strictEqual(SetSections.sectionRisky('perms', schema, values, RISKY), 1);
  assert.strictEqual(SetSections.sectionRisky('voice', schema, values, RISKY), 1);
  assert.strictEqual(SetSections.sectionRisky('network', schema, values, RISKY), 2);
  assert.strictEqual(SetSections.sectionRisky('browser', schema, values, RISKY), 0);
});

test('sectionRisky is null-safe', () => {
  assert.strictEqual(SetSections.sectionRisky('perms', null, null, null), 0);
  assert.strictEqual(SetSections.sectionRisky('perms', undefined, {}, RISKY), 0);
  assert.strictEqual(SetSections.sectionRisky(undefined, [], undefined, undefined), 0);
});

// agentSecondTry is hidden from the window (the bench arm a3 uses it); the key stays in the schema and in defaults.
test('agentSecondTry скрыта из окна: ключ в SCHEMA и defaults (false), в разделах и поиске её нет', () => {
  const spec = SCHEMA.find((s) => s.key === 'agentSecondTry');
  assert.ok(spec && spec.hidden === true);
  assert.strictEqual(require('../src/main/settings').defaults().agentSecondTry, false);
  const shown = SetSections.sectionsOf(SCHEMA, '', null).flatMap((s) => s.subs.flatMap((b) => b.items.map((i) => i.key)));
  assert.ok(!shown.includes('agentSecondTry'));
  assert.strictEqual(SetSections.sectionsOf(SCHEMA, 'agentSecondTry', null).length, 0);
});
