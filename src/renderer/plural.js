// Grammatical number for counts in the window: which i18n key to take ("mission.steps.one" / ".few" / ".many" / ".other").
const Plural = (() => {
  /** The form for [n] in [lang]: ru one (1, 21), few (2-4, 22-24), many (0, 5-20, 11-14 always); en one (1) or other. */
  function form(n, lang) {
    const k = Math.abs(Math.trunc(Number(n)) || 0);
    if (lang === 'ru') {
      if (k % 100 >= 11 && k % 100 <= 14) return 'many';
      if (k % 10 === 1) return 'one';
      if (k % 10 >= 2 && k % 10 <= 4) return 'few';
      return 'many';
    }
    return k === 1 ? 'one' : 'other';
  }
  return { form };
})();
if (typeof module !== 'undefined') module.exports = Plural;
