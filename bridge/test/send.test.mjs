import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.mjs';

/**
 * Integration test for the policy-aware send path.
 *
 * It starts the real bridge HTTP server against a temporary Claude directory
 * holding one fake session record whose inbox is a named pipe we listen on, so
 * a send actually performs the auth handshake and writes the message exactly
 * like it would for a live session — without touching any real session or the
 * real `~/.claude`.
 */

const TOKEN = 'send-test-pairing-token';
const SESSION_ID = '11111111-2222-3333-4444-555555555555';
const PID = 43210;
const PEER_TOKEN = 'peer-test-token';

function tempDir(prefix = 'cr-send-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function quietLog() {
  return { log() {}, error() {} };
}

function startInbox() {
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\cr-send-test-${crypto.randomBytes(8).toString('hex')}`
    : path.join(os.tmpdir(), `cr-send-test-${crypto.randomBytes(8).toString('hex')}.sock`);
  const connections = [];
  const server = net.createServer((sock) => {
    const conn = { lines: [], closed: false };
    connections.push(conn);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          conn.lines.push(JSON.parse(line));
        } catch {
          conn.lines.push({ raw: line });
        }
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      conn.closed = true;
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, () => resolve({
      path: pipe,
      connections,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

function makeClaudeDir(inboxPath) {
  const claudeDir = tempDir();
  const cwd = tempDir('cr-send-repo-');
  fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'sessions', `${PID}.json`),
    JSON.stringify({
      sessionId: SESSION_ID,
      pid: PID,
      name: 'Test session',
      cwd,
      status: 'idle',
      messagingSocketPath: inboxPath,
    }),
  );
  fs.writeFileSync(
    path.join(claudeDir, 'sessions', `${PID}.${'a'.repeat(64)}.key`),
    JSON.stringify({ peerToken: PEER_TOKEN }),
  );
  // A one-line transcript head gives the session a permission mode, the way a
  // real transcript does. `readHeadMode` scans for `"permissionMode":"…"`.
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const projectDir = path.join(claudeDir, 'projects', slug);
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({
      type: 'user',
      permissionMode: 'default',
      message: { role: 'user', content: 'hello' },
      timestamp: new Date().toISOString(),
    })}\n`,
  );
  return { claudeDir, cwd };
}

function writeSettings(claudeDir, doc) {
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify(doc));
}

