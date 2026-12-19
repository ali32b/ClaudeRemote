import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCommands, resolveClaudeCommand } from '../src/claude-bin.mjs';

const ENV = {
  USERPROFILE: 'C:\\Users\\u',
  APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
  Path: '',
};
const native = 'C:\\Users\\u\\.local\\bin\\claude.exe';
const npmNative =
  'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
const npmShim = 'C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd';
const winget = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe';
const bun = 'C:\\Users\\u\\.bun\\bin\\claude.exe';

test('an explicit Claude binary wins and .cmd shims run through cmd.exe', () => {
  assert.deepEqual(
    resolveClaudeCommand(
      {},
      {
        platform: 'win32',
        env: { ...ENV, CLAUDE_BIN: 'C:\\Tools\\claude.cmd' },
        existsSync: () => false,
      },
    ),
    { file: 'C:\\Tools\\claude.cmd', viaCmd: true },
  );
  assert.deepEqual(
    resolveClaudeCommand(
      { claudeBin: 'C:\\Custom\\claude.exe' },
      {
        platform: 'win32',
        env: { ...ENV, CLAUDE_BIN: 'C:\\Other\\claude.exe' },
        existsSync: () => false,
      },
    ),
    { file: 'C:\\Custom\\claude.exe' },
  );
});

test('the native Windows installer is preferred over npm shims', () => {
  const command = resolveClaudeCommand(
    {},
    {
      platform: 'win32',
      env: ENV,
      existsSync: (file) => file === native || file === npmShim,
    },
  );
  assert.deepEqual(command, { file: native });
});

test('npm, WinGet and Bun installs are found without relying on PATH', () => {
  for (const target of [npmNative, npmShim, winget, bun]) {
    const command = resolveClaudeCommand(
      {},
      {
        platform: 'win32',
        env: ENV,
        existsSync: (file) => file === target,
      },
    );
    assert.deepEqual(
      command,
      /\.cmd$/i.test(target) ? { file: target, viaCmd: true } : { file: target },
    );
  }
});

test('PATH is searched when the known install folders are empty', () => {
  const portable = 'C:\\Portable\\bin\\claude.cmd';
  const command = resolveClaudeCommand(
    {},
    {
      platform: 'win32',
      env: { ...ENV, Path: 'C:\\Portable\\bin;C:\\Other' },
      existsSync: (file) => file === portable,
    },
  );
  assert.deepEqual(command, { file: portable, viaCmd: true });
});

test('nothing found leaves the plain claude command as the final fallback', () => {
  const commands = claudeCommands(
    {},
    { platform: 'win32', env: ENV, existsSync: () => false },
  );
  assert.deepEqual(commands, [{ file: 'claude' }]);
});
