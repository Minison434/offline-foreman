// Facts for checking a finished piece of work, gathered by the system and not taken from the model's report. Pure functions.

const RULE_FILES_MAX = 10;
const TEST_TAIL = 2500; // characters of test output shown to the checker

/** edits [{path, created, deleted}] -> [{path, state}], each path once; exists(path) tells whether the file is there now. */
function changedList(edits, exists) {
  const created = new Map(); // path -> was it created by any edit (keeps the order of first appearance)
  for (const e of edits) created.set(e.path, created.get(e.path) || !!e.created);
  return [...created].map(([path, isNew]) => ({ path, state: !exists(path) ? 'deleted' : isNew ? 'created' : 'changed' }));
}

/** Project files named in the rules (items[].rule) that exist: unique, at most RULE_FILES_MAX. */
function namedInRules(items, exists) {
  const found = new Set();
  for (const item of items || []) {
    // ':' is a separator, so "file.js:12" gives the file and a URL leaves a token starting with "//"
    for (const word of String((item && item.rule) || '').split(/[\s"'`«»“”()[\]{}<>,;:!?*|=]+/)) {
      const p = word.replace(/\\/g, '/').replace(/\.+$/, '').replace(/^(\.\/)+/, '');
      if (!/[^/]\.[A-Za-z0-9]{1,8}$/.test(p) || p.startsWith('/') || p.split('/').includes('..')) continue;
      if (!found.has(p) && exists(p)) found.add(p);
      if (found.size >= RULE_FILES_MAX) return [...found];
    }
  }
  return [...found];
}

/** The block of facts: every changed file and the test run made by the system (test = {ok, result} or null). */
function factsText({ changed, test }) {
  const files = changed.length ? changed.map((c) => `- ${c.path} (${c.state})`).join('\n') : '(none)';
  const run = test ? `${test.ok ? 'passed' : test.timedOut ? 'did not finish in time (not a test failure)' : 'FAILED'}\n${String(test.result ?? '').slice(-TEST_TAIL)}` : 'not available';
  return `ALL CHANGED FILES (complete list):\n${files}\n\nTEST RUN (made by the system just now):\n${run}`;
}

module.exports = { changedList, namedInRules, factsText };
