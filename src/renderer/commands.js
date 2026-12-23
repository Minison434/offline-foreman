// Slash commands typed into the chat box: "/plan make a site", "/auto", "/new". Pure helpers, the window does the work.
const Commands = (() => {
  // name, whether it takes text after it
  const LIST = [
    { name: 'new', arg: false },
    { name: 'task', arg: false },
    { name: 'runall', arg: false },
    { name: 'plan', arg: true },
    { name: 'model', arg: true },
    { name: 'mission', arg: true },
    { name: 'learn', arg: true },
    { name: 'auto', arg: false },
    { name: 'ask', arg: false },
    { name: 'planmode', arg: false },
    { name: 'stop', arg: false },
    { name: 'skills', arg: false },
    { name: 'memory', arg: false },
    { name: 'models', arg: false },
    { name: 'security', arg: false },
    { name: 'help', arg: false },
  ];

  /** {name, arg} when the text is a known command, otherwise null. "/plan x" gives arg "x". */
  function parse(text) {
    const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(String(text).trim());
    if (!m) return null;
    const cmd = LIST.find((c) => c.name === m[1].toLowerCase());
    if (!cmd) return null;
    const arg = (m[2] || '').trim();
    if (cmd.arg && !arg) return { name: cmd.name, arg: '', missing: true };
    return { name: cmd.name, arg: cmd.arg ? arg : '' };
  }

  /** Commands that start with what is typed after the slash; only while the first word is being typed. */
  function suggest(text) {
    const m = /^\/([a-z]*)$/i.exec(String(text));
    if (!m) return [];
    return LIST.filter((c) => c.name.startsWith(m[1].toLowerCase()));
  }

  return { LIST, parse, suggest };
})();
if (typeof module !== 'undefined') module.exports = Commands;
