const test = require('node:test');
const assert = require('node:assert');
const { isPrivateIp, isLocalName, isBlockedDomain, assertPublicUrl, htmlToText, fetchPublic, readPage, parseDuckDuckGo, parseBing, unwrapResultUrl, webSearch } = require('../src/main/webreader');
const { createOperator } = require('../src/main/operator');
const { defaults } = require('../src/main/settings');

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

test('private and local addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.5', '172.16.0.1', '172.31.255.255', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) assert.strictEqual(isPrivateIp(ip), true, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:2800:220:1::1']) assert.strictEqual(isPrivateIp(ip), false, ip);
  for (const h of ['localhost', 'a.localhost', 'router.local', 'x.internal', 'nas.lan', '']) assert.strictEqual(isLocalName(h), true, h);
  assert.strictEqual(isLocalName('example.org'), false);
  assert.strictEqual(isBlockedDomain('news.bad.com', ['bad.com']), true);
  assert.strictEqual(isBlockedDomain('notbad.com', ['bad.com']), false);
  assert.strictEqual(isBlockedDomain('x.org', ['*.bad.com', '']), false);
});

test('only public http(s) pages pass the check, names are resolved and every address is checked', async () => {
  const ok = await assertPublicUrl('https://example.org/a?b=1', { lookup: publicLookup });
  assert.strictEqual(ok.hostname, 'example.org');
  const bad = [
    ['file:///C:/Windows/win.ini', /only http/],
    ['ftp://example.org/x', /only http/],
    ['http://localhost:11434/api/tags', /home network/],
    ['http://127.0.0.1/', /home network/],
    ['http://[::1]/', /home network/],
    ['http://192.168.1.1/', /home network/],
    ['https://user:pass@example.org/', /login/],
    ['not a url', /not a valid/],
  ];
  for (const [u, re] of bad) await assert.rejects(assertPublicUrl(u, { lookup: publicLookup }), re, u);
  await assert.rejects(assertPublicUrl('https://sneaky.example/', { lookup: async () => [{ address: '93.184.216.34' }, { address: '10.0.0.7' }] }), /home network/); // one private address is enough to refuse
  await assert.rejects(assertPublicUrl('https://sub.blocked.org/', { lookup: publicLookup, blockedDomains: ['blocked.org'] }), /blocked list/);
  await assert.rejects(assertPublicUrl('https://nowhere.example/', { lookup: async () => { throw new Error('ENOTFOUND'); } }), /resolved/);
});

test('page text: title, no scripts or menus, lists, entities, links with full addresses', () => {
  const html = '<html><head><title>Node &amp; npm</title><script>alert(1)</script></head><body><nav>MENU</nav><main>' + '<h1>Release</h1><p>Version <b>24.1</b> is out.</p><ul><li>fast</li><li>safe</li></ul><a href="/docs/v24">Read the docs</a><p>' + 'x'.repeat(900) + '</p></main><footer>FOOT</footer></body></html>';
  const r = htmlToText(html, 'https://nodejs.org/en');
  assert.strictEqual(r.title, 'Node & npm');
  assert.match(r.text, /Release\nVersion 24\.1 is out\./);
  assert.match(r.text, /- fast\n- safe/);
  assert.doesNotMatch(r.text, /alert|MENU|FOOT/);
  assert.deepStrictEqual(r.links[0], { text: 'Read the docs', url: 'https://nodejs.org/docs/v24' });
  const long = htmlToText('<p>' + 'word '.repeat(10000) + '</p>', '', 1000);
  assert.ok(long.text.length < 1100 && long.text.endsWith('(cut)'));
});

function res(status, body, headers = {}) {
  const bytes = Buffer.from(body);
  return { status, headers: { get: (k) => headers[k.toLowerCase()] || null }, body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); } }) };
}

test('fetching: every redirect is checked, the size is capped, bad types and errors are reported', async () => {
  const hops = [];
  const fetchFn = async (u) => {
    hops.push(u);
    if (u === 'https://a.example/') return res(302, '', { location: 'http://10.0.0.1/admin' });
    if (u === 'https://b.example/') return res(302, '', { location: 'https://c.example/final' });
    if (u === 'https://c.example/final') return res(200, '<title>Done</title><p>Hello world text</p>', { 'content-type': 'text/html; charset=utf-8' });
    if (u === 'https://img.example/') return res(200, 'GIF89a', { 'content-type': 'image/gif' });
    if (u === 'https://gone.example/') return res(404, 'no', { 'content-type': 'text/html' });
    return res(500, '');
  };
  const deps = { fetchFn, lookup: async (h) => [{ address: h === '10.0.0.1' ? '10.0.0.1' : '93.184.216.34' }] };
  await assert.rejects(readPage('https://a.example/', deps), /home network/); // redirect into the private network
  const page = await readPage('https://b.example/', deps);
  assert.deepStrictEqual([page.url, page.title, /Hello world/.test(page.text)], ['https://c.example/final', 'Done', true]);
  await assert.rejects(readPage('https://img.example/', deps), /not a web page/);
  await assert.rejects(readPage('https://gone.example/', deps), /answered 404/);
  const big = await fetchPublic('https://big.example/', { ...deps, fetchFn: async () => res(200, 'x'.repeat(3 * 1024 * 1024), { 'content-type': 'text/html' }) });
  assert.ok(big.body.length <= 2 * 1024 * 1024);
  const loop = async () => res(302, '', { location: 'https://loop.example/' });
  await assert.rejects(fetchPublic('https://loop.example/', { fetchFn: loop, lookup: publicLookup }), /too many redirects/);
});