function request(app, method, pathname, body) {
  const { port } = app.server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        agent: false,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(payload !== null
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function messagePath() {
  return `/api/sessions/${SESSION_ID}/message`;
}

test('the send endpoint respects the cross-session gate end to end', async (t) => {
  const inbox = await startInbox();
  const { claudeDir } = makeClaudeDir(inbox.path);
  // Keep the machine's real managed policy out of this test: policy.mjs reads
  // ProgramFiles at call time, and an empty root has no ClaudeCode directory.
  const fakeProgramFiles = tempDir('cr-send-programs-');
  const previousProgramFiles = process.env.ProgramFiles;
  process.env.ProgramFiles = fakeProgramFiles;

  const app = await startServer(
    {
      token: TOKEN,
      claudeDir,
      // Keep the machine's real OpenCode out of this test.
      opencodeServiceFile: path.join(claudeDir, 'no-opencode-service.json'),
      port: 0,
      host: '127.0.0.1',
      requireSigned: false,
    },
    quietLog(),
  );

  t.after(async () => {
    await app.close();
    await inbox.close();
    if (previousProgramFiles === undefined) delete process.env.ProgramFiles;
    else process.env.ProgramFiles = previousProgramFiles;
    fs.rmSync(claudeDir, { recursive: true, force: true });
    fs.rmSync(fakeProgramFiles, { recursive: true, force: true });
    if (process.platform !== 'win32') fs.rmSync(inbox.path, { force: true });
  });

  await t.test('an unknown mode is reported as not automatic', async () => {
    const res = await request(app, 'GET', '/api/sessions');
    assert.equal(res.status, 200);
    const session = res.json.sessions.find((s) => s.sessionId === SESSION_ID);
    assert.ok(session, 'fake session is listed');
    assert.equal(session.inbound.value, null);
    assert.equal(session.inbound.mode, null);
    assert.equal(session.inbound.autoDelivery, false);
    assert.equal(session.inbound.reason, 'mode-parity');
  });

  await t.test('reading the transcript learns the mode and the gate', async () => {
    const res = await request(app, 'GET', `/api/sessions/${SESSION_ID}/transcript?offset=0`);
    assert.equal(res.status, 200);
    assert.equal(res.json.inbound.mode, 'default');
    // No explicit setting: mode parity delivers for a prompting session.
    assert.equal(res.json.inbound.autoDelivery, true);
  });

  await t.test('an explicit accept-hold-refuse setting decides delivery', async () => {
    // No setting: mode parity (learned "default") means direct delivery.
    let res = await request(app, 'POST', messagePath(), { text: 'first message' });
    assert.equal(res.status, 200);
    assert.equal(res.json.delivery, 'direct');
    assert.equal(res.json.inbound.reason, 'mode-parity');
    assert.equal(inbox.connections.length, 1);
    assert.deepEqual(inbox.connections[0].lines[0], { type: 'auth', token: PEER_TOKEN });
    assert.deepEqual(inbox.connections[0].lines[1], {
      type: 'user',
      message: { role: 'user', content: 'first message' },
    });

    // User setting "hold": the socket still accepts it, but it is parked.
    writeSettings(claudeDir, { crossSessionInbound: 'hold', theme: 'dark' });
    res = await request(app, 'POST', messagePath(), { text: 'held message' });
    assert.equal(res.status, 200);
    assert.equal(res.json.delivery, 'held');
    assert.equal(res.json.inbound.value, 'hold');
    assert.equal(res.json.inbound.source, 'user');
    assert.equal(inbox.connections.length, 2);
    assert.deepEqual(inbox.connections[1].lines[1].message.content, 'held message');

    // User setting "refuse": nothing is sent to the inbox at all.
    writeSettings(claudeDir, { crossSessionInbound: 'refuse' });
    res = await request(app, 'POST', messagePath(), { text: 'refused message' });
    assert.equal(res.status, 409);
    assert.equal(res.json.inbound.value, 'refuse');
    assert.equal(inbox.connections.length, 2, 'refused message never reaches the socket');

    const sessions = await request(app, 'GET', '/api/sessions');
    const session = sessions.json.sessions.find((s) => s.sessionId === SESSION_ID);
    assert.equal(session.inbound.value, 'refuse');
    assert.equal(session.inbound.autoDelivery, false);
  });

  await t.test('managed policy wins over a user accept', async () => {
    fs.mkdirSync(path.join(fakeProgramFiles, 'ClaudeCode'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeProgramFiles, 'ClaudeCode', 'managed-settings.json'),
      JSON.stringify({ crossSessionInbound: 'hold' }),
    );
    writeSettings(claudeDir, { crossSessionInbound: 'accept' });

    const res = await request(app, 'POST', messagePath(), { text: 'managed hold' });
    assert.equal(res.status, 200);
    assert.equal(res.json.delivery, 'held');
    assert.equal(res.json.inbound.source, 'managed');
    assert.equal(res.json.inbound.value, 'hold');

    fs.rmSync(path.join(fakeProgramFiles, 'ClaudeCode'), { recursive: true, force: true });
  });

  await t.test('the one-tap opt-in writes only the one key and takes effect', async () => {
    writeSettings(claudeDir, { theme: 'dark', permissions: { allow: ['Bash'] } });

    let res = await request(app, 'POST', '/api/settings/peer-inbound', {
      value: 'accept',
      sessionId: SESSION_ID,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.inbound.value, 'accept');
    assert.equal(res.json.inbound.autoDelivery, true);

    const doc = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
    assert.equal(doc.crossSessionInbound, 'accept');
    assert.equal(doc.theme, 'dark');
    assert.deepEqual(doc.permissions, { allow: ['Bash'] });

    res = await request(app, 'POST', messagePath(), { text: 'after opt-in' });
    assert.equal(res.status, 200);
    assert.equal(res.json.delivery, 'direct');
    assert.equal(res.json.inbound.reason, 'explicit-accept');

    res = await request(app, 'POST', '/api/settings/peer-inbound', { value: 'refuse' });
    assert.equal(res.status, 400);
  });
});
