'use strict';
// Links for tests. Windows without the symlink privilege (no administrator, no developer mode): a folder link is made as
// a junction, which needs no right; a file link cannot be made, such a test is skipped with FILE_LINKS as the reason.
const fs = require('fs');
const os = require('os');
const path = require('path');

function fileLinksDenied() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'link-probe-'));
  try {
    fs.writeFileSync(path.join(d, 'a'), 'a');
    fs.symlinkSync(path.join(d, 'a'), path.join(d, 'b'), 'file');
    return false;
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    return 'a file symlink needs a privilege on this Windows (EPERM)';
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

/** A link at [p] to the folder [target] (a relative target counts from the folder of p). */
function dirLink(target, p) {
  if (process.platform === 'win32') fs.symlinkSync(path.resolve(path.dirname(p), target), p, 'junction');
  else fs.symlinkSync(target, p, 'dir');
}

module.exports = { dirLink, FILE_LINKS: fileLinksDenied() };
