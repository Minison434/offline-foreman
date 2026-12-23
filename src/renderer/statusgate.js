// The status line at the bottom left. One failed check is not news (the server may be busy for a moment): the line says "down" only after several failed checks in a row, or at once when nothing listens on the port.
const StatusGate = (() => {
  const REFUSED = /ECONNREFUSED/;

  /** A gate with the given threshold (failed checks in a row before "down"). update(res) takes the result of listModels, {ok:true, models} or {ok:false, error}, and returns the state to show, or null when nothing is shown yet. */
  function create({ threshold = 3 } = {}) {
    let fails = 0;
    let shown = null;
    return {
      update(res) {
        if (res && res.ok) {
          fails = 0;
          shown = { n: (res.models || []).filter((m) => !m.cloud).length + (res.strata ? res.strata.length : 0) };
          if (Array.isArray(res.strata) && res.strata.length > 0) shown.strata = true;
          return shown;
        }
        fails++;
        const error = res ? res.error : undefined;
        if (fails >= threshold || REFUSED.test(String(error ?? ''))) shown = { down: error };
        return shown;
      },
    };
  }

  return { create };
})();
if (typeof module !== 'undefined') module.exports = StatusGate;
