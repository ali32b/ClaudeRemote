import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  deriveNtfyTopic,
  deriveRendezvousKey,
  duckDnsHost,
  normalizeDuckDnsName,
  ntfyAad,
  openRendezvous,
  publishNtfy,
  publishRendezvous,
  rendezvousAad,
  sealRendezvous,
  startNtfyPublisher,
} from '../src/rendezvous.mjs';

const TOKEN = 'a'.repeat(64);

test('normalizes DuckDNS names', () => {
  assert.equal(normalizeDuckDnsName('cr-ali'), 'cr-ali');
  assert.equal(normalizeDuckDnsName('  CR-Ali.DuckDNS.org '), 'cr-ali');
  assert.equal(normalizeDuckDnsName('https://cr-ali.duckdns.org/update?x=1'), 'cr-ali');
  assert.equal(duckDnsHost('cr-ali'), 'cr-ali.duckdns.org');
  assert.throws(() => normalizeDuckDnsName('bad name'));
  assert.throws(() => normalizeDuckDnsName('-leading'));
  assert.throws(() => normalizeDuckDnsName(''));
});

test('seals and opens a rendezvous value, and rejects tampering', () => {
  const key = deriveRendezvousKey(TOKEN);
  const aad = rendezvousAad('cr-ali.duckdns.org');
  const envelope = sealRendezvous(key, aad, 'https://blue-lake.trycloudflare.com');
  assert.match(envelope, /^v1\.[A-Za-z0-9_-]+$/);
  assert.equal(
    openRendezvous(key, aad, envelope),
    'https://blue-lake.trycloudflare.com',
  );
  assert.throws(() => openRendezvous(key, rendezvousAad('other.duckdns.org'), envelope));

  const bytes = Buffer.from(envelope.slice(3), 'base64url');
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => openRendezvous(key, aad, `v1.${bytes.toString('base64url')}`));
});

test('publishes an encrypted TXT record to the DuckDNS API', async () => {
  const queries = [];
  const server = http.createServer((req, res) => {
    queries.push(new URL(req.url, 'http://127.0.0.1').searchParams);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('OK');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await publishRendezvous({
      name: 'cr-ali',
      pairingToken: TOKEN,
      duckdnsToken: 'duck-token',
      tunnelUrl: 'https://blue-lake.trycloudflare.com',
      apiBase: `http://127.0.0.1:${port}`,
      log: { log() {} },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // DuckDNS ignores `txt` when `ip` is in the same request, and a TXT-only
  // update auto-detects the source IP for the A record. The bridge sends the
  // TXT first and pins A last, so the updater's address is never published.
  assert.equal(queries.length, 2);
  const txtQuery = queries[0];
  const ipQuery = queries[1];
  assert.ok(txtQuery.get('txt'));
  assert.equal(ipQuery.get('ip'), '192.0.2.1');
  assert.equal(ipQuery.get('domains'), 'cr-ali');
  assert.equal(ipQuery.get('token'), 'duck-token');
  assert.equal(ipQuery.get('ip'), '192.0.2.1');
  assert.equal(ipQuery.get('txt'), null);
  assert.equal(txtQuery.get('domains'), 'cr-ali');
  assert.equal(txtQuery.get('token'), 'duck-token');
  assert.equal(txtQuery.get('ip'), null);
  const decrypted = openRendezvous(
    deriveRendezvousKey(TOKEN),
    rendezvousAad('cr-ali.duckdns.org'),
    txtQuery.get('txt'),
  );
  assert.equal(decrypted, 'https://blue-lake.trycloudflare.com');
});

test('rejects a DuckDNS KO response', async () => {
  const server = http.createServer((req, res) => res.end('KO'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await assert.rejects(
    publishRendezvous({
      name: 'cr-ali',
      pairingToken: TOKEN,
      duckdnsToken: 'wrong',
      tunnelUrl: 'https://blue-lake.trycloudflare.com',
      apiBase: `http://127.0.0.1:${port}`,
      log: { log() {} },
    }),
    /DuckDNS rejected the update: KO/,
  );
  await new Promise((resolve) => server.close(resolve));
});

test('derives a stable private ntfy topic from the pairing token', () => {
  const topic = deriveNtfyTopic(TOKEN);
  assert.match(topic, /^cr-[A-Za-z0-9_-]{16}$/);
  assert.equal(deriveNtfyTopic(TOKEN), topic);
  assert.notEqual(deriveNtfyTopic('b'.repeat(64)), topic);
  assert.equal(ntfyAad(topic), `rdv-v1|ntfy|${topic}`);
  assert.throws(() => deriveNtfyTopic(''));
});

test('publishes an encrypted message to ntfy', async () => {
  let request = null;
  let body = '';
  const server = http.createServer((req, res) => {
    body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      request = { method: req.method, url: req.url, headers: req.headers };
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await publishNtfy({
      pairingToken: TOKEN,
      tunnelUrl: 'https://blue-lake.trycloudflare.com',
      apiBase: `http://127.0.0.1:${port}`,
      log: { log() {} },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const topic = deriveNtfyTopic(TOKEN);
  assert.ok(request);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, `/${topic}`);
  assert.equal(request.headers['cache'], 'yes');
  assert.equal(
    openRendezvous(deriveRendezvousKey(TOKEN), ntfyAad(topic), body),
    'https://blue-lake.trycloudflare.com',
  );
});

test('rejects an ntfy HTTP error', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(429, { 'content-type': 'text/plain' });
    res.end('rate limited');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await assert.rejects(
    publishNtfy({
      pairingToken: TOKEN,
      tunnelUrl: 'https://blue-lake.trycloudflare.com',
      apiBase: `http://127.0.0.1:${port}`,
      log: { log() {} },
    }),
    /ntfy rejected the update: rate limited/,
  );
  await new Promise((resolve) => server.close(resolve));
});

test('startNtfyPublisher publishes on start and stops cleanly', async () => {
  let published = false;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      published = true;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const controller = startNtfyPublisher({
    pairingToken: TOKEN,
    tunnelUrl: 'https://blue-lake.trycloudflare.com',
    apiBase: `http://127.0.0.1:${port}`,
    intervalMs: 60_000,
    log: { log() {}, warn() {} },
  });
  const deadline = Date.now() + 2_000;
  while (!published && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  controller.close();
  await new Promise((resolve) => server.close(resolve));
  assert.equal(published, true);
  assert.equal(controller.lastError, null);
});
