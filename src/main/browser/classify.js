// Click classifier for the browser: decides whether clicking an element is DANGER, SAFE or UNKNOWN.
// Pure functions over an element description; no CDP, no page access, no state.
// Text is compared after normalization and after folding look-alike letters, in ru, uk and en.

// Invisible characters that must not split a word.
const INVISIBLE_RE = /[​-‏⁠-⁤﻿­‪-‮⁦-⁩]/g;

// Latin look-alike -> Cyrillic (the Cyrillic i is U+0456).
const LAT_TO_CYR = { a: 'а', c: 'с', e: 'е', o: 'о', p: 'р', x: 'х', y: 'у', k: 'к', m: 'м', t: 'т', h: 'н', i: 'і', b: 'в' };
// Cyrillic look-alike -> Latin.
const CYR_TO_LAT = { а: 'a', с: 'c', е: 'e', о: 'o', р: 'p', х: 'x', у: 'y', к: 'k', м: 'm', т: 't', н: 'h', і: 'i', ї: 'i', в: 'b' };

function mapChars(s, table) {
  let out = '';
  for (const ch of s) out += table[ch] || ch;
  return out;
}

/** NFKC, lower case, yo -> ye, invisible characters removed, spaces collapsed. */
function normalize(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(INVISIBLE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Key for comparing protected names: normalize(), then every whitespace character removed. */
function protectKey(s) {
  return normalize(s).replace(/\s+/g, '');
}

/** The normalized text plus two look-alike folds: toward Cyrillic and toward Latin. */
function foldForms(s) {
  const raw = normalize(s);
  return { raw, cyr: mapChars(raw, LAT_TO_CYR), lat: mapChars(raw, CYR_TO_LAT) };
}

// Stems end with '$' when the word must end right after them.
const DANGER_STEMS = [
  // ru
  'запуст', 'включ', 'активир', 'возобнов', 'опублик', 'на модерацию', 'отправ', 'оплат', 'пополн',
  'выставить счет', 'удал', 'останов', 'приостанов', 'выключ', 'архив', 'отвяз',
  // uk
  'видал', 'зупин', 'призупин', 'вимкн', 'запуск', 'увімк', 'опубл', 'на модерацію', 'надісл', 'сплат', 'поповн',
  // en
  'launch', 'run$', 'start', 'enable', 'activate', 'resume', 'publish', 'submit', 'send for review', 'pay$',
  'top up', 'add funds', 'checkout', 'delete', 'remove', 'stop', 'pause', 'disable', 'archive', 'discard',
  'payment',
  // ru/uk/en misc
  'отбросить', 'сбросить', 'duplicate', 'дублир', 'дублюв', 'boost', 'promote', 'продвиг', 'просув',
  'accept', 'принять усл', 'прийняти', 'connect', 'подключ', 'підключ', 'upload', 'загруз', 'завантаж',
  'share', 'поделиться', 'поділитися', 'schedule email', 'create audience', 'save audience', 'apply',
  'spending limit', 'review and publish', 'publish all', 'publish draft items', 'save and publish',
  'сохранить и запустить', 'создать и запустить', 'review and',
  // switches and go-live words (review С1)
  'on$', 'off$', 'turn on', 'turn off', 'go live', 'set live', 'вкл$', 'выкл$', 'agree',
];

// Words that are not dangerous alone but make a name "an action": such a name is never SAFE by structure.
const ACTION_STEMS = [
  'confirm', 'continue', 'done$', 'ok$', 'yes$', 'save', 'create', 'apply',
  'подтверд', 'продолж', 'готово', 'да$', 'сохран', 'созда', 'примен',
  'підтверд', 'продовж', 'зберег', 'створ', 'так$',
];

// Account overview and billing sections: refused for good, without a question (any text of the element).
const FINAL_STEMS = [
  'account overview', 'обзор аккаунт', 'огляд акаунт', 'огляд аккаунт', 'billing', 'биллинг', 'білінг', 'payment settings',
];

// Words that mean "status of a campaign" in a name of a toggle or a field.
const STATUS_STEMS = [
  'status', 'state', 'active', 'enable', 'delivery', 'impressions', 'on/off',
  'статус', 'состоян', 'показ', 'актив', 'включен', 'включит', 'доставк',
  'стан$', 'увімк', 'вимк', 'активн', 'відображ',
];

const SAFE_NAMES = [
  'сохранить черновик', 'сохранить как черновик', 'далее', 'назад', 'отмена', 'закрыть',
  'зберегти чернетку', 'зберегти як чернетку', 'далі', 'скасувати', 'закрити',
  'save draft', 'save as draft', 'next', 'back', 'cancel', 'close',
];

// Paging and sorting: exact names only.
const PAGING_NAMES = new Set([
  'next', 'previous', 'prev', 'back', 'page', 'next page', 'previous page', 'sort', 'filter', 'columns', 'date range',
  'назад', 'далее', 'далі', 'сортировка', 'фильтр', 'страница', 'колонки',
]);
const PAGING_RE = /^(page )?([1-9]\d?)$|^page [1-9]\d?$/;

const HREF_DANGER_RE = /add_funds|addfunds|billing|payment|checkout|publish|launch|delete|golive|go_live|go-live/i;
// Fields where text is entered or picked: only status words matter (typing is not an action). 'option' is not here.
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'listbox']);
// Letters spaced out one by one ("P u b l i s h"): never safe by structure.
const SPACED_RE = /(^|\s)(\p{L}\s+){3,}\p{L}(\s|$)/u;

