// A small, safe Markdown reader for the answers: it only produces a tree of plain data. The window builds elements from
// it with textContent, so nothing from a model's answer is ever interpreted as HTML. Links are shown as text, not opened.
// Blocks: heading, paragraph, list (bullet/ordered), quote, table, rule. Inline: bold, italic, code, link.
const Markdown = (() => {
  const INLINE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|(?<![\w*])\*[^*\s][^*\n]*\*(?![\w*])|(?<!\w)_[^_\s][^_\n]*_(?!\w))/;

  /** Splits one line of text into [{t:'text'|'b'|'i'|'code'|'link', text, href?}]. */
  function inline(text) {
    const out = [];
    for (const piece of String(text).split(INLINE)) {
      if (!piece) continue;
      let m;
      if ((m = /^\*\*([^*\n]+)\*\*$/.exec(piece)) || (m = /^__([^_\n]+)__$/.exec(piece))) out.push({ t: 'b', text: m[1] });
      else if ((m = /^`([^`\n]+)`$/.exec(piece))) out.push({ t: 'code', text: m[1] });
      else if ((m = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(piece))) out.push({ t: 'link', text: m[1], href: m[2] });
      else if ((m = /^\*([^*\s][^*\n]*)\*$/.exec(piece)) || (m = /^_([^_\s][^_\n]*)_$/.exec(piece))) out.push({ t: 'i', text: m[1] });
      else out.push({ t: 'text', text: piece });
    }
    return out;
  }

  const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSep = (l) => isRow(l) && cells(l).every((c) => /^:?-{2,}:?$/.test(c));
  const BULLET = /^\s*[-*•]\s+(.*)$/;
  const ORDERED = /^\s*\d{1,3}[.)]\s+(.*)$/;

  /** Text -> blocks. Never throws. */
  function parse(text) {
    const lines = String(text).replace(/\r/g, '').split('\n');
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }
      let m;
      if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
        blocks.push({ type: 'heading', level: Math.min(m[1].length, 4), inline: inline(m[2]) });
        i += 1;
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        blocks.push({ type: 'rule' });
        i += 1;
      } else if (isRow(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
        const head = cells(line).map(inline);
        i += 2;
        const rows = [];
        while (i < lines.length && isRow(lines[i])) { rows.push(cells(lines[i]).map(inline)); i += 1; }
        blocks.push({ type: 'table', head, rows });
      } else if (BULLET.test(line) || ORDERED.test(line)) {
        const ordered = ORDERED.test(line) && !BULLET.test(line);
        const items = [];
        while (i < lines.length && (ordered ? ORDERED : BULLET).test(lines[i])) {
          items.push(inline((ordered ? ORDERED : BULLET).exec(lines[i])[1]));
          i += 1;
        }
        blocks.push({ type: 'list', ordered, items });
      } else if (/^\s*>/.test(line)) {
        const quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) { quote.push(lines[i].replace(/^\s*>\s?/, '')); i += 1; }
        blocks.push({ type: 'quote', inline: inline(quote.join(' ')) });
      } else {
        const para = [];
        while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|\s*>|\s*([-*•]|\d{1,3}[.)])\s)/.test(lines[i]) && !(isRow(lines[i]) && i + 1 < lines.length && isSep(lines[i + 1]))) {
          para.push(lines[i]);
          i += 1;
        }
        if (!para.length) { para.push(lines[i]); i += 1; }
        blocks.push({ type: 'paragraph', inline: inline(para.join('\n')) });
      }
    }
    return blocks;
  }

  /** Builds the blocks as DOM elements inside [parent]; [make(tag, class, text)] creates one element. */
  function render(parent, text, make) {
    const put = (host, parts) => {
      for (const p of parts) {
        if (p.t === 'text') host.appendChild(document.createTextNode(p.text));
        else {
          const tag = { b: 'strong', i: 'em', code: 'code', link: 'span' }[p.t];
          const node = make(tag, p.t === 'link' ? 'mdlink' : '', p.text);
          if (p.t === 'link') node.title = p.href;
          host.appendChild(node);
        }
      }
    };
    for (const b of parse(text)) {
      if (b.type === 'heading') { const h = make('div', `mdh mdh${b.level}`); put(h, b.inline); parent.appendChild(h); }
      else if (b.type === 'paragraph') { const p = make('div', 'p'); put(p, b.inline); parent.appendChild(p); }
      else if (b.type === 'quote') { const q = make('blockquote', 'mdquote'); put(q, b.inline); parent.appendChild(q); }
      else if (b.type === 'rule') parent.appendChild(make('hr', 'mdrule'));
      else if (b.type === 'list') {
        const ul = make(b.ordered ? 'ol' : 'ul', 'mdlist');
        for (const item of b.items) { const li = make('li'); put(li, item); ul.appendChild(li); }
        parent.appendChild(ul);
      } else if (b.type === 'table') {
        const wrap = make('div', 'mdtablewrap');
        const table = make('table', 'mdtable');
        const tr = make('tr');
        for (const c of b.head) { const th = make('th'); put(th, c); tr.appendChild(th); }
        table.appendChild(make('thead')).appendChild(tr);
        const body = make('tbody');
        for (const r of b.rows) { const row = make('tr'); for (const c of r) { const td = make('td'); put(td, c); row.appendChild(td); } body.appendChild(row); }
        table.appendChild(body);
        wrap.appendChild(table);
        parent.appendChild(wrap);
      }
    }
  }

  return { parse, inline, render };
})();
if (typeof module !== 'undefined') module.exports = Markdown;
