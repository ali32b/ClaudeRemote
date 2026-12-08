import { createRequire } from 'node:module';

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