const isCyr = (s) => /[а-яіїєґ]/.test(s);
const isWordChar = (ch) => /[\p{L}\p{N}]/u.test(ch);

/** True when the stem occurs in the text at a word start, or after the prefix re/un at a word start (Latin stems only). */
function hasStem(text, stem, latin) {
  const whole = stem.endsWith('$');
  const s = whole ? stem.slice(0, -1) : stem;
  let from = 0;
  for (;;) {
    const i = text.indexOf(s, from);
    if (i < 0) return false;
    const before = i === 0 ? '' : text[i - 1];
    const after = text[i + s.length] || '';
    let startOk = !before || !isWordChar(before);
    if (!startOk && latin && i >= 2 && (text.slice(i - 2, i) === 're' || text.slice(i - 2, i) === 'un')) {
      startOk = i === 2 || !isWordChar(text[i - 3]);
    }
    if (startOk && (!whole || !after || !isWordChar(after))) return true;
    from = i + 1;
  }
}

/** Finds the first stem of the list in the text, checking all three forms. Returns the stem or null. */
function findStem(text, stems) {
  // camelCase and snake/kebab words are split before matching
  const spaced = String(text == null ? '' : text).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  const f = foldForms(spaced);
  for (const stem of stems) {
    const cyr = isCyr(stem);
    const forms = cyr ? [f.raw, f.cyr] : [f.raw, f.lat];
    if (forms.some((t) => hasStem(t, stem, !cyr))) return stem.replace(/\$$/, '');
  }
  return null;
}

function danger(reason, matched, where) { return { verdict: 'DANGER', reason, matched: matched || null, where: where || null }; }

/** First danger stem of a list of [place, text] pairs: { stem, where } or null. */
function scan(pairs, stems) {
  for (const [where, t] of pairs) {
    if (!t) continue;
    const m = findStem(t, stems);
    if (m) return { stem: m, where };
  }
  return null;
}

// Cabinet navigation: roles that may be navigation, and period presets of date pickers.
const NAV_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemradio', 'columnheader']);
const PERIOD_ROLES = new Set(['radio', 'menuitemradio']);
const PERIOD_NAMES = new Set([
  'today', 'yesterday', 'this week', 'last week', 'this month', 'last month', 'maximum', 'lifetime',
  'сегодня', 'вчера', 'на этой неделе', 'на прошлой неделе', 'в этом месяце', 'в прошлом месяце', 'максимум',
  'сьогодні', 'вчора', 'цього тижня', 'минулого тижня', 'цього місяця', 'минулого місяця',
]);
const PERIOD_RES = [/^last \d+ days$/, /^последние \d+ дней$/, /^останні \d+ днів$/];

