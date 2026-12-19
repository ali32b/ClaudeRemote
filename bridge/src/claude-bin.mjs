import fs from 'node:fs';
import path from 'node:path';
import { findOnPath } from './codex-bin.mjs';

/**
 * Locates the Claude Code CLI on Windows.
 *
 * Claude Code can be installed by its native installer
 * (%USERPROFILE%\.local\bin\claude.exe), by npm (%APPDATA%\npm\claude.cmd or
 * the native binary inside the npm package), or through package managers such
 * as WinGet, Bun and Scoop. None of those are guaranteed to be on the PATH a
 * tray-launched bridge inherited, so check the known locations as well as
 * PATH and fall back to a plain `claude` for unusual installs.
 */

function hasFile(file, existsSync) {
  if (!file) return false;
  try {
    return Boolean(existsSync(file));
  } catch {
    return false;
  }
}

function commandOf(file) {
  const cleaned = String(file ?? '').trim().replace(/^"|"$/g, '');
  if (!cleaned) return null;
  return /\.(?:cmd|bat)$/i.test(cleaned) ? { file: cleaned, viaCmd: true } : { file: cleaned };
}

function explicitClaude(config = {}, deps = {}) {
  const env = deps.env ?? process.env;
  return String(deps.claudeBin ?? config.claudeBin ?? env.CLAUDE_BIN ?? '').trim();
}

/** Every runnable Claude command on this machine, best first. */
export function claudeCommands(config = {}, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const explicit = explicitClaude(config, deps);
  if (explicit) {
    const command = commandOf(explicit);
    return command ? [command] : [];
  }
  if (platform !== 'win32') {
    const command = commandOf('claude');
    return command ? [command] : [];
  }

  const home = env.USERPROFILE || env.HOME || '';
  const appData = env.APPDATA || '';
  const localAppData = env.LOCALAPPDATA || '';
  const programData = env.ProgramData || env.PROGRAMDATA || '';
  const join = (...parts) => path.win32.join(...parts);
  const files = [];
  const push = (file) => {
    if (file) files.push(file);
  };

  // Official native installer first: it does not need cmd.exe and keeps
  // working even when the user PATH is stale.
  push(home ? join(home, '.local', 'bin', 'claude.exe') : '');
  const pathExe = findOnPath('claude.exe', env, 'win32', existsSync);
  if (pathExe) push(pathExe);
  push(
    appData
      ? join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
      : '',
  );
  push(localAppData ? join(localAppData, 'Microsoft', 'WinGet', 'Links', 'claude.exe') : '');
  push(home ? join(home, '.bun', 'bin', 'claude.exe') : '');
  push(home ? join(home, 'scoop', 'shims', 'claude.exe') : '');
  push(programData ? join(programData, 'chocolatey', 'bin', 'claude.exe') : '');
  // Command shims last: they need cmd.exe and are slower than a native exe.
  push(appData ? join(appData, 'npm', 'claude.cmd') : '');
  push(home ? join(home, '.bun', 'bin', 'claude.cmd') : '');
  push(home ? join(home, 'scoop', 'shims', 'claude.cmd') : '');
  for (const name of ['claude.cmd', 'claude.bat']) {
    const hit = findOnPath(name, env, 'win32', existsSync);
    if (hit) push(hit);
  }

  const seen = new Set();
  const commands = [];
  for (const file of files) {
    const key = file.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!hasFile(file, existsSync)) continue;
    const command = commandOf(file);
    if (command) commands.push(command);
  }
  commands.push({ file: 'claude' });
  return commands;
}

export function resolveClaudeCommand(config = {}, deps = {}) {
  return claudeCommands(config, deps)[0];
}
