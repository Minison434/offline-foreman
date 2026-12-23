// Settings as a dialog over the page: which view opens it and which section it shows.
// Pure logic, the dialog and the section painter are passed in, so it is tested with stubs (test/settings-dialog.test.js).
// show('security') opens the dialog on the last section (general at first); show('samples') opens the voice section.
// The chat under the dialog is not touched: the dialog only covers it.
const SettingsNav = (() => {
  /** dialog: a <dialog> element (open, showModal()); select(sectionId): paints the section. */
  function createSettingsNav({ dialog, select, fallback = 'general' }) {
    let last = fallback;
    /** Opens the dialog if it is closed (a second call while it is open does not call showModal again) and shows the section. */
    function open(section) {
      const id = section || last;
      last = id;
      if (!dialog.open) dialog.showModal();
      select(id);
      return id;
    }
    /** For show(view): true when the view is a settings view (the dialog opens), false for every other view. */
    function route(view) {
      if (view === 'security') {
        open();
        return true;
      }
      if (view === 'samples') {
        open('voice');
        return true;
      }
      return false;
    }
    return { open, route, get last() { return last; } };
  }
  return { createSettingsNav };
})();
if (typeof module !== 'undefined') module.exports = SettingsNav;
else window.SettingsNav = SettingsNav;
