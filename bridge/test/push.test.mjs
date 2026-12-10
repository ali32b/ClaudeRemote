import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FcmClient } from '../src/fcm.mjs';
import { createPush, finishedSince } from '../src/push.mjs';
import { deriveKeys, open } from '../src/secure.mjs';

/**
 * Push tests: the FCM client's OAuth/JWT exchange and the bridge-side
 * transition logic. Everything runs against a local stub or an injected
 * sender — Google is never contacted, and no real Firebase key is involved.
 */

const TOKEN = 'push-test-pairing-token';

function tempDir(prefix = 'cr-push-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function quietLog() {
  return { log() {}, error() {} };
}

function startFcmStub(onSend) {
  const usage = { tokenCalls: 0, sendCalls: 0, assertion: null, auth: [], bodies: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/token') {
        usage.tokenCalls += 1;
        const params = new URLSearchParams(body);
        usage.assertion = params.get('assertion');
        usage.grant = params.get('grant_type');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }));
        return;
      }
      usage.sendCalls += 1;
      usage.auth.push(req.headers.authorization);
      usage.bodies.push(JSON.parse(body));
      if (onSend) return onSend(req, res, usage);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'projects/demo-project/messages/1' }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, usage, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('a busy → idle transition sends one sealed payload per device', async () => {
  const dir = tempDir();
  const sent = [];
  const push = createPush(
    { token: TOKEN, stateDir: dir, fcmServiceAccount: null },
    quietLog(),
    { sender: async (message) => sent.push(message) },
  );
  assert.equal(push.register('fcm-device-token-0001'), true);
  assert.equal(push.register('fcm-device-token-0002'), true);
  assert.equal(push.register('short'), false);
  assert.deepEqual(push.status(), { ready: true, devices: 2, projectId: null });

  // The first look is only a baseline; an idling session is not news.
  await push.onSessions([{ sessionId: 's1', status: 'idle', name: 'Demo' }]);
  assert.equal(sent.length, 0);

  await push.onSessions([{ sessionId: 's1', status: 'busy', name: 'Demo' }]);
  await push.onSessions([{ sessionId: 's1', status: 'busy', name: 'Demo' }]);
  assert.equal(sent.length, 0);

  await push.onSessions([{ sessionId: 's1', status: 'idle', name: 'Demo' }]);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((m) => m.token).sort(), [
    'fcm-device-token-0001',
    'fcm-device-token-0002',
  ]);

  const encKey = deriveKeys(TOKEN).encKey;
  const payload = JSON.parse(open(encKey, 'push-v1', sent[0].data.p));
  assert.equal(payload.type, 'finished');
  assert.equal(payload.sessionId, 's1');
  assert.equal(payload.name, 'Demo');

  // A still-idle look must not repeat the notification.
  await push.onSessions([{ sessionId: 's1', status: 'idle', name: 'Demo' }]);
  assert.equal(sent.length, 2);
});

test('the bridge serves the app config the tray attached', () => {
  const dir = tempDir();
  const clientConfig = {
    project_info: { project_id: 'demo-project', project_number: '1234567890' },
    client: [
      {
        client_info: {
          mobilesdk_app_id: '1:1234567890:android:abc123',
          android_client_info: { package_name: 'com.clauderemote.app' },
        },
      },
    ],
  };
  fs.writeFileSync(path.join(dir, 'google-services.json'), JSON.stringify(clientConfig));

  const push = createPush(
    { token: TOKEN, stateDir: dir, fcmServiceAccount: null },
    quietLog(),
    { sender: async () => {} },
  );
  assert.deepEqual(push.status(), {
    ready: true,
    devices: 0,
    projectId: 'demo-project',
  });
  assert.deepEqual(push.clientConfig(), clientConfig);

  // No file attached yet: the status says so and the route would 404.
  const empty = createPush(
    { token: TOKEN, stateDir: tempDir(), fcmServiceAccount: null },
    quietLog(),
    { sender: async () => {} },
  );
  assert.equal(empty.status().projectId, null);
  assert.equal(empty.clientConfig(), null);
});

