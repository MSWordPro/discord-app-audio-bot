'use strict';

// Renders the app mark (the four meter bars from the window header) into
// assets/icon.ico at 16–256 px. Each size is drawn from geometry rather than
// scaled from one bitmap, with the bars snapped to whole pixels at small sizes
// so the 16 px taskbar/tray icon stays crisp. No dependencies.
//
//   node scripts/make-icon.js            → assets/icon.ico (+ assets/icon-256.png)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const TILE = [0x28, 0x2c, 0x34];
// x, top, height in the 32-unit design grid (bars are 3 wide, bottoms at 23)
const BARS = [
  { x: 7,    top: 14, color: [0x4f, 0xe0, 0xa0] },
  { x: 12.5, top: 9,  color: [0x4f, 0xe0, 0xa0] },
  { x: 18,   top: 12, color: [0xff, 0xb5, 0x47] },
  { x: 23.5, top: 17, color: [0xa5, 0x92, 0xff] },
];

// Signed distance to a rounded rectangle (negative inside).
function sdRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const qx = Math.abs(px - cx) - ((x1 - x0) / 2 - r);
  const qy = Math.abs(py - cy) - ((y1 - y0) / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

function shapes(size) {
  const small = size <= 48;
  const tiny = size <= 24;
  const snap = v => (small ? Math.round(v) : v);
  // Tiny sizes blow the bars up a little: at 16 px every pixel of bar counts.
  const s = (size / 32) * (tiny ? 1.18 : 1);
  const c = size / 2;

  // Tile: a soft top-to-bottom gradient and a hairline highlight around the
  // edge, so it still reads as a tile on Windows' near-black dark taskbar.
  const top = tiny ? [0x3a, 0x40, 0x4c] : [0x36, 0x3c, 0x47];
  const bot = tiny ? [0x2a, 0x2e, 0x37] : [0x22, 0x25, 0x2c];
  const tile = { x0: 0, y0: 0, x1: size, y1: size, r: size * (small ? 0.24 : 0.27),
    color: (_x, y) => mix(top, bot, y / size) };
  const rim = Math.max(1, size / 64);
  const edge = { ...tile, ring: rim, color: (_x, y) => mix([0x55, 0x5c, 0x6a], [0x30, 0x34, 0x3d], y / size) };

  const barW = small ? Math.max(2, Math.round(3 * s)) : 3 * s;
  const gap = small ? Math.max(1, Math.round(2.5 * s)) : 2.5 * s;
  const total = 4 * barW + 3 * gap;
  const left = snap(c - total / 2);
  const bottom = snap(c + 7 * s);
  const bars = BARS.map((b, i) => {
    const x0 = left + i * (barW + gap);
    const y0 = snap(c + (b.top - 16) * s);
    // Square ends when tiny: round caps there are just dim half-pixels.
    return { x0, y0: Math.min(y0, bottom - barW), x1: x0 + barW, y1: bottom, r: tiny ? 0.5 : barW / 2, color: () => b.color };
  });
  return [tile, edge, ...bars];
}

function inside(sh, x, y) {
  const d = sdRoundRect(x, y, sh.x0, sh.y0, sh.x1, sh.y1, sh.r);
  return sh.ring ? d <= 0 && d > -sh.ring : d <= 0;
}

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const list = shapes(size);
  const N = 4; // 4×4 supersampling
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < N; sy++) for (let sx = 0; sx < N; sx++) {
        const fx = x + (sx + 0.5) / N, fy = y + (sy + 0.5) / N;
        let col = null;
        for (const sh of list) if (inside(sh, fx, fy)) col = sh.color(fx, fy);
        if (col) { r += col[0]; g += col[1]; b += col[2]; a++; }
      }
      const i = (y * size + x) * 4;
      if (a) { px[i] = r / a; px[i + 1] = g / a; px[i + 2] = b / a; px[i + 3] = Math.round(255 * a / (N * N)); }
    }
  }
  return px;
}

// ── PNG + ICO encoding ──
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = buf => { let c = -1; for (const v of buf) c = CRC[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}
function ico(images) {             // PNG-compressed entries (Windows Vista+)
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let off = head.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head[e] = size >= 256 ? 0 : size; head[e + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(off, e + 12);
    off += data.length;
  });
  return Buffer.concat([head, ...images.map(i => i.data)]);
}

function main() {
  const out = path.join(__dirname, '..', 'assets');
  fs.mkdirSync(out, { recursive: true });
  const images = SIZES.map(size => ({ size, data: png(size, render(size)) }));
  fs.writeFileSync(path.join(out, 'icon.ico'), ico(images));
  fs.writeFileSync(path.join(out, 'icon-256.png'), images.at(-1).data);
  console.log(`assets/icon.ico: ${SIZES.join(', ')} px (${(fs.statSync(path.join(out, 'icon.ico')).size / 1024).toFixed(1)} KB)`);
}

if (require.main === module) main();
module.exports = { render, png, ico, SIZES };
