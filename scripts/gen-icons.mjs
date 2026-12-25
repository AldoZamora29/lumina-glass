import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size - 0.5;
      const ny = (y + 0.5) / size - 0.5;
      const d = sdRoundedBox(nx, ny, 0.42, 0.42, 0.14);
      const aa = Math.max(0, Math.min(1, 0.5 - d * size * 0.9));

      // Dark translucent glass core with subtle cyan/indigo gradient
      const grad = 0.5 + 0.5 * (-nx * 0.7 - ny * 0.7);
      let r = 16 + grad * 22;
      let g = 20 + grad * 34;
      let b = 32 + grad * 52;

      // Rim highlight
      const rim = Math.exp(-Math.abs(d) * size * 0.55) * (0.45 + 0.55 * Math.max(0, -nx - ny));
      r += rim * 170;
      g += rim * 200;
      b += rim * 255;

      // Inner glowing liquid glass pill
      const pill = sdRoundedBox(nx, ny + 0.04, 0.24, 0.09, 0.09);
      const pillMask = Math.max(0, Math.min(1, 0.5 - pill * size * 1.1));
      r = r * (1 - pillMask * 0.8) + 235 * pillMask * 0.8;
      g = g * (1 - pillMask * 0.8) + 244 * pillMask * 0.8;
      b = b * (1 - pillMask * 0.8) + 255 * pillMask * 0.8;

      const idx = (y * size + x) * 4;
      buf[idx] = Math.max(0, Math.min(255, Math.round(r)));
      buf[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      buf[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      buf[idx + 3] = Math.round(aa * 255);
    }
  }
  return encodePng(size, size, buf);
}

function makeIcoFromPngs(entries) {
  // ICONDIR header (6 bytes) + entries (16 bytes each)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const dirEntries = [];
  for (const { size, png } of entries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    dirEntries.push(entry);
  }
  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const outDir = path.resolve("src-tauri/icons");
fs.mkdirSync(outDir, { recursive: true });

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const icoEntries = icoSizes.map((size) => ({ size, png: renderIcon(size) }));
const bySize = new Map(icoEntries.map((e) => [e.size, e.png]));

fs.writeFileSync(path.join(outDir, "32x32.png"), bySize.get(32));
fs.writeFileSync(path.join(outDir, "128x128.png"), bySize.get(128));
fs.writeFileSync(path.join(outDir, "128x128@2x.png"), bySize.get(256));
fs.writeFileSync(path.join(outDir, "icon.png"), bySize.get(256));
fs.writeFileSync(path.join(outDir, "icon.ico"), makeIcoFromPngs(icoEntries));

console.log("Generated icons in", outDir);
