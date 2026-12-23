// Instant save of the protection settings: one field, one settings:set call, one status line. No DOM outside bindInput,
// which only uses the element it is given, so it is tested with a stub element (test/setsave.test.js).
const SetSave = (() => {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  /**
   * What happened to one saved key. res is the answer of settings:set.
   * status: 'saved' (value = what main kept, may be cut by min/max), 'declined' (user said no, value = the old one),
   * 'error' (value = the value on disk or undefined, reason = text for the user).
   */
  function outcome(key, sent, res) {
    if (!res || res.ok === false) {
      return { status: 'error', value: res && res.values ? res.values[key] : undefined, reason: res && res.error };
    }
    if (Array.isArray(res.declined) && res.declined.includes(key)) {
      return { status: 'declined', value: res.values[key] };
    }
    const prefix = key + ':';
    const problem = (Array.isArray(res.problems) ? res.problems : []).find((p) => String(p).startsWith(prefix));
    if (problem !== undefined) {
      return { status: 'error', value: res.values[key], reason: problem };
    }
    return { status: 'saved', value: res.value };
  }

  /** The keys (of keys) whose value differs from the safe default: [[key, defaultValue], ...]. */
  function resetPlan(values, defaults, keys) {
    return keys.filter((k) => !same(values[k], defaults[k])).map((k) => [k, defaults[k]]);
  }

  /**
   * Wires one input element: on change (and Ctrl+Enter in a textarea) it sends read() to deps.setSetting once.
   * Then it shows the status with deps.setStatus(key, {status, reason?}) and, when main kept another value
   * (declined, error, cut number), puts it back with write(value). Same value as the last one sent is not sent again.
   * deps = {setSetting(key, value) -> Promise<res>, setStatus(key, statusObj), getValue(key)}.
   */
  function bindInput(el, spec, read, write, deps) {
    const key = spec.key;
    let last = JSON.stringify(deps.getValue(key));
    async function commit() {
      const sent = read();
      const sentJson = JSON.stringify(sent);
      if (sentJson === last) return undefined;
      last = sentJson; // taken at once, so a second event while the call is on the way does not send again
      deps.setStatus(key, { status: 'saving' });
      let res;
      try {
        res = await deps.setSetting(key, sent);
      } catch (e) {
        res = { ok: false, error: String((e && e.message) || e) };
      }
      const out = outcome(key, sent, res);
      let value = out.value;
      if (out.status === 'error' && value === undefined) value = deps.getValue(key);
      if (value !== undefined && (out.status !== 'saved' || !same(value, sent))) write(value);
      last = value === undefined ? null : JSON.stringify(value); // what is on disk now
      if (out.status === 'saved') deps.setStatus(key, { status: 'saved' });
      else if (out.status === 'declined') deps.setStatus(key, { status: 'cancelled' });
      else deps.setStatus(key, { status: 'error', reason: out.reason || '' });
      return out;
    }
    el.addEventListener('change', () => commit());
    if (el.tagName === 'TEXTAREA') {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commit();
      });
    }
    return { commit };
  }

  // Keys that decide which models the window lists (the model server, cloud, embeddings, role models).
  const MODEL_KEYS = new Set(['cloudEnabled', 'cloudBaseUrl', 'llamaServerUrl', 'llamaServerCommand', 'strataAutoStart',
    'strataLaunchCmd', 'strataStopCmd', 'keepAlive', 'embeddingModel']);
  const isModelKey = (k) => MODEL_KEYS.has(k) || /Model$/.test(k);
  const asObj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});

  /** true when a model-related key differs between the two value sets; prev null/not an object counts as {}. */
  function modelsChanged(prev, next) {
    const a = asObj(prev);
    const b = asObj(next);
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) if (isModelKey(k) && !same(a[k], b[k])) return true;
    return false;
  }

  return { outcome, resetPlan, bindInput, modelsChanged };
})();
if (typeof module !== 'undefined') module.exports = SetSave;
else window.SetSave = SetSave;
