const test = require('node:test');
const assert = require('node:assert');
const { extractPdfText, resolvePdfAttachments } = require('../src/main/pdftext');

/** A tiny one-page PDF with the given text lines in Helvetica; the cross-reference table is written correctly. */
function makePdf(lines) {
  const stream = `BT /F1 14 Tf 72 720 Td 18 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('the text of a PDF is read', async () => {
  const r = await extractPdfText(makePdf(['Hello PDF world', 'Second line of text']));
  assert.strictEqual(r.pages, 1);
  assert.match(r.text, /--- page 1 ---/);
  assert.match(r.text, /Hello PDF world/);
  assert.match(r.text, /Second line of text/);
});

test('bad input is refused with a reason and never throws', async () => {
  assert.match((await extractPdfText(Buffer.from('not a pdf at all'))).error, /not a PDF/);
  assert.match((await extractPdfText(Buffer.alloc(0))).error, /empty/);
  assert.match((await extractPdfText(Buffer.from('%PDF-1.4\ngarbage garbage'))).error, /could not be read|no text layer/);
});

test('PDF attachments become text attachments, others pass through', async () => {
  const pdf = makePdf(['Quarterly report']).toString('base64');
  const r = await resolvePdfAttachments([{ name: 'a.pdf', kind: 'pdf', data: pdf }, { name: 'n.txt', kind: 'text', text: 'hi' }]);
  assert.strictEqual(r.list.length, 2);
  assert.deepStrictEqual([r.list[0].kind, r.list[1].kind], ['text', 'text']);
  assert.match(r.list[0].text, /\[PDF, 1 pages\][\s\S]*Quarterly report/);
  assert.match((await resolvePdfAttachments([{ name: 'x.pdf', kind: 'pdf', data: '!!!' }])).error, /damaged/);
  assert.match((await resolvePdfAttachments([{ name: 'x.pdf', kind: 'pdf', data: Buffer.from('junk').toString('base64') }])).error, /x\.pdf: /);
});
