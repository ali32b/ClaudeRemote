import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { directEdgeReachable, parseProxy } from '../src/edge-proxy.mjs';
import { seedAetherConfig } from '../src/aether.mjs';

test('parses proxy URLs and rejects unsupported schemes', () => {
  assert.deepEqual(parseProxy('127.0.0.1:3066'), { host: '127.0.0.1', port: 3066, auth: null });
  const parsed = parseProxy('http://user:p%40ss@10.0.0.2:8080');
  assert.equal(parsed.host, '10.0.0.2');
  assert.equal(parsed.port, 8080);
  assert.equal(parsed.auth, 'Basic ' + Buffer.from('user:p@ss').toString('base64'));
  assert.throws(() => parseProxy('socks5://127.0.0.1:1080'));
  assert.throws(() => parseProxy('not a proxy'));
});

test('directEdgeReachable succeeds when any edge probe completes TLS', async () => {
  const tried = [];
  const ok = await directEdgeReachable({
    ips: ['a', 'b', 'c'],
    probe: async (ip) => {
      tried.push(ip);
      return ip === 'c';
    },
  });
  assert.equal(ok, true);
  assert.ok(tried.length >= 1);
  assert.equal(await directEdgeReachable({ ips: ['a', 'b'], probe: async () => false }), false);
  assert.equal(await directEdgeReachable({ ips: [], probe: async () => true }), false);
});

test('seedAetherConfig seeds a bridge-owned directory from a donor copy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-aether-test-'));
  try {
    const stateDir = path.join(root, 'state');
    const donor = path.join(root, 'donor');
    fs.mkdirSync(donor, { recursive: true });
    fs.writeFileSync(path.join(donor, 'config-masque.toml'), 'device_id = "abc"\n');
    const log = { log() {} };
    const first = seedAetherConfig({ stateDir, donorDirs: [donor], log });
    assert.equal(first.copied, 1);
    const workDir = path.join(stateDir, 'aether');
    assert.equal(fs.readFileSync(path.join(workDir, 'config-masque.toml'), 'utf8'), 'device_id = "abc"\n');

    // Own files are never overwritten on later starts.
    fs.writeFileSync(path.join(workDir, 'config-masque.toml'), 'device_id = "mine"\n');
    fs.writeFileSync(path.join(donor, 'config-masque.toml'), 'device_id = "other"\n');
    const second = seedAetherConfig({ stateDir, donorDirs: [donor], log });
    assert.equal(second.copied, 0);
    assert.equal(fs.readFileSync(path.join(workDir, 'config-masque.toml'), 'utf8'), 'device_id = "mine"\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
