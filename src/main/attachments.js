// Files and pictures the person attaches to a message. The window reads the files the person picked or dropped and hands
// them over as data; nothing here touches the disk. Text files become a block under the message (the existing long-text
// path then handles big ones), pictures go to the model that can see them as base64.

const MAX_FILES = 6;
const MAX_IMAGES = 4;
const MAX_TEXT_CHARS = 250000; // per file
const MAX_IMAGE_B64 = 8 * 1024 * 1024; // per picture, as base64 text

const cleanName = (n) => String(n || 'file').split(/[\\/]/).pop().replace(/[^\w.\- ()Ѐ-ӿ]+/g, '_').slice(0, 80) || 'file';

/**
 * [list]: [{name, kind: 'text'|'image', text? , data? (base64 without the data: prefix)}].
 * Returns {text, images, names, error?}. A bad list is refused as a whole with a short reason, nothing is cut silently
 * except a long text file, which is cut with a visible note.
 */
function prepareAttachments(list) {
  if (!Array.isArray(list) || !list.length) return { text: '', images: [], names: [] };
  if (list.length > MAX_FILES) return { text: '', images: [], names: [], error: `no more than ${MAX_FILES} attachments at a time` };
  const blocks = [];
  const images = [];
  const names = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') return { text: '', images: [], names: [], error: 'a damaged attachment' };
    const name = cleanName(a.name);
    names.push(name);
    if (a.kind === 'text' && typeof a.text === 'string') {
      const body = a.text.length > MAX_TEXT_CHARS ? `${a.text.slice(0, MAX_TEXT_CHARS)}\n[... the file continues, ${a.text.length - MAX_TEXT_CHARS} more characters were cut]` : a.text;
      blocks.push(`[Attached file: ${name}]\n${body}\n[End of file ${name}]`);
    } else if (a.kind === 'image' && typeof a.data === 'string' && /^[A-Za-z0-9+/=]+$/.test(a.data)) {
      if (a.data.length > MAX_IMAGE_B64) return { text: '', images: [], names: [], error: `the picture ${name} is too large` };
      if (images.length >= MAX_IMAGES) return { text: '', images: [], names: [], error: `no more than ${MAX_IMAGES} pictures at a time` };
      images.push(a.data);
      blocks.push(`[Attached picture ${images.length}: ${name}]`);
    } else {
      return { text: '', images: [], names: [], error: `the attachment ${name} is not a text file or a picture` };
    }
  }
  return { text: blocks.join('\n\n'), images, names };
}

module.exports = { prepareAttachments, cleanName, MAX_FILES, MAX_IMAGES, MAX_TEXT_CHARS };
