// Pure data for the models view and the machine card: no DOM here, so it can be tested without a window.
const ModelView = (() => {
  /** The main model row for the Models list: null when there is no main model. */
  function mainRow(mm) {
    if (!mm) return null;
    return {
      display: mm.display,
      ctx: mm.ctx == null ? null : mm.ctx,
      state: mm.loaded ? 'ready' : 'offline',
      roles: Array.isArray(mm.roles) ? mm.roles : [],
      canStart: Boolean(mm.canStart),
      canStop: Boolean(mm.canStop),
    };
  }

  /** The loaded models for the machine card; modelsGb is null when some model's VRAM is unknown. */
  function machineMem(sys) {
    const loaded = sys?.loaded || [];
    const rows = loaded.map((m) => ({ label: m.display || m.name, vramGb: m.vramGb == null ? null : m.vramGb }));
    const modelsGb = rows.some((r) => r.vramGb == null) ? null : rows.reduce((a, r) => a + r.vramGb, 0);
    return { rows, modelsGb };
  }

  return { mainRow, machineMem };
})();
