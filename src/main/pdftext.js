// Text of a PDF the person attached. The file is untrusted input, so it is parsed with pdf.js without scripts or font loading,
// under a size, page and time limit, in the main process; only plain text leaves this module.
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_PAGES = 300;
const MAX_CHARS = 250000;
const TIMEOUT_MS = 30000;

let pdfjs = null;
async function lib() {
  if (!pdfjs) pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs;
}

/** {text, pages, truncated} or {error}. [data] is a Buffer or Uint8Array. Never throws. */
async function extractPdfText(data) {
  if (!data || !data.length) return { error: 'the file is empty' };
  if (data.length > MAX_BYTES) return { error: `the PDF is larger than ${MAX_BYTES / 1024 / 1024} MB` };
  const head = Buffer.from(data.subarray(0, 8)).toString('latin1');
  if (!head.startsWith('%PDF')) return { error: 'this is not a PDF file' };
  let task;
  try {
    const pdf = await lib();
    task = pdf.getDocument({ data: new Uint8Array(data), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 });
    const work = (async () => {
      const doc = await task.promise;
      const pages = Math.min(doc.numPages, MAX_PAGES);
      const parts = [];
      let chars = 0;
      let truncated = doc.numPages > pages;
      for (let n = 1; n <= pages && chars < MAX_CHARS; n++) {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        let text = '';
        for (const it of content.items) {
          if (typeof it.str !== 'string') continue;
          text += it.str;
          text += it.hasEOL ? '\n' : (it.str && !/\s$/.test(it.str) ? ' ' : '');
        }
        text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        page.cleanup();
        if (text) { parts.push(`--- page ${n} ---\n${text}`); chars += text.length; }
      }
      if (chars >= MAX_CHARS) truncated = true;
      return { text: parts.join('\n\n').slice(0, MAX_CHARS), pages: doc.numPages, truncated };
    })();
    const out = await Promise.race([work, new Promise((_, rej) => setTimeout(() => rej(new Error('reading the PDF took too long')), TIMEOUT_MS))]);
    if (!out.text.trim()) return { error: 'the PDF has no text layer (probably a scan); there is no OCR yet', pages: out.pages };
    return out;
  } catch (e) {
    const msg = String((e && e.message) || e);
    return { error: /password/i.test(msg) ? 'the PDF is protected by a password' : `the PDF could not be read: ${msg.slice(0, 120)}` };
  } finally {
    try { if (task) await task.destroy(); } catch { /* already closed */ }
  }
}

/**
 * Turns attachments of kind "pdf" ({name, data: base64}) into text attachments. Returns {list} or {error}.
 * Other attachments pass through unchanged.
 */
async function resolvePdfAttachments(list) {
  if (!Array.isArray(list)) return { list: [] };
  const out = [];
  for (const a of list) {
    if (a && a.kind === 'pdf') {
      if (typeof a.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(a.data)) return { error: `${String(a.name || 'file.pdf')}: damaged attachment` };
      const r = await extractPdfText(Buffer.from(a.data, 'base64'));
      if (r.error) return { error: `${String(a.name || 'file.pdf')}: ${r.error}` };
      out.push({ name: a.name, kind: 'text', text: `[PDF, ${r.pages} pages${r.truncated ? ', the text is cut' : ''}]\n${r.text}` });
    } else out.push(a);
  }
  return { list: out };
}

module.exports = { extractPdfText, resolvePdfAttachments, MAX_BYTES };