test('search result pages are parsed (DuckDuckGo link wrapper unwrapped, Bing as fallback)', async () => {
  const ddg = '<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fabout%2Freleases&amp;rut=abc">Node.js Releases</a><a class="result__snippet" href="x">The <b>LTS</b> schedule &amp; dates</a></div>' +
    '<div class="result"><a class="result__a" href="https://example.org/two">Second result</a><a class="result__snippet" href="x">Second snippet</a></div>';
  const r = parseDuckDuckGo(ddg);
  assert.deepStrictEqual(r.map((x) => x.url), ['https://nodejs.org/en/about/releases', 'https://example.org/two']);
  assert.strictEqual(r[0].snippet, 'The LTS schedule & dates');
  assert.strictEqual(unwrapResultUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.org%2Fx%3Fy%3D1'), 'https://a.org/x?y=1');
  const bing = '<li class="b_algo"><h2><a href="https://bing.example/p">Bing Title</a></h2><div><p>Bing snippet text</p></div></li>';
  assert.deepStrictEqual(parseBing(bing)[0], { title: 'Bing Title', url: 'https://bing.example/p', snippet: 'Bing snippet text' });
  const calls = [];
  const fetchFn = async (u) => { calls.push(new URL(u).hostname); return calls.length === 1 ? res(200, '<html>nothing here</html>', { 'content-type': 'text/html' }) : res(200, bing, { 'content-type': 'text/html' }); };
  const found = await webSearch('node lts', { fetchFn, lookup: publicLookup });
  assert.deepStrictEqual([calls[0], calls[1], found[0].title], ['html.duckduckgo.com', 'www.bing.com', 'Bing Title']);
  await assert.rejects(webSearch('  ', { fetchFn, lookup: publicLookup }), /empty query/);
  const filtered = await webSearch('q', { fetchFn: async () => res(200, ddg, { 'content-type': 'text/html' }), lookup: publicLookup, blockedDomains: ['example.org'] });
  assert.deepStrictEqual(filtered.map((x) => x.url), ['https://nodejs.org/en/about/releases']);
});

function operator(over = {}) {
  const settings = { ...defaults(), webSearchEnabled: true, allowFileRead: true, maxPagesPerResearch: 2, ...over };
  const log = { searches: [], pages: [], urls: [] };
  const o = createOperator({
    getSettings: () => settings,
    deps: {
      listApps: async () => [],
      launchApp: () => {},
      openUrl: async (u) => log.urls.push(u),
      openPath: async () => '',
      confirm: async () => true,
      webSearch: async (q) => { log.searches.push(q); return [{ title: 'T', url: 'https://x.example/', snippet: 's' }]; },
      readPage: async (u) => { log.pages.push(u); return { title: 'Page', url: u, text: 'body text', links: [{ text: 'more', url: 'https://x.example/more' }] }; },
    },
  });
  return { o, log, settings };
}

test('operator: search and read work when switched on, off when not, with a page limit per task', async () => {
  const off = operator({ webSearchEnabled: false });
  assert.match((await off.o.run('search_internet', { query: 'x' })).result, /off in the protection settings/);
  assert.match((await off.o.run('read_page', { url: 'https://x.example/' })).result, /off in the protection settings/);
  const { o, log } = operator();
  const s = await o.run('search_internet', { query: 'node lts' });
  assert.match(s.result, /1\. T\n   https:\/\/x\.example\/\n   s/);
  assert.match((await o.run('read_page', { url: 'https://x.example/a' })).result, /Title: Page\nAddress: https:\/\/x\.example\/a\n\nbody text[\s\S]*Links on the page:\n- more: /);
  await o.run('read_page', { url: 'https://x.example/b' });
  assert.match((await o.run('read_page', { url: 'https://x.example/c' })).result, /page limit of 2 per task reached/);
  o.begin(); // a new task starts again from zero
  assert.strictEqual((await o.run('read_page', { url: 'https://x.example/d' })).ok, true);
  assert.deepStrictEqual(log.pages, ['https://x.example/a', 'https://x.example/b', 'https://x.example/d']);
});

test('operator: after a file was read, no web tool may be used in that task', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taint-'));
  fs.writeFileSync(path.join(root, 'secret.txt'), 'private notes');
  const { o, log } = operator({ allowedFolders: [root] });
  assert.strictEqual((await o.run('search_internet', { query: 'before' })).ok, true);
  assert.strictEqual((await o.run('read_file', { path: path.join(root, 'secret.txt') })).ok, true);
  for (const [tool, args] of [['search_internet', { query: 'private notes' }], ['read_page', { url: 'https://x.example/?q=private+notes' }], ['open_url', { url: 'https://x.example/?q=private+notes' }], ['web_search', { query: 'private notes' }]]) {
    const r = await o.run(tool, args);
    assert.strictEqual(r.ok, false, tool);
    assert.match(r.result, /file contents were read in this task/);
  }
  assert.deepStrictEqual([log.searches, log.pages, log.urls], [['before'], [], []]);
  o.begin();
  assert.strictEqual((await o.run('search_internet', { query: 'after' })).ok, true); // the next task is clean
});

