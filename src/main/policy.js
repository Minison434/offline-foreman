const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Throws when [url] is not allowed by the security settings. */
function assertUrlAllowed(url, settings) {
  const u = new URL(url);
  if (settings.localOnly && !LOOPBACK.has(u.hostname)) {
    throw new Error(`blocked: ${u.hostname} is not a local address`);
  }
  const hostPort = u.port ? `${u.hostname}:${u.port}` : u.hostname;
  if (!settings.allowedHosts.includes(hostPort)) {
    throw new Error(`blocked: ${hostPort} is not in the allowed hosts`);
  }
}

module.exports = { assertUrlAllowed };
