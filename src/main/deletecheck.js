'use strict';
// The swarm guard knows ws_write, ws_edit and ws_run only: ws_delete is shown to it as the command that removes the file.

/** guard.check for a call of the agent; a ws_delete is checked as rm "<path>". */
function guardCheck(guard, name, args) {
  if (name !== 'ws_delete') return guard.check(name, args);
  const rel = String((args && args.path) ?? '').trim(); // trimmed as the workspace does
  if (/["\r\n]/.test(rel)) return { path: rel, why: 'has a quote or a line break in its name', noAsk: true };
  // './' keeps a name that starts with '-' from being read as an option
  return guard.check('ws_run', { command: `rm "${rel.startsWith('-') ? './' : ''}${rel}"` });
}

module.exports = { guardCheck };
