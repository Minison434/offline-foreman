// Human text for errors. Raw network and engine messages stay for the title attribute; the screen shows what friendlyError returns.
const ErrText = (() => {
  const NETWORK = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND/;

  /** The text to show for [raw]: a model that does not answer gets the plain sentence, anything else is returned as it is. [tr] is the translator (the global t in the window). */
  function friendlyError(raw, tr) {
    const text = String(raw ?? '');
    if (!NETWORK.test(text)) return text;
    const translate = tr || (typeof t === 'function' ? t : null);
    return translate ? translate('err.modelDown') : text;
  }

  return { friendlyError };
})();
if (typeof module !== 'undefined') module.exports = ErrText;
