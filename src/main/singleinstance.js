/**
 * One running copy of OfflineForeman. A second start hands over to the first one (onSecond) and quits.
 * With HUB_DATA_DIR set (tests use their own data folder) no lock is taken.
 * Returns true when this process may go on.
 */
function acquire(app, env, onSecond) {
  if (env && env.HUB_DATA_DIR) return true;
  if (!app.requestSingleInstanceLock()) return false;
  app.on('second-instance', onSecond);
  return true;
}

module.exports = { acquire };
