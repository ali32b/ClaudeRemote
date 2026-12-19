import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Locates the Codex engine the bridge should talk to.
 *
 * On Windows the Codex desktop app ships `codex.exe` inside its MSIX package
 * under `WindowsApps`; that directory is not on the normal user PATH, so a
 * tray-launched bridge cannot just spawn `codex`. Prefer an explicit override,
 * then the app bundled engine, then a CLI installed on PATH.
 */

const WIN_PACKAGES_KEY =
  'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const WIN_PACKAGE_PREFIX = 'OpenAI.Codex_';
const WIN_APPX_SCRIPT =
  'Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | ' +
  'ForEach-Object { $_.InstallLocation }';

export const CODEX_MISSING_MESSAGE = 'the Codex app was not found on this computer';

function hasFile(file, existsSync) {
  if (!file) return false;
  try {
    return Boolean(existsSync(file));
  } catch {
    return false;
  }
}

function pathValue(env) {
  return String(env.PATH ?? env.Path ?? env.path ?? '');
}

export function findOnPath(name, env, platform, existsSync) {
  const delimiter = platform === 'win32' ? ';' : ':';
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  for (const raw of pathValue(env).split(delimiter)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = join(dir, name);
    if (hasFile(candidate, existsSync)) return candidate;
  }
  return null;
}

function packageVersion(packageName) {
  const match = /^OpenAI\.Codex_([0-9]+(?:\.[0-9]+)*)_/i.exec(packageName);
  return match ? match[1].split('.').map((part) => Number(part) || 0) : [];
}

function comparePackages(left, right) {
  const a = packageVersion(left);
  const b = packageVersion(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff) return diff;
  }
  return left.localeCompare(right);
}

function registryPackages(run) {
  let output = '';
  try {
    output = String(
      run('reg.exe', ['query', WIN_PACKAGES_KEY, '/f', WIN_PACKAGE_PREFIX, '/k'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
      }) ?? '',
    );
  } catch {
    return [];
  }
  const found = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const match = /\\Packages\\(OpenAI\.Codex_[^\\\r\n]+)$/i.exec(line);
    if (match && !found.includes(match[1])) found.push(match[1]);
  }
  return found.sort(comparePackages).reverse();
}

function appxLocations(run) {
  let output = '';
  try {
    output = String(
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_APPX_SCRIPT], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
      }) ?? '',
    );
  } catch {
    return [];
  }
  const found = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const packageName = line.split(/[\\/]/).pop() || '';
    if (/^OpenAI\.Codex_/i.test(packageName) && !found.includes(line)) found.push(line);
  }
  return found.sort((left, right) =>
    comparePackages(left.split(/[\\/]/).pop() || '', right.split(/[\\/]/).pop() || ''),
  ).reverse();
}

function windowsAppBinaries(env, deps, existsSync) {
  const run = deps.execFileSync ?? execFileSync;
  const roots = [
    env.ProgramFiles,
    env.PROGRAMFILES,
    env.ProgramW6432,
    'C:\\Program Files',
  ].filter(Boolean);
  const out = [];
  for (const packageName of registryPackages(run)) {
    for (const root of roots) {
      const candidate = path.win32.join(
        root,
        'WindowsApps',
        packageName,
        'app',
        'resources',
        'codex.exe',
      );
      if (hasFile(candidate, existsSync) && !out.includes(candidate)) out.push(candidate);
    }
  }
  if (out.length) return out;

  // The registry is the fastest source, but the same packages can also be
  // read through the Appx cmdlets on machines where that key is restricted.
  for (const location of appxLocations(run)) {
    const candidate = path.win32.join(location, 'app', 'resources', 'codex.exe');
    if (hasFile(candidate, existsSync) && !out.includes(candidate)) out.push(candidate);
  }
  return out;
}

