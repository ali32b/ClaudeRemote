import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  deriveNtfyTopic,
  deriveRendezvousKey,
  duckDnsHost,
  localHttpUrls,
  normalizeDuckDnsName,
  ntfyAad,
  openRendezvous,
  publishNtfy,
  publishRendezvous,
  rendezvousAad,
  requestWithFallback,
  rendezvousPayload,
  sealRendezvous,
  startNtfyPublisher,
} from '../src/rendezvous.mjs';
import { findSystemCurl, requestUrl, requestWithCurl } from '../src/http-client.mjs';

const TOKEN = 'a'.repeat(64);

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('normalizes DuckDNS names', () => {
  assert.equal(normalizeDuckDnsName('my-claude'), 'my-claude');
  assert.equal(normalizeDuckDnsName('  MY-CLAUDE.DuckDNS.org '), 'my-claude');
  assert.equal(normalizeDuckDnsName('https://my-claude.duckdns.org/update?x=1'), 'my-claude');
  assert.equal(duckDnsHost('my-claude'), 'my-claude.duckdns.org');
  assert.throws(() => normalizeDuckDnsName('bad name'));
  assert.throws(() => normalizeDuckDnsName('-leading'));
  assert.throws(() => normalizeDuckDnsName(''));
});

test('seals and opens a rendezvous value, and rejects tampering', () => {
  const key = deriveRendezvousKey(TOKEN);
  const aad = rendezvousAad('my-claude.duckdns.org');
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

test('builds a sealed-ready payload with LAN candidates', () => {
  const payload = JSON.parse(rendezvousPayload({
    tunnelUrl: 'https://blue-lake.trycloudflare.com',
    lan: [
      'http://192.168.1.20:8787',
      'ftp://ignored',
      'http://192.168.1.20:8787',
      'http://10.0.0.4:8787',
    ],
    ts: 123,
  }));
  assert.equal(payload.v, 1);
  assert.equal(payload.ts, 123);
  assert.equal(payload.url, 'https://blue-lake.trycloudflare.com');
  assert.deepEqual(payload.lan, ['http://192.168.1.20:8787', 'http://10.0.0.4:8787']);
  assert.throws(() => rendezvousPayload({ tunnelUrl: 'http://not-https' }));
});

test('lists LAN HTTP origins with the bridge port', () => {
  for (const url of localHttpUrls(8787)) {
    assert.match(url, /^http:\/\/\d+\.\d+\.\d+\.\d+:8787$/);
  }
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
      name: 'my-claude',
      pairingToken: TOKEN,
      duckdnsToken: 'duck-token',
      tunnelUrl: 'https://blue-lake.trycloudflare.com',
      lan: ['http://192.168.1.20:8787'],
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
  assert.equal(ipQuery.get('domains'), 'my-claude');
  assert.equal(ipQuery.get('token'), 'duck-token');
  assert.equal(ipQuery.get('ip'), '192.0.2.1');
  assert.equal(ipQuery.get('txt'), null);
  assert.equal(txtQuery.get('domains'), 'my-claude');
  assert.equal(txtQuery.get('token'), 'duck-token');
  assert.equal(txtQuery.get('ip'), null);
  const decrypted = JSON.parse(openRendezvous(
    deriveRendezvousKey(TOKEN),
    rendezvousAad('my-claude.duckdns.org'),
    txtQuery.get('txt'),
  ));
  assert.equal(decrypted.url, 'https://blue-lake.trycloudflare.com');
  assert.deepEqual(decrypted.lan, ['http://192.168.1.20:8787']);
  assert.ok(decrypted.ts > 0);
});

test('rejects a DuckDNS KO response', async () => {
  const server = http.createServer((req, res) => res.end('KO'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await assert.rejects(
    publishRendezvous({
      name: 'my-claude',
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
      lan: ['http://192.168.1.20:8787'],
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
  const payload = JSON.parse(
    openRendezvous(deriveRendezvousKey(TOKEN), ntfyAad(topic), body),
  );
  assert.equal(payload.url, 'https://blue-lake.trycloudflare.com');
  assert.deepEqual(payload.lan, ['http://192.168.1.20:8787']);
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

test('requestWithFallback retries directly when the proxy fails', async () => {
  const seen = [];
  const request = async (_url, _options, proxy) => {
    seen.push(proxy);
    if (proxy) throw new Error('connect ECONNREFUSED');
    return { status: 200, body: 'ok' };
  };
  const res = await requestWithFallback('https://ntfy.sh/topic', {}, {
    proxy: 'http://127.0.0.1:9',
    request,
    log: { warn() {} },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ['http://127.0.0.1:9', null]);
});

test('requestWithFallback resolves a proxy function on every request and skips it for loopback', async () => {
  const seen = [];
  const request = async (_url, _options, proxy) => {
    seen.push(proxy);
    return { status: 200, body: 'ok' };
  };
  let proxy = null;
  await requestWithFallback('https://www.duckdns.org/update', {}, { proxy: () => proxy, request });
  assert.deepEqual(seen, [null]);
  proxy = 'http://127.0.0.1:3066';
  await requestWithFallback('https://www.duckdns.org/update', {}, { proxy: () => proxy, request });
  assert.deepEqual(seen, [null, 'http://127.0.0.1:3066']);
  proxy = 'http://127.0.0.1:3067';
  await requestWithFallback('https://www.duckdns.org/update', {}, { proxy: () => proxy, request });
  assert.deepEqual(seen, [null, 'http://127.0.0.1:3066', 'http://127.0.0.1:3067']);
  await requestWithFallback('http://127.0.0.1:1234/update', {}, { proxy: () => proxy, request });
  assert.deepEqual(seen.at(-1), null);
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

test('requestUrl follows redirects and sends request bodies', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        body,
        length: req.headers['content-length'],
      });
      if (req.url === '/start') {
        res.writeHead(307, { location: '/final' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('done');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await requestUrl(`http://127.0.0.1:${port}/start`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'done');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(seen.length, 2);
  assert.equal(seen[1].method, 'POST');
  assert.equal(seen[1].body, 'hello');
  assert.equal(seen[1].length, '5');
});

test('startNtfyPublisher retries a failed republish on the retry schedule', async () => {
  const bodies = [];
  let fail = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (fail) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('nope');
        return;
      }
      bodies.push(body);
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
    intervalMs: 60 * 60_000,
    retryMs: 40,
    maxRetryMs: 80,
    attempts: 1,
    log: { log() {}, warn() {} },
  });
  try {
    await waitFor(() => bodies.length >= 1);
    fail = true;
    const ok = await controller.publish('https://green-hill.trycloudflare.com');
    assert.equal(ok, false);
    fail = false;
    // The failed republish must retry in retryMs, not wait out the 1h interval.
    await waitFor(() => bodies.length >= 2);
    const topic = deriveNtfyTopic(TOKEN);
    const key = deriveRendezvousKey(TOKEN);
    const urls = bodies.map((body) => JSON.parse(openRendezvous(key, ntfyAad(topic), body)).url);
    assert.deepEqual(urls, [
      'https://blue-lake.trycloudflare.com',
      'https://green-hill.trycloudflare.com',
    ]);
  } finally {
    controller.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('startNtfyPublisher throttles repeated identical failure logs', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('nope');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const warnings = [];
  const controller = startNtfyPublisher({
    pairingToken: TOKEN,
    tunnelUrl: 'https://blue-lake.trycloudflare.com',
    apiBase: `http://127.0.0.1:${port}`,
    intervalMs: 60_000,
    retryMs: 15,
    maxRetryMs: 15,
    attempts: 1,
    logThrottleMs: 60_000,
    log: { log() {}, warn(line) { warnings.push(line); } },
  });
  try {
    await waitFor(() => warnings.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ntfy publish failed: ntfy rejected the update: nope/);
  } finally {
    controller.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('startNtfyPublisher publishes the newest URL on a republish', async () => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      bodies.push(body);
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
  try {
    const deadline = Date.now() + 2_000;
    while (bodies.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await controller.publish('https://green-hill.trycloudflare.com');
    const topic = deriveNtfyTopic(TOKEN);
    const key = deriveRendezvousKey(TOKEN);
    const urls = bodies.map((body) => JSON.parse(openRendezvous(key, ntfyAad(topic), body)).url);
    assert.equal(urls.length, 2);
    assert.equal(urls[0], 'https://blue-lake.trycloudflare.com');
    assert.equal(urls[1], 'https://green-hill.trycloudflare.com');
  } finally {
    controller.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

const systemCurl = findSystemCurl();

test('requestWithCurl sends a body and parses status and headers', { skip: systemCurl ? false : 'curl.exe not available' }, async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen = { method: req.method, body, header: req.headers['x-test'] };
      res.writeHead(201, { 'content-type': 'text/plain', 'x-reply': 'yes' });
      res.end('created');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await requestWithCurl(systemCurl, `http://127.0.0.1:${port}/post`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-test': '1' },
      body: 'hello-curl',
      timeoutMs: 5_000,
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers['x-reply'], 'yes');
    assert.equal(res.body, 'created');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.deepEqual(seen, { method: 'POST', body: 'hello-curl', header: '1' });
});

test('requestUrl falls back to curl when the Node transport fails', { skip: systemCurl ? false : 'curl.exe not available' }, async () => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    if (requests === 1) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('recovered');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await requestUrl(`http://127.0.0.1:${port}/x`, { timeoutMs: 5_000 });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'recovered');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(requests, 2);
});