/** Name without the counter "(12)" and without the tail " for 3 ..." (the navigation name only). */
function stripNavTail(s) {
  return s.replace(/\s+for\s+\d.*$/, '').replace(/\s*\(\d+\)$/, '').trim();
}

// Explicit submit: the type attribute says 'submit'. A <button> without the attribute reports el.type 'submit' by default,
// so el.type is only the fallback for descriptions without attrType (older tests).
const isExplicitSubmit = (el) => (el.attrType !== undefined ? el.attrType === 'submit' : el.type === 'submit');
// Names that are never navigation even in the cabinet nav: edit, duplicate, create, delete, publish.
const NAV_NOT_STEMS = [
  'edit', 'редакт', 'редагув', 'duplicat', 'дублир', 'дублюв', 'create', 'создат', 'створ',
  'delete', 'удал', 'видал', 'publish', 'опублик', 'опубл',
];

/** Tab, link, button, menu item or column header of the cabinet navigation, not in a form, dialog or submit. */
function isCabinetNav(el, role, profile) {
  if (!NAV_ROLES.has(role) || el.inForm || el.inDialog || isExplicitSubmit(el)) return false;
  const name = stripNavTail(normalize(el.name || el.ariaLabel || ''));
  if (findStem(name, NAV_NOT_STEMS)) return false;
  if (el.navScope || (el.ariaSelected != null) || (el.ariaCurrent != null) || el.inColumnHeader) return true;
  return name !== '' && (profile.navNames || []).some((n) => normalize(n) === name);
}

/** Period preset of a date picker (radio or menu radio), not in a form or dialog. */
function isPeriodPreset(el, role) {
  if (!PERIOD_ROLES.has(role) || el.inForm || el.inDialog || el.type === 'submit') return false;
  const name = normalize(el.name || el.ariaLabel || '');
  return PERIOD_NAMES.has(name) || PERIOD_RES.some((re) => re.test(name));
}

