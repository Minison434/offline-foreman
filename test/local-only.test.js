const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.(js|html|json)$/.test(e.name) ? [p] : [];
  });
}

// The hub must never talk to a paid or remote model service: only the local Ollama on this computer.
test('no source file names a remote host or a paid model service', () => {
  const all = [...files(path.join(root, 'src')), ...files(path.join(root, 'tools'))];
  const urlRe = /https?:\/\/([^/\s'"`:]+)/g;
  for (const f of all) {
    // the list of cloud providers the owner may connect (off by default) is the one place that names remote hosts
    if (path.basename(f) === 'cloud-providers.js') continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(urlRe)) {
      // search pages are opened in the person's own browser by the operator; OfflineForeman itself never fetches them
      // quick/sites.json is the list of short site names: those sites are only opened in the person's own browser, never fetched by OfflineForeman
      const browserOnly = (path.basename(f) === 'operator.js' && ['duckduckgo.com', 'www.google.com', 'www.bing.com'].includes(m[1])) || (path.basename(f) === 'webreader.js' && ['duckduckgo.com', 'html.duckduckgo.com', 'www.bing.com'].includes(m[1])) || (path.basename(f) === 'sites.json' && f.includes('quick'));
      // ручной список скачивания STT (tools/voice-fetch.js), OfflineForeman сам не ходит
      const sttManifest = path.relative(root, f) === path.join('src', 'main', 'voice', 'manifest.json') && ['github.com', 'huggingface.co'].includes(m[1]);
      assert.ok(browserOnly || sttManifest || ['127.0.0.1', 'localhost', '[::1]'].includes(m[1]), `${path.relative(root, f)} mentions remote host ${m[1]}`);
    }
    assert.ok(!/openrouter|api\.anthropic|api\.openai|generativelanguage|api\.mistral|api\.cohere/i.test(text), `${path.relative(root, f)} names a paid model service`);
  }
});

test('the app has no runtime dependencies that could reach a remote service', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  // pdfjs-dist is a parser: it is only given the bytes of a file (never an address), so it has nothing to fetch
  assert.deepStrictEqual(Object.keys(pkg.dependencies || {}), ['pdfjs-dist']);
  assert.match(pkg.dependencies['pdfjs-dist'], /^\d+\.\d+\.\d+$/, 'pinned to an exact version');
  const src = fs.readFileSync(path.join(root, 'src', 'main', 'pdftext.js'), 'utf8');
  assert.doesNotMatch(src, /getDocument\(\{\s*url|httpHeaders|withCredentials|fetch\(/, 'the parser is never pointed at an address');
  assert.match(src, /getDocument\(\{ data:/);
});
