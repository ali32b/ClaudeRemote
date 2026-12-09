import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.mjs';
import { deriveKeys } from '../src/secure.mjs';

const TOKEN = 'a'.repeat(64);
let app;
let base;
let stateDir;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-pair-test-'));
  app = await startServer({
    host: '127.0.0.1',
    port: 0,
    name: 'Test Studio',
    stateDir,
    token: TOKEN,
    claudeDir: path.join(stateDir, 'claude'),
    // Keep the machine's real OpenCode out of this test.
    opencodeServiceFile: path.join(stateDir, 'no-opencode-service.json'),
    requireSigned: true,
    pairRemote: false,
  });
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function auth(method, target) {
  const { authKey } = deriveKeys(TOKEN);
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(12).toString('base64url');
  const sig = crypto.createHmac('sha256', authKey)
    .update(`${ts}\n${nonce}\n${method}\n${target}`).digest('hex');
  return `v1.${ts}.${nonce}.${sig}`;
}

function seal(aad, text) {
  const { encKey } = deriveKeys(TOKEN);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, nonce);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
}

function open(aad, envelope) {
  const { encKey } = deriveKeys(TOKEN);
  const buf = Buffer.from(envelope, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, buf.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([
    decipher.update(buf.subarray(12, buf.length - 16)),
    decipher.final(),
  ]).toString('utf8');
}

test('the pairing page names the machine and offers the app link', async () => {
  const code = app.pairing.code;
  const res = await fetch(`${base}/pair?c=${code}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Test Studio/);
  assert.match(html, new RegExp(`clauderemote://pair\\?url=[^"&]+&code=${code}`));
});

test('the tray can read a fresh link and QR on the machine itself', async () => {
  const res = await fetch(`${base}/pair/link`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.name, 'Test Studio');
  assert.match(body.link, /^http:\/\/127\.0\.0\.1:\d+\/pair\?c=[A-Za-z0-9_-]+$/);
  assert.ok(body.expiresInMs > 0);
  assert.ok(body.redeemsLeft > 0);
  // The link it hands out is live: the page renders for its code.
  const code = new URL(body.link).searchParams.get('c');
  const page = await fetch(`${base}/pair?c=${code}`);
  assert.equal(page.status, 200);

  const qr = await fetch(`${base}/pair/qr.png`);
  assert.equal(qr.status, 200);
  assert.equal(qr.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await qr.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

test('remote pairing is offered only with --pair-remote and a live tunnel', async () => {
  // The main test bridge runs without --pair-remote: no tunnel link at all.
  const plain = await (await fetch(`${base}/pair/link`)).json();
  assert.equal(plain.pairRemote, false);
  assert.equal(plain.tunnelLink, null);
  assert.match(plain.lanLink, /^http:\/\/127\.0\.0\.1:\d+\/pair\?c=/);

  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-pair-remote-'));
  const remote = await startServer({
    host: '127.0.0.1',
    port: 0,
    name: 'Remote Studio',
    stateDir: remoteDir,
    token: TOKEN,
    claudeDir: path.join(remoteDir, 'claude'),
    opencodeServiceFile: path.join(remoteDir, 'no-opencode-service.json'),
    requireSigned: true,
    pairRemote: true,
  });
  try {
    const remoteBase = `http://127.0.0.1:${remote.server.address().port}`;
    // Before the tunnel comes up there is nothing to offer.
    const early = await (await fetch(`${remoteBase}/pair/link`)).json();
    assert.equal(early.tunnelLink, null);

    remote.setTunnelUrl('https://example-tunnel.trycloudflare.com');
    const ready = await (await fetch(`${remoteBase}/pair/link`)).json();
    assert.equal(ready.pairRemote, true);
    assert.equal(ready.link, ready.lanLink);
    assert.match(ready.tunnelLink,
      /^https:\/\/example-tunnel\.trycloudflare\.com\/pair\?c=[A-Za-z0-9_-]+$/);

    // The tray asks for the tunnel ticket explicitly when the phone is away.
    const tunnel = await (await fetch(`${remoteBase}/pair/link?net=tunnel`)).json();
    assert.equal(tunnel.link, ready.tunnelLink);

    // A dead tunnel (restart) must not leave a stale link behind.
    remote.setTunnelUrl(null);
    const gone = await (await fetch(`${remoteBase}/pair/link`)).json();
    assert.equal(gone.tunnelLink, null);
  } finally {
    await remote.close();
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test('the tray ticket endpoints refuse a tunneled request', async () => {
  const link = await fetch(`${base}/pair/link`, {
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(link.status, 403);
  const qr = await fetch(`${base}/pair/qr.png`, {
    headers: { 'cf-connecting-ip': '203.0.113.9' },
  });
  assert.equal(qr.status, 403);
});

test('the pairing ticket is refused through a tunnel edge', async () => {
  const code = app.pairing.code;
  const page = await fetch(`${base}/pair?c=${code}`, {
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(page.status, 403);
  const redeem = await fetch(`${base}/pair/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
    body: JSON.stringify({ code }),
  });
  assert.equal(redeem.status, 403);
});

test('a wrong ticket is rejected', async () => {
  const res = await fetch(`${base}/pair/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'not-the-code' }),
  });
  assert.equal(res.status, 403);
});

test('the ticket redeems into the token, name and LAN hints', async () => {
  const code = app.pairing.code;
  const res = await fetch(`${base}/pair/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.token, TOKEN);
  assert.equal(body.name, 'Test Studio');
  assert.match(body.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
});

test('ping reports the machine name over the signed transport', async () => {
  const res = await fetch(`${base}/api/ping`, {
    headers: { 'x-cr-auth': auth('GET', '/api/ping') },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).name, 'Test Studio');
});

test('a sealed photo is saved and junk is refused', async () => {
  const target = '/api/upload';
  const aad = `POST ${target}`;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  async function upload(data) {
    const body = JSON.stringify({
      enc: seal(aad, JSON.stringify({ data: data.toString('base64') })),
    });
    const res = await fetch(base + target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-cr-auth': auth('POST', target),
        'x-cr-enc': 'v1',
      },
      body,
    });
    const raw = await res.json();
    return { status: res.status, body: JSON.parse(open(aad, raw.enc)) };
  }

  const saved = await upload(png);
  assert.equal(saved.status, 200);
  assert.equal(path.extname(saved.body.path), '.png');
  assert.deepEqual(fs.readFileSync(saved.body.path), png);

  const junk = await upload(Buffer.from('not an image'));
  assert.equal(junk.status, 415);
});

test('a signed request with a plaintext body is refused', async () => {
  // The signature covers the method and URL, not the body: a captured
  // signature replayed with fresh bytes must not reach a route.
  const target = '/api/upload';
  const res = await fetch(base + target, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-cr-auth': auth('POST', target),
    },
    body: JSON.stringify({ data: 'AAAA' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'sealed body required');
});

test('a malformed Host header cannot take the bridge down', async () => {
  // Before the fixed base URL, this request threw while building the URL —
  // pre-auth, outside the route try/catch — and the process exited.
  const port = app.server.address().port;
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/health', headers: { host: '[' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 200);
  const ping = await fetch(`${base}/api/ping`, {
    headers: { 'x-cr-auth': auth('GET', '/api/ping') },
  });
  assert.equal(ping.status, 200);
});
