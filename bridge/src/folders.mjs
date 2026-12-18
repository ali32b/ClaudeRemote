import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Folder browsing for the app's New session sheet.
 *
 * The phone picks a workspace from the same directories the computer shows;
 * only directory names are returned, never file contents. Hidden folders and
 * tool-managed trees (node_modules, the recycle bin) stay out of the list so
 * the picker remains usable.
 */

const MAX_ENTRIES = 500;
const SKIP = new Set([
  '$recycle.bin',
  'system volume information',
  'node_modules',
]);

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function expand(target, home) {
  const value = String(target ?? '').trim();
  if (!value) return home;
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return value;
}

/** The absolute path of an existing folder, or an HTTP-shaped error. */
export function resolveFolder(target, { home = os.homedir() } = {}) {
  let dir = expand(target, home);
  if (process.platform === 'win32' && /^[A-Za-z]:$/.test(dir)) dir += '\\';
  dir = path.resolve(dir);
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw httpError(404, 'folder not found');
  }
  if (!stat.isDirectory()) throw httpError(400, 'not a folder');
  return dir;
}

function roots(home) {
  const out = [{ name: 'Home', path: home }];
  if (process.platform === 'win32') {
    for (let i = 65; i <= 90; i++) {
      const letter = String.fromCharCode(i);
      const root = `${letter}:\\`;
      try {
        if (fs.existsSync(root)) out.push({ name: `${letter}:`, path: root });
      } catch {
        // A drive that cannot be probed is simply not offered.
      }
    }
  } else {
    out.push({ name: '/', path: '/' });
  }
  const seen = new Set();
  return out.filter((item) => {
    const key = process.platform === 'win32' ? item.path.toLowerCase() : item.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function browseFolder(target, { home = os.homedir() } = {}) {
  const dir = resolveFolder(target, { home });

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    throw httpError(403, 'this folder cannot be read');
  }

  const folders = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name.toLowerCase())) continue;
    let isDirectory = entry.isDirectory();
    if (!isDirectory && entry.isSymbolicLink()) {
      try {
        isDirectory = fs.statSync(path.join(dir, entry.name)).isDirectory();
      } catch {
        isDirectory = false;
      }
    }
    if (!isDirectory) continue;
    folders.push({ name: entry.name, path: path.join(dir, entry.name) });
  }
  folders.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
  );

  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: samePath(parent, dir) ? null : parent,
    roots: roots(home),
    entries: folders.slice(0, MAX_ENTRIES),
    truncated: folders.length > MAX_ENTRIES,
  };
}
