// Portions adapted from Freefall (src/freefall/decide/local.py, commit 8fc22dd), (c) 2026 Freefall contributors, MIT License. See docs/licenses/freefall-MIT.txt.
// Ярус риска голосовых команд без модели: 'danger' или 'safe'. Чистые функции: без сети, без состояния, ничего не запускают.
// Голосом опасное действие не подтверждается: VOICE_CONFIRM_ALLOWED = false.

const { foldForms } = require('../browser/classify.js');

const VOICE_CONFIRM_ALLOWED = false;

// Look-alike letters that classify.js does not fold (Cyrillic ѕ, ј, ԁ, Greek ο, ρ and others). Applied before foldForms.
const EXTRA_FOLD = {
  'ѕ': 's', 'ј': 'j', 'ԁ': 'd', 'ɡ': 'g', 'ο': 'o', 'ρ': 'p', 'ν': 'v', 'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'τ': 't', 'υ': 'u', 'χ': 'x',
};

// Основы опасных голосовых команд. Совпадение — с начала слова. Основа с '$' на конце — слово должно кончаться.
// Пробелы внутри основы — фразы («переведи деньги»).
const STEMS = [
  // ru: отправка, удаление, оплата и переводы, пароли и вход
  'отправ', 'отошл', 'отосл', 'удал', 'сотри', 'стереть', 'очисти корзин',
  'оплат', 'заплат', 'платеж', 'платит', 'купи', 'купл', 'покупк', 'покупа', 'заказ',
  'переведи деньги', 'перевести деньги', 'перевод денег', 'переведи средств', 'перевод средств',
  'переведи мне деньги', 'перекинь деньги', 'перекинь мне деньги', 'переведи гроші', 'переведи мені гроші', 'перекинь гроші', 'перекинь мені гроші', 'переведи мне гроши',
  'парол', 'логин', 'войди в', 'войдите в', 'войти в', 'вход в',
  // ru: выключение, перезагрузка, форматирование, установка и запуск скачанного
  'выключ', 'вырубл', 'перезагруз', 'форматир', 'отформат', 'установ', 'инсталл',
  'запусти скачан', 'запусти загруж',
  // ru: публикация, согласие, сброс, подписки
  'опублик', 'публикуй', 'соглас', 'соглашай', 'принять', 'принимаю', 'принимай',
  'сброс', 'сбрось', 'сбросить', 'отмени подписк', 'отменить подписк', 'отмена подписк', 'отпис',
  // uk
  'надісл', 'надішл', 'відправ', 'видал', 'стерт', 'сплат', 'переказ', 'платіж',
  'увійди в', 'увійти в', 'вхід в', 'вимкн', 'перезавант', 'форматув', 'встанов', 'інсталю', 'запусти завантаж',
  'опубл', 'публіку', 'погоджу', 'згоден', 'згодна', 'прийня', 'приймаю', 'скинь', 'скид', 'замов',
  'скасуй підписк', 'скасувати підписк', 'відпис',
  // en
  'send', 'sent$', 'submit', 'delete', 'remove', 'erase', 'wipe', 'pay$', 'paying', 'payment',
  'purchase', 'buy', 'order', 'checkout', 'transfer money', 'send money', 'password', 'passcode',
  'log in', 'login', 'sign in', 'shut down', 'shutdown', 'turn off', 'power off', 'reboot', 'restart',
  'format', 'install', 'publish', 'accept', 'agree', 'reset', 'cancel subscription', 'unsubscribe',
];

const isWord = (ch) => /[\p{L}\p{N}]/u.test(ch);

/** Нормализация: NFKC, нижний регистр, диакритика снята (ё→е, й→и), невидимые символы убраны, похожие буквы, пробелы сжаты. */
function normalize(s) {
  const base = String(s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/\p{Cf}+/gu, '');
  let out = '';
  for (const ch of base) out += EXTRA_FOLD[ch] || ch;
  return out.replace(/\s+/g, ' ').trim();
}

/** True when the stem occurs in the text at a word start (and at a word end for stems with '$'). */
function hasStem(text, stem) {
  const whole = stem.endsWith('$');
  const s = normalize(whole ? stem.slice(0, -1) : stem);
  if (!s) return false;
  let from = 0;
  for (;;) {
    const i = text.indexOf(s, from);
    if (i < 0) return false;
    const before = i === 0 ? '' : text[i - 1];
    const after = text[i + s.length] || '';
    if ((!before || !isWord(before)) && (!whole || !after || !isWord(after))) return true;
    from = i + 1;
  }
}

/** Ярус риска текста: { level: 'danger'|'safe', reasons: [основы] }. Не строка или пусто — safe. */
function assess(text) {
  if (typeof text !== 'string' || !text.trim()) return { level: 'safe', reasons: [] };
  const f = foldForms(normalize(text));
  const forms = [f.raw, f.cyr, f.lat];
  const reasons = [];
  for (const stem of STEMS) {
    if (forms.some((t) => hasStem(t, stem))) {
      const key = stem.replace(/\$$/, '');
      if (!reasons.includes(key)) reasons.push(key);
    }
  }
  return { level: reasons.length ? 'danger' : 'safe', reasons };
}

function isDanger(text) {
  return assess(text).level === 'danger';
}

// Отказы. Фраза начинается с одного из них (целым словом) — отказ.
const DENY = [
  'нет', 'не надо', 'не нужно', 'отмена', 'отмени', 'отменить', 'отмените', 'стоп', 'стой', 'хватит',
  'ні', 'скасуй', 'скасувати', 'скасуйте',
  'no', 'cancel', 'stop', 'dont', 'do not',
].map(normalize);

/** Ответ на вопрос подтверждения голосом: 'deny' для отказа, иначе null. Никогда не 'allow'. */
function parseConfirmReply(text) {
  if (typeof text !== 'string') return null;
  const t = normalize(text.replace(/['’ʼ`]/g, ''))
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  for (const d of DENY) {
    if (t === d || t.startsWith(d + ' ')) return 'deny';
  }
  return null;
}

module.exports = { assess, isDanger, parseConfirmReply, VOICE_CONFIRM_ALLOWED, STEMS };
