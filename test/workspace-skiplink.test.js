'use strict';
// skipLink hides a link named like a skipped folder only in a swarm copy (root override set).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace } = require('../src/main/workspace');
const { defaults } = require('../src/main/settings');
const { dirLink } = require('./links');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-'));

// a project with a node_modules link (to a folder outside) and a plain file
function project() {
  const dir = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'lib.js'), 'lib\n');
  fs.writeFileSync(path.join(dir, 'app.js'), 'app\n');
  dirLink(outside, path.join(dir, 'node_modules'));
  return { dir, outside };
}

function ws(dir) {
  const settings = { ...defaults(), workspaceFolder: dir, allowFileRead: true };
  return createWorkspace({ getSettings: () => settings, deps: {}, checkpointDir: path.join(tmp(), 'cp') });
}

test('without a root override a node_modules link is listed as before', async () => {
  const { dir } = project();
  const w = ws(dir);
  const tree = (await w.run('ws_tree', {})).result;
  assert.match(tree, /node_modules/);
  assert.match(tree, /app\.js/);
});

test('with a root override (a swarm copy) the node_modules link is hidden', async () => {
  const { dir } = project();
  const copy = tmp(); // another folder used as the copy root
  fs.writeFileSync(path.join(copy, 'copy.js'), 'c\n');
  // Windows: a junction to a folder (a file link needs a privilege there)
  if (process.platform === 'win32') dirLink(dir, path.join(copy, 'node_modules'));
  else fs.symlinkSync(path.join(dir, 'app.js'), path.join(copy, 'node_modules'));
  const w = ws(dir);
  w.setRootOverride(copy);
  const tree = (await w.run('ws_tree', {})).result;
  assert.match(tree, /copy\.js/);
  assert.doesNotMatch(tree, /node_modules/);
  w.setRootOverride(null);
  const back = (await w.run('ws_tree', {})).result;
  assert.match(back, /node_modules/);
});
