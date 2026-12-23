// Web reading for research: search the web and read pages as plain text. Off unless the owner switches it on.
// The core fetches; the page cannot do anything. Only http(s) pages on the public internet are read (no addresses of this
// computer or the home network), without cookies or logins, with size and time limits.
const dns = require('dns');
const net = require('net');

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) OfflineForeman/1.0';

/** True for an IP address of this computer or a private network. */
function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (v === 6) {
    const low = ip.toLowerCase();
    return low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80') || low.startsWith('::ffff:127.') || low.startsWith('::ffff:10.') || low.startsWith('::ffff:192.168.');
  }
  return true;
}

/** Host names that are never public. */
function isLocalName(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home');
}

/** True when [host] is on the owner's blocked list (the domain itself or a subdomain). */
function isBlockedDomain(host, blocked) {
  const h = String(host).toLowerCase();
  return (blocked || []).some((d) => {
    const x = String(d).toLowerCase().trim().replace(/^\*\./, '');
    return x && (h === x || h.endsWith(`.${x}`));
  });
}

/** Throws with a reason when [url] must not be fetched. Resolves the name and checks every address it points to. */
async function assertPublicUrl(url, { blockedDomains = [], lookup = (h) => dns.promises.lookup(h, { all: true }) } = {}) {
  let u;
  try { u = new URL(url); } catch { throw new Error('not a valid address'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http and https pages can be read');
  if (u.username || u.password) throw new Error('addresses with a login inside are not read');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isLocalName(host)) throw new Error('addresses on this computer or the home network are not read');
  if (isBlockedDomain(host, blockedDomains)) throw new Error('this site is on the blocked list');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('addresses on this computer or the home network are not read');
    return u;
  }
  let addrs;
  try { addrs = await lookup(host); } catch { throw new Error('the site name could not be resolved'); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('addresses on this computer or the home network are not read');
  return u;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', laquo: '"', raquo: '"', hellip: '...', copy: '(c)' };
const decode = (s) => String(s)
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

/** Readable text of an HTML page: title, text without scripts and menus, and the first links. */
function htmlToText(html, baseUrl = '', maxChars = 14000) {
  let h = String(html);
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [, ''])[1]).replace(/\s+/g, ' ').trim();
  h = h.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template|iframe|canvas)[\s\S]*?<\/\1>/gi, ' ');
  const main = /<(main|article)[\s\S]*?<\/\1>/i.exec(h);
  if (main && main[0].length > 800) h = main[0];
  else h = h.replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, ' ');
  const links = [];
  h.replace(/<a\s[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const text = decode(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (text.length > 3 && links.length < 25) {
      try { links.push({ text: text.slice(0, 80), url: new URL(decode(href), baseUrl || undefined).href }); } catch { /* relative link without a base */ }
    }
    return '';
  });
  const text = decode(h
    .replace(/<\/(p|div|h[1-6]|tr|section|br|ul|ol|table|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: text.length > maxChars ? `${text.slice(0, maxChars)}\n(cut)` : text, links, chars: text.length };
}

/** Reads one response body up to the size cap. */
async function readBody(res, cap = MAX_BYTES) {
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > cap) {
      chunks.push(value.subarray(0, value.length - (size - cap)));
      try { await reader.cancel(); } catch { /* already closed */ }
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/**
 * Fetches [url] with every redirect checked again, no cookies, a size cap and a time limit.
 * deps: fetchFn (default global fetch), lookup (DNS), blockedDomains. Returns {url, status, type, body (Buffer)}.
 */
async function fetchPublic(url, { fetchFn = fetch, lookup, blockedDomains = [], accept = 'text/html,application/xhtml+xml,text/plain;q=0.9' } = {}) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertPublicUrl(current, { blockedDomains, lookup });
    const res = await fetchFn(current, { redirect: 'manual', credentials: 'omit', headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'ru,en;q=0.8' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), current).href;
      continue;
    }
    return { url: current, status: res.status, type: String(res.headers.get('content-type') || '').toLowerCase(), body: await readBody(res) };
  }
  throw new Error('too many redirects');
}

/** The text of a page, or throws. [url] is any public http(s) address. */
async function readPage(url, deps = {}) {
  const r = await fetchPublic(url, deps);
  if (r.status >= 400) throw new Error(`the site answered ${r.status}`);
  if (r.type && !/text\/(html|plain)|xhtml|xml|json/.test(r.type)) throw new Error(`this is not a web page (${r.type.split(';')[0]}); it is not read`);
  const raw = r.body.toString('utf8');
  if (/json|plain/.test(r.type) && !/<html/i.test(raw)) return { url: r.url, title: '', text: raw.slice(0, 14000), links: [], chars: raw.length };
  return { url: r.url, ...htmlToText(raw, r.url) };
}

/** Real address behind a search engine's redirect link. */
function unwrapResultUrl(href) {
  try {
    const u = new URL(decode(href), 'https://duckduckgo.com');
    const target = u.searchParams.get('uddg');
    return target ? decodeURIComponent(target) : u.href;
  } catch {
    return '';
  }
}

/** Results from the page html.duckduckgo.com/html/?q=... (the lightweight page meant for plain clients). */
function parseDuckDuckGo(html) {
  const out = [];
  const re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,1500}?)(?=<a[^>]*class="[^"]*result__a|$)/gi;
  let m;
  while ((m = re.exec(html)) !== null && out.length < 10) {
    const url = unwrapResultUrl(m[1]);
    const title = decode(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const sn = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(m[3]);
    const snippet = sn ? decode(sn[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
    if (/^https?:\/\//.test(url) && title && !/duckduckgo\.com\/y\.js/.test(url)) out.push({ title: title.slice(0, 160), url, snippet: snippet.slice(0, 300) });
  }
  return out;
}

/** Results from a Bing result page (used when the first engine gives nothing). */
function parseBing(html) {
  const out = [];
  const re = /<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = re.exec(html)) !== null && out.length < 10) {
    const title = decode(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const p = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(m[3]);
    out.push({ title: title.slice(0, 160), url: decode(m[1]), snippet: p ? decode(p[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 300) : '' });
  }
  return out;
}

/** Web search: DuckDuckGo first, Bing when it returns nothing. Returns [{title, url, snippet}]; throws when nothing could be asked. */
async function webSearch(query, deps = {}) {
  const q = String(query || '').trim().slice(0, 300);
  if (!q) throw new Error('empty query');
  const tries = [
    { url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, parse: parseDuckDuckGo },
    { url: `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=ru`, parse: parseBing },
  ];
  let lastError = null;
  for (const t of tries) {
    try {
      const r = await fetchPublic(t.url, { ...deps, blockedDomains: [] });
      const results = t.parse(r.body.toString('utf8')).filter((x) => !isBlockedDomain(new URL(x.url).hostname, deps.blockedDomains));
      if (results.length) return results;
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) throw lastError;
  return [];
}

module.exports = { isPrivateIp, isLocalName, isBlockedDomain, assertPublicUrl, htmlToText, fetchPublic, readPage, parseDuckDuckGo, parseBing, unwrapResultUrl, webSearch };
