import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  TUNNL_HOST,
  TUNNL_HOST_KEY,
  cleanupRecordedTunnel,
  findSsh,
  isTunnlUrl,
  parseTunnlOutput,
  prepareTunnlSshFiles,
  probePublicBridge,
  tunnelPidFile,
  tunnlSshArgs,
  watchTunnelUrl,
} from '../src/ssh-tunnel.mjs';
import http from 'node:http';

test('parses the tunnl.gg JSON tunnel line and plain URL output', () => {
  const line = JSON.stringify({
    event: 'tunnel',
    url: 'https://fresh-star-95be38a2.tunnl.gg',
    subdomain: 'fresh-star-95be38a2',
    stable: false,
    idle_timeout_seconds: 7200,
    max_lifetime_seconds: 86400,
    daily_transfer_bytes: 5368709120,
  });
  const parsed = parseTunnlOutput(`request noise\n${line}\nmore noise\n`);
  assert.equal(parsed.url, 'https://fresh-star-95be38a2.tunnl.gg');
  assert.equal(parsed.info.idle_timeout_seconds, 7200);
  assert.equal(parsed.info.max_lifetime_seconds, 86400);

  assert.equal(
    parseTunnlOutput('open this: https://happy-tiger-a1b2c3d4.tunnl.gg').url,
    'https://happy-tiger-a1b2c3d4.tunnl.gg',
  );
  assert.equal(parseTunnlOutput('https://tunnl.gg/docs and https://www.tunnl.gg'), null);
  assert.equal(parseTunnlOutput('no url here'), null);
});

test('validates tunnl.gg tunnel URLs', () => {
  assert.equal(isTunnlUrl('https://fresh-star-95be38a2.tunnl.gg'), true);
  assert.equal(isTunnlUrl('https://tunnl.gg'), false);
  assert.equal(isTunnlUrl('https://www.tunnl.gg'), false);
  assert.equal(isTunnlUrl('https://docs.tunnl.gg/'), false);
  assert.equal(isTunnlUrl('http://fresh-star-95be38a2.tunnl.gg'), false);
  assert.equal(isTunnlUrl('https://fresh-star.tunnl.gg.evil.example'), false);
});

test('builds an isolated OpenSSH command line for anonymous and stable tunnels', () => {
  const anonymous = tunnlSshArgs({ port: 8787, knownHostsFile: 'C:\\state\\known', configFile: 'C:\\state\\empty' });
  assert.ok(anonymous.includes('-F'));
  assert.equal(anonymous[anonymous.indexOf('-F') + 1], 'C:\\state\\empty');
  assert.equal(anonymous[anonymous.indexOf('-R') + 1], '80:127.0.0.1:8787');
  assert.equal(anonymous.at(-1), 'output=json');
  assert.equal(anonymous.at(-2), TUNNL_HOST);
  assert.ok(anonymous.includes('PubkeyAuthentication=no'));
  assert.ok(anonymous.includes('StrictHostKeyChecking=yes'));
  assert.ok(!anonymous.includes('-i'));

  const stable = tunnlSshArgs({ port: 9000, identity: 'C:\\state\\id_ed25519', knownHostsFile: 'known', configFile: null });
  assert.equal(stable[stable.indexOf('-i') + 1], 'C:\\state\\id_ed25519');
  assert.ok(stable.includes('IdentitiesOnly=yes'));
  assert.ok(stable.includes('PubkeyAuthentication=yes'));
  assert.equal(stable.at(-2), `stable@${TUNNL_HOST}`);
  assert.equal(stable[stable.indexOf('-R') + 1], '80:127.0.0.1:9000');
});

test('pins the tunnl.gg host key in a bridge-owned known_hosts file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ssh-tunnel-'));
  try {
    fs.writeFileSync(path.join(dir, 'ssh-known_hosts'), 'other.example ssh-ed25519 AAAA\nproxy.tunnl.gg ssh-ed25519 STALE\n');
    const { knownHostsFile, configFile } = prepareTunnlSshFiles(dir);
    assert.equal(knownHostsFile, path.join(dir, 'ssh-known_hosts'));
    const text = fs.readFileSync(knownHostsFile, 'utf8');
    assert.ok(text.includes(TUNNL_HOST_KEY.split(' ').slice(0, 2).join(' ')));
    assert.ok(!text.includes('STALE'));
    assert.ok(text.includes('other.example ssh-ed25519 AAAA'));
    assert.equal(fs.readFileSync(configFile, 'utf8'), '');
    assert.equal(fs.existsSync(path.join(dir, '.ssh')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('finds the OpenSSH client on this platform', () => {
  const found = findSsh(null);
  assert.equal(typeof found, 'string');
  assert.ok(found.length > 0);
  assert.equal(findSsh('C:\\custom\\ssh.exe'), 'C:\\custom\\ssh.exe');
});

test('probePublicBridge accepts only the bridge health reply', async () => {
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/health') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'claude-remote-bridge' }));
      return;
    }
    if (mode === 'other') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'something-else' }));
      return;
    }
    if (mode === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>warning page</html>');
      return;
    }
    res.writeHead(502);
    res.end('bad gateway');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await probePublicBridge(url), true);
    assert.equal(await probePublicBridge(`${url}/`), true);
    mode = 'other';
    assert.equal(await probePublicBridge(url), false);
    mode = 'html';
    assert.equal(await probePublicBridge(url), false);
    mode = 'bad';
    assert.equal(await probePublicBridge(url), false);
    assert.equal(await probePublicBridge('http://127.0.0.1:1'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cleanupRecordedTunnel drops a stale record and never kills an unrelated process', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tunnl-pid-'));
  const quiet = { log() {} };
  try {
    assert.equal(await cleanupRecordedTunnel(dir, { log: quiet }), false);
    fs.writeFileSync(tunnelPidFile(dir), '0\n');
    assert.equal(await cleanupRecordedTunnel(dir, { log: quiet }), false);
    assert.equal(fs.existsSync(tunnelPidFile(dir)), false);
    fs.writeFileSync(tunnelPidFile(dir), '2147483647\n');
    assert.equal(await cleanupRecordedTunnel(dir, { log: quiet }), false);
    assert.equal(fs.existsSync(tunnelPidFile(dir)), false);
    // This test process is alive but is not an ssh tunnel: the record is
    // dropped without touching it.
    fs.writeFileSync(tunnelPidFile(dir), `${process.pid}\n`);
    assert.equal(await cleanupRecordedTunnel(dir, { log: quiet }), false);
    assert.equal(fs.existsSync(tunnelPidFile(dir)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchTunnelUrl fires after consecutive failed probes and stops cleanly', async () => {
  const results = [false, true, false, false];
  let calls = 0;
  let dead = 0;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('watch did not fire')), 2000);
    watchTunnelUrl('https://x.tunnl.gg', {
      intervalMs: 5,
      probe: async () => {
        calls += 1;
        return results.shift() ?? false;
      },
      onDead: () => {
        dead += 1;
        clearTimeout(timer);
        resolve();
      },
      log: { warn() {} },
    });
  });
  assert.equal(calls, 4);
  assert.equal(dead, 1);

  let stoppedCalls = 0;
  const stop = watchTunnelUrl('https://x.tunnl.gg', {
    intervalMs: 5,
    probe: async () => {
      stoppedCalls += 1;
      return true;
    },
    log: { warn() {} },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  stop();
  const seen = stoppedCalls;
  assert.ok(seen >= 1);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(stoppedCalls, seen);
});
