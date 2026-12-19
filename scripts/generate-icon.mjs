// Pure-Node PNG + ICO Desktop App Icon Generator (no external dependencies)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ASSETS_DIR = path.resolve(__dirname, '..', 'assets');
fs.mkdirSync(ASSETS_DIR, { recursive: true });

// CRC32 for PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Signed distance to a rounded box
function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Signed distance to a line segment
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax, pay = py - ay;
  const bax = bx - ax, bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const half = size / 2;
  const aa = 1.6 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Normalized coordinates [-1, 1]
      const nx = (x + 0.5 - half) / half;
      const ny = (y + 0.5 - half) / half;

      // Squircle / rounded square outer badge
      const dBox = sdRoundedBox(nx, ny, 0.88, 0.88, 0.36);
      const alphaOuter = 1 - smoothstep(-aa, aa, dBox);
      if (alphaOuter <= 0.001) continue;

      // Rich sapphire -> indigo -> violet diagonal gradient
      const g = clamp((nx + ny + 1.8) / 3.6, 0, 1);
      const glow = Math.exp(-((nx + 0.35) ** 2 + (ny + 0.4) ** 2) * 1.4) * 0.25;
      let r = 37 + g * (124 - 37) + glow * 90;
      let gr = 99 + g * (58 - 99) + glow * 110;
      let b = 235 + g * (237 - 235) + glow * 40;

      // Subtle inner highlight ring
      const dRing = Math.abs(sdRoundedBox(nx, ny, 0.84, 0.84, 0.33));
      const ringAlpha = (1 - smoothstep(0, 0.025, dRing)) * 0.22;
      r = r * (1 - ringAlpha) + 255 * ringAlpha;
      gr = gr * (1 - ringAlpha) + 255 * ringAlpha;
      b = b * (1 - ringAlpha) + 255 * ringAlpha;

      // Magnifying glass circle + handle (clean geometric search emblem)
      const cx = -0.08;
      const cy = -0.06;
      const circleDist = Math.abs(Math.hypot(nx - cx, ny - cy) - 0.33) - 0.075;
      const handleDist = sdSegment(nx, ny, 0.16, 0.18, 0.44, 0.46) - 0.075;

      // AI 4-point pinched sparkle star (top-right) + inner cyan accent dot
      const sx = nx - 0.37;
      const sy = ny + 0.37;
      const ax = Math.abs(sx);
      const ay = Math.abs(sy);
      // Astroid-like 4-point star SDF: (|x|^0.6 + |y|^0.6) <= r^0.6
      const starDist = Math.pow(ax, 0.62) + Math.pow(ay, 0.62) - Math.pow(0.22, 0.62);
      const centerSpark = Math.hypot(nx - cx, ny - cy) - 0.1;

      const dGlyph = Math.min(circleDist, handleDist);
      const glyphAlpha = 1 - smoothstep(-aa * 1.5, aa * 1.5, dGlyph);
      const sparkAlpha = Math.max(
        1 - smoothstep(-0.02, 0.02, starDist),
        1 - smoothstep(-aa * 1.5, aa * 1.5, centerSpark)
      );

      if (glyphAlpha > 0) {
        r = r * (1 - glyphAlpha) + 255 * glyphAlpha;
        gr = gr * (1 - glyphAlpha) + 255 * glyphAlpha;
        b = b * (1 - glyphAlpha) + 255 * glyphAlpha;
      }
      if (sparkAlpha > 0) {
        r = r * (1 - sparkAlpha) + 165 * sparkAlpha;
        gr = gr * (1 - sparkAlpha) + 243 * sparkAlpha;
        b = b * (1 - sparkAlpha) + 252 * sparkAlpha;
      }

      const idx = (y * size + x) * 4;
      buf[idx] = clamp(Math.round(r), 0, 255);
      buf[idx + 1] = clamp(Math.round(gr), 0, 255);
      buf[idx + 2] = clamp(Math.round(b), 0, 255);
      buf[idx + 3] = clamp(Math.round(alphaOuter * 255), 0, 255);
    }
  }
  return buf;
}

function buildIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  pngBuffers.forEach(({ size, buf }, i) => {
    const pos = 6 + i * 16;
    header[pos] = size >= 256 ? 0 : size;
    header[pos + 1] = size >= 256 ? 0 : size;
    header[pos + 2] = 0; // palette
    header[pos + 3] = 0;
    header.writeUInt16LE(1, pos + 4); // planes
    header.writeUInt16LE(32, pos + 6); // bpp
    header.writeUInt32LE(buf.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += buf.length;
  });

  return Buffer.concat([header, ...pngBuffers.map((p) => p.buf)]);
}

const sizes = [16, 32, 48, 64, 128, 256];
const rendered = sizes.map((size) => ({ size, buf: encodePng(size, size, renderIconRgba(size)) }));
const png512 = encodePng(512, 512, renderIconRgba(512));

fs.writeFileSync(path.join(ASSETS_DIR, 'icon.png'), png512);
fs.writeFileSync(path.join(ASSETS_DIR, 'icon.ico'), buildIco(rendered));
console.log('Generated assets/icon.png (512x512) and assets/icon.ico (multi-size 16..256)');
