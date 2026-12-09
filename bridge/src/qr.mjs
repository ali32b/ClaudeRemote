import { createRequire } from 'node:module';
import zlib from 'node:zlib';

// Vendored, pinned QR encoder (MIT, see bridge/vendor/qrcode.LICENSE). The
// bridge has no npm dependencies; pairing must work on a fresh machine.
const require = createRequire(import.meta.url);
const qrcode = require('../vendor/qrcode.cjs');

/**
 * A QR code drawn for a terminal. Dark modules are white-on-black ANSI cells
 * so it scans on both light and dark terminal themes. Two columns per module
 * keep the symbol square enough for a phone camera and the whole code narrow
 * enough for an 80-column terminal. Returns null when stdout is not a
 * terminal (a piped log would only get escape codes).
 */
export function terminalQr(text, { quiet = 2, columns = 2 } = {}) {
  if (!process.stdout.isTTY) return null;
  const qr = qrcode(0, 'M');
  qr.addData(String(text));
  qr.make();
  const count = qr.getModuleCount();
  const cells = count + quiet * 2;
  const rows = [];
  const BLACK = '\x1b[40m' + ' '.repeat(columns);
  const WHITE = '\x1b[47m' + ' '.repeat(columns);
  const RESET = '\x1b[0m';

  for (let y = 0; y < cells; y++) {
    let line = '';
    for (let x = 0; x < cells; x++) {
      const mx = x - quiet;
      const my = y - quiet;
      const dark =
        mx >= 0 && my >= 0 && mx < count && my < count && qr.isDark(my, mx);
      line += dark ? BLACK : WHITE;
    }
    rows.push(line + RESET);
  }
  return rows.join('\n');
}

// ── PNG rendering for the desktop tray app ──────────────────────────────
// The tray shows the QR in a window, so it needs an image rather than ANSI
// cells. Grayscale PNG, pure black on white (scanners are happiest there),
// 8 px per module and the standard 4-module quiet zone.

let crcTable = null;

function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * The same QR the terminal prints, as a PNG image (8-bit grayscale).
 * Returns a Buffer with the complete file.
 */
export function pngQr(text, { scale = 8, quiet = 4 } = {}) {
  const qr = qrcode(0, 'M');
  qr.addData(String(text));
  qr.make();
  const count = qr.getModuleCount();
  const size = (count + quiet * 2) * scale;
  // One filter byte (0 = none) per scanline, then one byte per pixel.
  const raw = Buffer.alloc((size + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size + 1);
    raw[row] = 0;
    const my = Math.floor(y / scale) - quiet;
    for (let x = 0; x < size; x++) {
      const mx = Math.floor(x / scale) - quiet;
      const dark =
        mx >= 0 && my >= 0 && mx < count && my < count && qr.isDark(my, mx);
      raw[row + 1 + x] = dark ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