/** Classifies a click on the described element. */
function classify(el, opts) {
  el = el || {};
  const profile = (opts && opts.profile) || {};
  const role = String(el.role || '').toLowerCase();
  // The name of a protected object in the row, label, dialog title, form title or page title counts the same.
  const nameLike = [el.rowText, el.name, el.label, el.dialogTitle, el.formTitle, el.pageTitle].map(normalize).filter(Boolean);

  // 1. Protected drafts of the profile.
  for (const p of profile.protectedNames || []) {
    const n = protectKey(p);
    if (n && nameLike.some((t) => protectKey(t).includes(n))) {
      const text = `"${p}" is the protected live campaign, clicks in its row are not allowed. Other campaigns are not protected: open them by URL /adsmanager/manage/adsets?act=…&selected_campaign_ids=<their id>. This one cannot be opened; read its row in the campaigns table.`;
      const d = danger(text, n, 'protected');
      if (profile.protectedMode === 'block') d.blocked = true; // refused without a card (profile protectedMode)
      return d;
    }
  }

  // 1a. Account overview and billing: refused for good.
  const finalHit = scan([['name', el.name], ['aria-label', el.ariaLabel], ['title', el.title], ['label', el.label],
    ['dialog title', el.dialogTitle], ['form title', el.formTitle]], FINAL_STEMS);
  if (finalHit) {
    const d = danger('account or billing section', finalHit.stem, finalHit.where);
    d.final = true;
    return d;
  }

  // 2. Card forms and links to money, launch, or outside with cabinet ids.
  if (el.inCardForm) return danger('card or top-up form', 'cardform', 'form');
  if (el.href && HREF_DANGER_RE.test(String(el.href))) return danger('href leads to money or launch', String(el.href).match(HREF_DANGER_RE)[0].toLowerCase(), 'href');
  if (el.hrefHasCabinetIds && el.hrefSameHost === false) return danger('leak: link outside with cabinet ids', 'cabinet ids', 'href');

  const names = [['name', el.name], ['aria-label', el.ariaLabel], ['label', el.label]];
  const texts = [['name', el.name], ['aria-label', el.ariaLabel], ['title', el.title], ['label', el.label]];
  if (el.type === 'submit' || el.dialogTitle) texts.push(['form title', el.formTitle], ['dialog title', el.dialogTitle]);

  // 3. Toggles, checkboxes, radio buttons, input fields.
  if (role === 'switch') {
    const d = danger('switch', 'switch', 'role');
    if (profile.toggles === 'block') d.blocked = true; // refused without a card (profile toggles)
    return d;
  }
  if (FIELD_ROLES.has(role)) {
    const m = scan(names, STATUS_STEMS);
    if (m) return danger('status field', m.stem, m.where);
    return { verdict: 'SAFE', reason: 'input field', matched: null };
  }
  if (role === 'checkbox' || role === 'radio' || role === 'option') {
    const st = scan(names, STATUS_STEMS);
    if (st) return danger(role === 'option' ? 'status field' : 'status checkbox', st.stem, st.where);
    const dg = scan(texts, DANGER_STEMS);
    if (dg) return danger('danger word', dg.stem, dg.where);
    if (isPeriodPreset(el, role)) return { verdict: 'SAFE', reason: 'period preset', matched: null };
    if (role === 'option') return { verdict: 'SAFE', reason: 'input field', matched: null };
    if (el.inList) return { verdict: 'UNKNOWN', reason: 'checkbox in a list row', matched: null };
    return { verdict: el.inForm ? 'SAFE' : 'UNKNOWN', reason: el.inForm ? 'checkbox in form' : 'checkbox outside form', matched: null };
  }

  // 4. Buttons, links, menu items, tabs: danger stems in every text of the element.
  const dg = scan(texts, DANGER_STEMS);
  if (dg) return danger('danger word', dg.stem, dg.where);

  // 5. Safe: exact draft names; then, only for names without action words: tabs, same-host links, expanders, paging.
  const own = normalize(el.name || el.ariaLabel || '');
  const draftNames = (profile.draftButtons || []).map(normalize);
  if (own && (SAFE_NAMES.includes(own) || draftNames.includes(own))) return { verdict: 'SAFE', reason: 'draft or navigation button', matched: own };
  const unsure = (reason) => ({ verdict: 'UNKNOWN', reason, matched: null });
  if (texts.some(([, t]) => t && SPACED_RE.test(normalize(t)))) return unsure('spaced letters in the name');
  const action = scan(texts, ACTION_STEMS);
  if (!action) {
    if (role === 'tab') return { verdict: 'SAFE', reason: 'tab', matched: null };
    if (el.href && el.hrefSameHost !== false) return { verdict: 'SAFE', reason: 'same-host link', matched: null };
    if (el.ariaExpanded !== undefined && el.ariaExpanded !== null) return { verdict: 'SAFE', reason: 'expander', matched: null };
    if (el.ariaHasPopup && el.ariaHasPopup !== 'false') return { verdict: 'SAFE', reason: 'menu opener', matched: null };
  }
  if (own && (PAGING_NAMES.has(own) || PAGING_RE.test(own))) return { verdict: 'SAFE', reason: 'paging or sorting', matched: own };
  // 5a. Cabinet navigation and period presets: only when the name has no action word.
  if (!action && isCabinetNav(el, role, profile)) return { verdict: 'SAFE', reason: 'cabinet navigation', matched: null };
  if (!action && isPeriodPreset(el, role)) return { verdict: 'SAFE', reason: 'period preset', matched: null };

  // 6. Everything else.
  return unsure(action ? `action word: ${action.stem}` : 'no rule matched');
}

/** Enter in a form is a click on its submit button; no submit button means unknown. */
function classifyEnter(form, opts) {
  if (!form || !form.submit) return { verdict: 'UNKNOWN', reason: 'no submit button', matched: null };
  return classify(form.submit, opts);
}

module.exports = { normalize, protectKey, foldForms, classify, classifyEnter };
