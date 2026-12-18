import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODEX_MISSING_MESSAGE, resolveCodexBinary } from '../src/codex-bin.mjs';

const PACKAGES_KEY =
  'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';

function registryOutput(packages) {
  return [
    ...packages.map((name) => `${PACKAGES_KEY}\\${name}`),
    'End of search: 2 match(es) found.',
  ].join('\r\n');
}

function windowsPath(root, packageName) {
  return `${root}\\WindowsApps\\${packageName}\\app\\resources\\codex.exe`;
}

test('an explicit Codex binary wins over app discovery', () => {
  let queried = false;
  const resolved = resolveCodexBinary(
    { codexBin: 'C:\\Custom\\codex.exe' },
    {
      platform: 'win32',
      env: { CODEX_BIN: 'C:\\Env\\codex.exe' },
      existsSync: () => true,
      execFileSync: () => {
        queried = true;
        return '';
      },
    },
  );
  assert.equal(resolved, 'C:\\Custom\\codex.exe');
  assert.equal(queried, false);

  assert.equal(
    resolveCodexBinary(
      {},
      {
        codexBin: 'C:\\Dep\\codex.exe',
        platform: 'win32',
        env: { CODEX_BIN: 'C:\\Env\\codex.exe' },
        existsSync: () => false,
        execFileSync: () => '',
      },
    ),
    'C:\\Dep\\codex.exe',
  );
  assert.equal(
    resolveCodexBinary(
      {},
      {
        platform: 'win32',
        env: { CODEX_BIN: 'C:\\Env\\codex.exe' },
        existsSync: () => false,
        execFileSync: () => '',
      },
    ),
    'C:\\Env\\codex.exe',
  );
});

test('the newest Codex app package is selected from the Windows registry', () => {
  const older = 'OpenAI.Codex_26.1201.1.0_x64__aaaa';
  const newest = 'OpenAI.Codex_26.1212.5555.0_x64__bbbb';
  let call = null;
  const resolved = resolveCodexBinary(
    {},
    {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      execFileSync: (command, args, options) => {
        call = { command, args, options };
        return registryOutput([older, newest]);
      },
      existsSync: (file) =>
        file === windowsPath('C:\\Program Files', older) ||
        file === windowsPath('C:\\Program Files', newest),
    },
  );
  assert.equal(resolved, windowsPath('C:\\Program Files', newest));
  assert.equal(call.command, 'reg.exe');
  assert.deepEqual(call.args, ['query', PACKAGES_KEY, '/f', 'OpenAI.Codex_', '/k']);
  assert.equal(call.options.windowsHide, true);
});

test('a missing newest package falls back to an older installed version', () => {
  const older = 'OpenAI.Codex_26.1201.1.0_x64__aaaa';
  const newest = 'OpenAI.Codex_26.1212.5555.0_x64__bbbb';
  const resolved = resolveCodexBinary(
    {},
    {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      execFileSync: () => registryOutput([older, newest]),
      existsSync: (file) => file === windowsPath('C:\\Program Files', older),
    },
  );
  assert.equal(resolved, windowsPath('C:\\Program Files', older));
});

test('a Codex binary on PATH is used when the app is not installed', () => {
  const resolved = resolveCodexBinary(
    {},
    {
      platform: 'win32',
      env: { Path: 'C:\\Tools\\bin;C:\\Other' },
      execFileSync: () => {
        throw new Error('registry unavailable');
      },
      existsSync: (file) => file === 'C:\\Tools\\bin\\codex.exe',
    },
  );
  assert.equal(resolved, 'C:\\Tools\\bin\\codex.exe');
});

test('macOS app bundles are detected before falling back to PATH', () => {
  const bundled = '/Applications/Codex.app/Contents/Resources/codex';
  const resolved = resolveCodexBinary(
    {},
    {
      platform: 'darwin',
      env: { PATH: '/usr/local/bin' },
      existsSync: (file) => file === bundled,
    },
  );
  assert.equal(resolved, bundled);
});

test('nothing found leaves the normal spawn failure in place', () => {
  const resolved = resolveCodexBinary(
    {},
    {
      platform: 'win32',
      env: { Path: 'C:\\Empty' },
      execFileSync: () => '',
      existsSync: () => false,
    },
  );
  assert.equal(resolved, 'codex');
  assert.match(CODEX_MISSING_MESSAGE, /Codex app was not found/);
});