test('the first look after a bridge start never announces a finish', async () => {
  const sent = [];
  const push = createPush(
    { token: TOKEN, stateDir: tempDir(), fcmServiceAccount: null },
    quietLog(),
    { sender: async (message) => sent.push(message) },
  );
  push.register('fcm-device-token-0003');
  // The bridge came up while the session was already idle.
  await push.onSessions([{ sessionId: 's9', status: 'idle', name: 'Calm' }]);
  await push.onSessions([{ sessionId: 's9', status: 'idle', name: 'Calm' }]);
  assert.equal(sent.length, 0);
});

test('a token FCM reports as unregistered is dropped', async () => {
  const dir = tempDir();
  const dead = 'fcm-device-token-dead';
  const sender = async (message) => {
    if (message.token === dead) {
      const err = new Error('Requested entity was not found.');
      err.status = 404;
      err.fcmCode = 'UNREGISTERED';
      throw err;
    }
  };
  const push = createPush(
    { token: TOKEN, stateDir: dir, fcmServiceAccount: null },
    quietLog(),
    { sender },
  );
  push.register(dead);
  push.register('fcm-device-token-live');
  assert.equal(push.status().devices, 2);

  await push.onSessions([{ sessionId: 's1', status: 'busy', name: 'Demo' }]);
  await push.onSessions([{ sessionId: 's1', status: 'idle', name: 'Demo' }]);
  assert.equal(push.status().devices, 1);

  // The registry survives a restart without the dead token.
  const again = createPush(
    { token: TOKEN, stateDir: dir, fcmServiceAccount: null },
    quietLog(),
    { sender },
  );
  assert.equal(again.status().devices, 1);
});

test('finishedSince only reports sessions that stopped working', () => {
  assert.deepEqual(finishedSince(null, [{ sessionId: 'a', status: 'idle' }]), []);
  const previous = new Map([
    ['a', 'busy'],
    ['b', 'idle'],
  ]);
  const done = finishedSince(previous, [
    { sessionId: 'a', status: 'idle' },
    { sessionId: 'b', status: 'busy' },
  ]);
  assert.deepEqual(done.map((s) => s.sessionId), ['a']);
});

test('FCM client signs its assertion, caches the token, and sends data', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const account = {
    project_id: 'demo-project',
    client_email: 'push@demo-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
  const stub = await startFcmStub();
  try {
    const client = new FcmClient({
      serviceAccount: account,
      tokenUrl: `${stub.base}/token`,
      baseUrl: stub.base,
    });
    await client.send({ token: 'device-token-123456', data: { p: 'sealed' } });
    await client.send({ token: 'device-token-123456', data: { p: 'again' } });

    assert.equal(stub.usage.tokenCalls, 1, 'the access token is cached');
    assert.equal(stub.usage.grant, 'urn:ietf:params:oauth:grant-type:jwt-bearer');

    const [header, claims, signature] = stub.usage.assertion.split('.');
    assert.equal(
      crypto.verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature, 'base64url'),
      ),
      true,
      'the JWT assertion verifies with the account key',
    );
    const parsedClaims = JSON.parse(Buffer.from(claims, 'base64url').toString());
    assert.equal(parsedClaims.iss, account.client_email);
    assert.equal(parsedClaims.aud, `${stub.base}/token`);
    assert.equal(parsedClaims.scope, 'https://www.googleapis.com/auth/firebase.messaging');

    assert.deepEqual(stub.usage.auth[0], 'Bearer test-access-token');
    assert.deepEqual(stub.usage.bodies[0], {
      message: {
        token: 'device-token-123456',
        data: { p: 'sealed' },
        android: { priority: 'high', ttl: '3600s' },
      },
    });
  } finally {
    stub.server.close();
  }
});

test('FCM errors keep the status and error code', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = {
    project_id: 'demo-project',
    client_email: 'push@demo-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
  const stub = await startFcmStub((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          code: 404,
          status: 'NOT_FOUND',
          details: [
            { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' },
          ],
        },
      }),
    );
  });
  try {
    const client = new FcmClient({
      serviceAccount: account,
      tokenUrl: `${stub.base}/token`,
      baseUrl: stub.base,
    });
    await assert.rejects(
      () => client.send({ token: 'device-token-123456', data: { p: 'x' } }),
      (err) => err.status === 404 && err.fcmCode === 'UNREGISTERED',
    );
  } finally {
    stub.server.close();
  }
});