const { createEngine } = require('../src/main/engine');
const fsx = require('fs');
const osx = require('os');
const pathx = require('path');

function researchEngine(modelSteps, over = {}) {
  const { o } = operator(over);
  const settings = { ...defaults(), gpuLock: false, criticEnabled: false, webSearchEnabled: true, allowComputerActions: true, ...over };
  let i = 0;
  const seen = [];
  const eng = createEngine({
    getSettings: () => settings,
    dataDir: fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'res-')),
    operator: o,
    chat: async (req) => { seen.push(req); return modelSteps[Math.min(i++, modelSteps.length - 1)]; },
  });
  return { eng, seen };
}
const call = (name, args) => ({ content: '', toolCalls: [{ function: { name, arguments: args } }] });
const opTask = { title: 'Research', role: 'operator', goal: 'Find out the LTS version', inputs: [], constraints: [], acceptance: [], output_format: 'report', language: 'none', tests: '', skill: '', reply_language: 'English', source: '', subtasks: [], analysis: false };

test('research: a report from snippets alone is sent back to read pages first', async () => {
  const { eng, seen } = researchEngine([
    call('search_internet', { query: 'node lts' }),
    { content: 'Report from snippets: version 99' }, // tries to finish without reading
    call('read_page', { url: 'https://x.example/' }),
    call('read_page', { url: 'https://x.example/b' }),
    { content: 'Report: version 24, source https://x.example/' },
  ]);
  const events = [];
  await eng.run(opTask, (e) => events.push(e));
  assert.ok(events.some((e) => e.type === 'nudge' && e.read === 0));
  const done = events.at(-1);
  assert.match(done.content, /^Report: version 24/);
  assert.match(done.content, /Source check: pages read: 2\./);
  assert.doesNotMatch(done.content, /never appeared/);
  assert.ok(seen.some((r) => r.messages.some((m) => /Before you report, read at least 2/.test(String(m.content)))));
});

test('research: links the tools never returned are flagged, and an unread report says so', async () => {
  const { eng } = researchEngine([
    call('search_internet', { query: 'q' }),
    call('read_page', { url: 'https://x.example/' }),
    call('read_page', { url: 'https://x.example/b' }),
    { content: 'See https://x.example/ and https://invented.example/page for details.' },
  ]);
  const events = [];
  await eng.run(opTask, (e) => events.push(e));
  assert.match(events.at(-1).content, /never appeared in any tool result, do not trust them: https:\/\/invented\.example\/page/);
  const lazy = researchEngine([call('search_internet', { query: 'q' }), { content: 'Done.' }], { maxPagesPerResearch: 1 });
  const ev2 = [];
  await lazy.eng.run({ ...opTask, reply_language: 'Russian' }, (e) => ev2.push(e));
  // it was nudged once (needs 1 page), kept refusing, and the report says no page was read
  assert.match(ev2.at(-1).content, /Проверка источников: прочитано страниц: 0\./);
  assert.match(ev2.at(-1).content, /Ни одна страница не была прочитана/);
});

test('no research discipline when web research is off', async () => {
  const { eng } = researchEngine([call('open_url', { url: 'https://example.org/' }), { content: 'Opened.' }], { webSearchEnabled: false });
  const events = [];
  await eng.run({ ...opTask, role: 'operator' }, (e) => events.push(e));
  assert.strictEqual(events.at(-1).content, 'Opened.');
  assert.ok(!events.some((e) => e.type === 'nudge'));
});
