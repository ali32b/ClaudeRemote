#!/usr/bin/env node
// Renders the promo artwork with a headless Chromium-family browser.
// No dependencies: point EDGE (or CHROME) at a Chromium binary.
//
//   node src/render.mjs screens     # 1080x2400 phone screens
//   node src/render.mjs dashboard   # the Windows tray dashboard
//   node src/render.mjs social      # hero / social preview + showcase + features
//   node src/render.mjs brochure    # print-to-PDF brochure
//   node src/render.mjs all
//
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const candidates = [
  process.env.EDGE,
  process.env.CHROME,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const browser = candidates.find((p) => fs.existsSync(p));
if (!browser) {
  console.error('No Chromium-family browser found. Set EDGE or CHROME.');
  process.exit(2);
}

let runs = 0;
function run(args) {
  // A fresh profile per shot: sequential launches on the default profile can
  // silently hand off to the previous process and never take the screenshot.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `cr-promo-${runs++}-`));
  const res = spawnSync(browser, ['--headless=new', '--user-data-dir=' + profile.replace(/\\/g, '/'), ...args], {
    stdio: 'inherit',
  });
  if (res.status !== 0) throw new Error(`${path.basename(browser)} exited ${res.status}`);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// On Windows the browser launcher returns before the page is rendered, and the
// screenshot lands a moment later. Wait for the file to exist and stop growing.
function waitForFile(target, timeoutMs = 60_000) {
  const start = Date.now();
  let last = -1;
  while (Date.now() - start < timeoutMs) {
    let size = 0;
    try {
      size = fs.statSync(target).size;
    } catch {
      size = -1;
    }
    if (size > 0 && size === last) return size;
    last = size;
    sleepSync(250);
  }
  throw new Error(`timed out waiting for ${path.basename(target)}`);
}

function page(file) {
  return `file:///${path.join(here, file).replace(/\\/g, '/')}`;
}

function shot(file, out, width, height, scale = 1) {
  // Chromium wants forward slashes even on Windows.
  const target = path.join(root, out).replace(/\\/g, '/');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.rmSync(target, { force: true });
  run([
    '--disable-gpu',
    '--hide-scrollbars',
    '--allow-file-access-from-files',
    '--force-device-scale-factor=' + scale,
    '--virtual-time-budget=5000',
    '--screenshot=' + target,
    `--window-size=${width},${height}`,
    page(file),
  ]);
  const size = waitForFile(target);
  console.log(`  ${out}  (${(size / 1024).toFixed(0)} KB)`);
}

function pdf(file, out) {
  const target = path.join(root, out).replace(/\\/g, '/');
  fs.rmSync(target, { force: true });
  run([
    '--disable-gpu',
    '--allow-file-access-from-files',
    '--no-pdf-header-footer',
    '--virtual-time-budget=8000',
    '--print-to-pdf=' + target,
    page(file),
  ]);
  const size = waitForFile(target);
  console.log(`  ${out}  (${(size / 1024).toFixed(0)} KB)`);
}

const what = process.argv[2] ?? 'all';

if (what === 'screens' || what === 'all') {
  console.log('screens:');
  shot('screen-chat.html', 'screens/chat.png', 1080, 2400);
  shot('screen-sessions.html', 'screens/sessions.png', 1080, 2400);
  shot('screen-opencode.html', 'screens/opencode.png', 1080, 2400);
  shot('screen-settings.html', 'screens/settings.png', 1080, 2400);
  shot('screen-connect.html', 'screens/connect.png', 1080, 2400);
}

if (what === 'dashboard' || what === 'all') {
  console.log('dashboard:');
  shot('screen-dashboard.html', 'windows-dashboard.png', 1260, 672);
}

if (what === 'social' || what === 'all') {
  console.log('social:');
  shot('hero.html', 'hero.png', 1280, 640, 2);           // GitHub social preview
  shot('showcase.html', 'showcase.png', 1800, 1080, 1.5);
  shot('features.html', 'features.png', 1600, 1000, 1.5);
}

if (what === 'brochure' || what === 'all') {
  console.log('brochure:');
  pdf('brochure.html', 'brochure.pdf');
}

console.log('done.');
