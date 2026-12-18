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

function findOnPath(name, env, platform, existsSync) {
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

function windowsAppPackages(run) {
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

function windowsAppBinary(env, deps, existsSync) {
  const run = deps.execFileSync ?? execFileSync;
  const roots = [
    env.ProgramFiles,
    env.PROGRAMFILES,
    env.ProgramW6432,
    'C:\\Program Files',
  ].filter(Boolean);
  for (const packageName of windowsAppPackages(run)) {
    for (const root of roots) {
      const candidate = path.win32.join(
        root,
        'WindowsApps',
        packageName,
        'app',
        'resources',
        'codex.exe',
      );
      if (hasFile(candidate, existsSync)) return candidate;
    }
  }
  return null;
}

function macAppBinary(env, existsSync) {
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
  for (const candidate of candidates) {
    if (hasFile(candidate, existsSync)) return candidate;
  }
  return null;
}

export function resolveCodexBinary(config = {}, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const explicit = String(deps.codexBin ?? config.codexBin ?? env.CODEX_BIN ?? '').trim();
  if (explicit) return explicit;

  if (platform === 'win32') {
    const bundled = windowsAppBinary(env, deps, existsSync);
    if (bundled) return bundled;
  } else if (platform === 'darwin') {
    const bundled = macAppBinary(env, existsSync);
    if (bundled) return bundled;
  }

  const onPath = findOnPath(
    platform === 'win32' ? 'codex.exe' : 'codex',
    env,
    platform,
    existsSync,
  );
  return onPath ?? 'codex';
}
