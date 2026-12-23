// Runs the test suite with its own temporary folder, and removes that folder afterwards. The tests make many small folders
// (one per test); without this they pile up by the thousand in the system temp folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const own = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tests-'));
const files = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.js')).map((f) => path.join('test', f));
const env = { ...process.env, TEMP: own, TMP: own, TMPDIR: own };
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { cwd: root, env, stdio: 'inherit' });
try {
  fs.rmSync(own, { recursive: true, force: true }); // only the folder created above
} catch {
  /* a locked file is left for the next run of the system cleaner */
}
process.exit(r.status === null ? 1 : r.status);
