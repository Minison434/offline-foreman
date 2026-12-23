// Draws the app icon (a manager node linked to two workers) with no dependencies.
// Output: assets/icon.png (256) and assets/icon.ico (256, 48, 32, 16).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SS = 3; // supersampling per axis

const NODES = [
  { x: 0.5, y: 0.31, r: 0.105, c: [106, 164, 255] },
  { x: 0.31, y: 0.7, r: 0.088, c: [74, 222, 128] },
  { x: 0.69, y: 0.7, r: 0.088, c: [251, 191, 36] },
];
const LINKS = [[0, 1], [0, 2]];
const LINK_W = 0.03;

function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Colour of one sample point in 0..1 space, or null when outside the icon. */
function sample(x, y) {
  // rounded square
  const R = 0.22;
  const qx = Math.abs(x - 0.5) - (0.5 - R);
  const qy = Math.abs(y - 0.5) - (0.5 - R);
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - R;
  if (out > 0) return null;

  let col = [38 - 14 * y, 48 - 16 * y, 74 - 24 * y]; // dark blue gradient
  for (const [a, b] of LINKS) {
    if (distSeg(x, y, NODES[a].x, NODES[a].y, NODES[b].x, NODES[b].y) < LINK_W / 2) col = [155, 183, 232];
  }
  for (const n of NODES) {
    const d = Math.hypot(x - n.x, y - n.y);
    if (d < n.r) col = n.c;
    else if (d < n.r + 0.012) col = [20, 26, 40]; // thin dark rim
  }
  return col;
}

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sj = 0; sj < SS; sj++) {
        for (let si = 0; si < SS; si++) {
          const c = sample((i + (si + 0.5) / SS) / size, (j + (sj + 0.5) / SS) / size);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a += 1; }
        }
      }
      const o = (j * size + i) * 4;
      if (a) {
        px[o] = Math.round(r / a);
        px[o + 1] = Math.round(g / a);
        px[o + 2] = Math.round(b / a);
        px[o + 3] = Math.round((a / (SS * SS)) * 255);
      }
    }
  }
  return px;
}

function png(size) {
  const raw = render(size);
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let j = 0; j < size; j++) raw.copy(rows, j * (size * 4 + 1) + 1, j * size * 4, (j + 1) * size * 4);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function ico(sizes) {
  const images = sizes.map((s) => ({ s, data: png(s) }));
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2); // type: icon
  head.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ s, data }) => {
    const e = Buffer.alloc(16);
    e[0] = s >= 256 ? 0 : s;
    e[1] = s >= 256 ? 0 : s;
    e.writeUInt16LE(1, 4); // planes
    e.writeUInt16LE(32, 6); // bits
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([head, ...entries, ...images.map((i) => i.data)]);
}

const dir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'icon.png'), png(256));
fs.writeFileSync(path.join(dir, 'icon.ico'), ico([256, 48, 32, 16]));
console.log('icon written to', dir);
