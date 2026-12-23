// Theme choice of the window: 'system' (follow prefers-color-scheme), 'dark' or 'light'.
// Pure helpers: the root element and the storage are passed in, so the logic is tested with stubs (test/themepick.test.js).
// The choice is kept in localStorage under hub.theme. The CSS reads data-theme on <html>.
const Theme = (() => {
  const MODES = ['system', 'dark', 'light'];
  const KEY = 'hub.theme';

  /** Any value -> one of MODES; anything unknown is 'system'. */
  function normalize(v) {
    return MODES.includes(v) ? v : 'system';
  }

  /**
   * Sets the theme on root (data-theme='dark'|'light', attribute removed for 'system') and saves the choice.
   * Returns the normalized mode. A storage that throws is ignored: the choice then lasts until the window closes.
   */
  function apply(mode, root, storage) {
    const m = normalize(mode);
    if (root && root.dataset) {
      if (m === 'system') delete root.dataset.theme;
      else root.dataset.theme = m;
    }
    try {
      if (storage) storage.setItem(KEY, m);
    } catch {
      /* storage may be unavailable */
    }
    return m;
  }

  /** The saved choice, normalized. No storage or a broken one gives 'system'. */
  function load(storage) {
    try {
      return normalize(storage ? storage.getItem(KEY) : null);
    } catch {
      return 'system';
    }
  }

  return { MODES, normalize, apply, load };
})();
if (typeof module !== 'undefined') module.exports = Theme;
else window.Theme = Theme;