function windowsLocalBinaries(env, deps, existsSync) {
  const local = env.LOCALAPPDATA || env.LocalAppData || '';
  if (!local) return [];
  const readdirSync = deps.readdirSync ?? fs.readdirSync;
  const statSync = deps.statSync ?? fs.statSync;
  const out = [];

  // Recent Codex desktop builds keep a runnable copy of their engine under
  // %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe. The hash changes with
  // app updates, so scan that folder and prefer the newest copy.
  const binRoot = path.win32.join(local, 'OpenAI', 'Codex', 'bin');
  let entries = [];
  try {
    entries = readdirSync(binRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const found = [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (!name) continue;
    if (entry && typeof entry.isDirectory === 'function' && !entry.isDirectory()) continue;
    const candidate = path.win32.join(binRoot, name, 'codex.exe');
    if (!hasFile(candidate, existsSync)) continue;
    let mtime = 0;
    try {
      mtime = Number(statSync(candidate).mtimeMs) || 0;
    } catch {
      mtime = 0;
    }
    found.push({ candidate, mtime });
  }
  found.sort((left, right) => right.mtime - left.mtime || left.candidate.localeCompare(right.candidate));
  for (const row of found) out.push(row.candidate);

  // Standalone CLI installed for the current user by the Codex installer.
  const standalone = path.win32.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  if (hasFile(standalone, existsSync) && !out.includes(standalone)) out.push(standalone);
  return out;
}

function macAppBinaries(env, existsSync) {
  const home = env.HOME || '';
  const candidates = [
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    home ? path.posix.join(home, 'Applications/Codex.app/Contents/Resources/codex') : '',
    home
      ? path.posix.join(
          home,
          'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        )
      : '',
  ];
  return candidates.filter((candidate) => hasFile(candidate, existsSync));
}

function explicitCodexBinary(config = {}, deps = {}) {
  const env = deps.env ?? process.env;
  return String(deps.codexBin ?? config.codexBin ?? env.CODEX_BIN ?? '').trim();
}

/**
 * Every place this machine could have a runnable Codex engine, best first.
 * Keeping the full list lets a sender retry the next candidate when the
 * current app package disappears mid-update.
 */
export function resolveCodexBinaries(config = {}, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const explicit = explicitCodexBinary(config, deps);
  if (explicit) return [explicit];

  const out = [];
  if (platform === 'win32') {
    out.push(...windowsAppBinaries(env, deps, existsSync));
    out.push(...windowsLocalBinaries(env, deps, existsSync));
  } else if (platform === 'darwin') {
    out.push(...macAppBinaries(env, existsSync));
  }

  const onPath = findOnPath(
    platform === 'win32' ? 'codex.exe' : 'codex',
    env,
    platform,
    existsSync,
  );
  if (onPath) out.push(onPath);
  out.push('codex');

  const seen = new Set();
  return out.filter((value) => {
    const key = platform === 'win32' ? value.toLowerCase() : value;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveCodexBinary(config = {}, deps = {}) {
  return resolveCodexBinaries(config, deps)[0];
}

export function isSpawnUnavailable(err) {
  return Boolean(err) && ['ENOENT', 'EACCES', 'EPERM'].includes(err?.code);
}

/**
 * Caches the discovered engine between messages but revalidates the path on
 * every use. Codex desktop installs each update into a new versioned
 * WindowsApps folder, so a path that worked at startup stops existing after
 * an auto-update; when that happens the resolver rediscovers the new package
 * instead of failing every phone prompt with "Codex app was not found".
 */
export function createCodexBinaryResolver(config = {}, deps = {}) {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const explicit = Boolean(explicitCodexBinary(config, deps));
  let cached = null;

  function resolve() {
    if (explicit) return explicitCodexBinary(config, deps);
    if (cached && cached !== 'codex' && hasFile(cached, existsSync)) return cached;
    cached = resolveCodexBinaries(config, deps)[0];
    return cached;
  }

  function next(tried = new Set()) {
    if (explicit) return null;
    for (const candidate of resolveCodexBinaries(config, deps)) {
      if (tried.has(candidate)) continue;
      cached = candidate;
      return candidate;
    }
    return null;
  }

  function remember(binary) {
    if (!explicit && binary) cached = binary;
  }

  return { resolve, next, remember, explicit };
}
