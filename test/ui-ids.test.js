// Every element id the renderer scripts look up must exist in index.html, ids must not repeat,
// and the ids that were on the page before the sidebar redesign must all still be there.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'src', 'renderer');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const html = read('index.html');

const htmlIds = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

// Literal ids used by the scripts: $('id'), $("id"), getElementById('id'); voice-samples.js has el('id') = getElementById.
function literalIds(file, patterns) {
  const src = read(file);
  const out = new Set();
  for (const re of patterns) for (const m of src.matchAll(re)) out.add(m[1]);
  return out;
}
const DOLLAR = /\$\(\s*['"]([\w-]+)['"]\s*\)/g;
const GETBY = /getElementById\(\s*['"]([\w-]+)['"]\s*\)/g;
const EL = /\bel\(\s*['"]([\w-]+)['"]\s*\)/g;

test('every id looked up in renderer.js, board.js and voice-samples.js exists in index.html', () => {
  const have = new Set(htmlIds);
  const used = new Map();
  for (const id of literalIds('renderer.js', [DOLLAR, GETBY])) used.set(id, 'renderer.js');
  for (const id of literalIds('board.js', [DOLLAR, GETBY])) used.set(id, 'board.js');
  for (const id of literalIds('voice-samples.js', [DOLLAR, GETBY, EL])) used.set(id, 'voice-samples.js');
  assert.ok(used.size > 50, 'the scripts were scanned');
  const missing = [...used].filter(([id]) => !have.has(id)).map(([id, f]) => `${f}: #${id}`);
  assert.deepStrictEqual(missing, [], 'ids used by scripts but absent from index.html');
});

test('show() targets exist: tab-* and view-* for every page view', () => {
  const have = new Set(htmlIds);
  for (const v of ['chat', 'models', 'memory', 'skills']) {
    assert.ok(have.has(`tab-${v}`), `#tab-${v} exists`);
    assert.ok(have.has(`view-${v}`), `#view-${v} exists`);
  }
});

test('settings: the sidebar tab, the voice section and the dialog exist (view-security is gone on purpose)', () => {
  const have = new Set(htmlIds);
  assert.ok(have.has('tab-security'), '#tab-security exists');
  assert.ok(have.has('settingsdlg'), '#settingsdlg exists');
  assert.ok(have.has('view-samples'), '#view-samples exists');
  assert.ok(have.has('tab-samples'), '#tab-samples exists');
  assert.ok(!have.has('view-security'), '#view-security is removed');
});

test('no duplicate ids in index.html', () => {
  const seen = new Set();
  const dup = [];
  for (const id of htmlIds) {
    if (seen.has(id)) dup.push(id);
    seen.add(id);
  }
  assert.deepStrictEqual(dup, []);
});

test('ids from the page before the redesign are all still present (except save, removed on purpose)', () => {
  // Taken from `git show HEAD:src/renderer/index.html` before the P5 change.
  const before = `app side lang newchat tab-chat tab-models tab-memory tab-skills tab-security tab-samples chatsearch chats status
center title railbar railtext rexpand view-chat log welcome welcomechips view-models killall agentmsg cloud-box cloud-provider
cloud-url cloud-key cloud-save cloud-clear cloud-state models view-memory msemantic msemantictext msemantictest mproject
mnewproject mswitch mmsg mnotes mnotekind mnotetext mnoteadd mtasks mchats mjournal mchatview view-skills skillproblems skills
learndesc learn learnmsg newskillname newskill skillmsg skilleditor skilltitle skilltext skillsave skillclose file
problems settings reset saved view-samples samp-start samp-body samp-count samp-list samp-delall samp-exit samp-status composer
jump slashmenu directbar directtext directoff attachments filepick chatform attach input stop send inputbar autonomylabel
autonomy inputhint right rcollapse board machine ctxcard ctx`.split(/\s+/).filter(Boolean);
  const have = new Set(htmlIds);
  const missing = before.filter((id) => !have.has(id));
  assert.deepStrictEqual(missing, []);
});
