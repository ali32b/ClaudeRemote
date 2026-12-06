#!/usr/bin/env node
/**
 * Deliver one message into a live Claude Code session's inbox socket.
 *
 * Wire format (confirmed from claude.exe's own diagnostics):
 *   line 1: {"type":"auth","token":"<peerToken of the TARGET session>"}
 *   line 2: {"type":"user","message":{"role":"user","content":"<text>"}}
 * Each line is newline-terminated JSON. Data must be ready before connecting:
 * a connection that sends no complete line within ~30s is closed.
 *
 * Auth token resolution (first that applies):
 *   --token <t>                        explicit
 *   CLAUDE_CODE_MESSAGING_TOKEN        the caller's own token (sender side)
 *   <sessions-dir>/<pid>.*.key         the target's published peerToken (plaintext JSON)
 *
 * Usage:
 *   node spike-deliver.mjs --pid <pid> --text "hello"
 *   node spike-deliver.mjs --pid-file ~/.claude/sessions/12345.json --text "hi" --hold 4000
 *   node spike-deliver.mjs --socket '\\.\pipe\LOCAL\cc-msg-...' --token <t> --text "hi"
 *
 * Tokens are never printed; only their length.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};

const sessionsDir = flag('--sessions-dir', path.join(os.homedir(), '.claude', 'sessions'));
const pid = flag('--pid', null);
const pidFile = flag('--pid-file', pid ? path.join(sessionsDir, `${pid}.json`) : null);
const holdMs = Number(flag('--hold', '3000'));
const text = flag('--text', process.argv.includes('--text') ? undefined : 'hello from the bridge spike');

if (!pidFile && !flag('--socket', null)) {
  console.error('error: pass --pid <pid>, --pid-file <file> or --socket <path>');
  process.exit(2);
}

// --- resolve socket -----------------------------------------------------------
let socketPath = flag('--socket', null);
let targetPid = pid;
let record = null;
if (!socketPath) {
  if (!fs.existsSync(pidFile)) {
    console.error(`error: no such session pid file: ${pidFile}`);
    process.exit(2);
  }
  record = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  socketPath = record.messagingSocketPath;
  targetPid = record.pid ?? targetPid;
  if (!socketPath) {
    console.error('error: that session has no messagingSocketPath (messaging not bound / not published)');
    process.exit(2);
  }
}

// --- resolve token ------------------------------------------------------------
// Precedence: explicit --token, then the target's published peerToken (correct
// when addressing a *different* session by pid), then the caller's own env token
// (only meaningful when the caller IS the session, e.g. self-injection).
let token = flag('--token', null);
let tokenSource = 'explicit --token';
if (!token && targetPid) {
  const keyName = fs.readdirSync(sessionsDir).find((f) => f.startsWith(`${targetPid}.`) && f.endsWith('.key'));
  if (keyName) {
    const blob = JSON.parse(fs.readFileSync(path.join(sessionsDir, keyName), 'utf8'));
    token = blob.peerToken;
    tokenSource = `published peerToken (${keyName.slice(0, 12)}…)`;
  }
}
if (!token) {
  token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
  tokenSource = 'CLAUDE_CODE_MESSAGING_TOKEN (env)';
}
if (!token) {
  console.error('error: no token. Pass --token, or use --pid so the published <pid>.*.key can be read.');
  process.exit(2);
}

const message = { type: 'user', message: { role: 'user', content: text } };
const authLine = `${JSON.stringify({ type: 'auth', token })}\n`;
const msgLine = `${JSON.stringify(message)}\n`;

console.log(`target   : pid=${targetPid ?? '?'} ${record?.name ? `name=${JSON.stringify(record.name)}` : ''}`);
console.log(`socket   : ${socketPath}`);
console.log(`token    : <${token.length} chars> from ${tokenSource}`);
console.log(`text     : ${JSON.stringify(text).slice(0, 120)}`);
console.log('---');

const t0 = Date.now();
const ms = () => `${Date.now() - t0}ms`;
const sock = net.connect(socketPath);
sock.setEncoding('utf8');

sock.on('connect', () => {
  console.log(`[${ms()}] CONNECTED`);
  sock.write(authLine);
  console.log(`[${ms()}] AUTH SENT`);
  setTimeout(() => {
    if (sock.destroyed) return;
    sock.write(msgLine);
    console.log(`[${ms()}] MESSAGE SENT`);
  }, 200);
});

sock.on('data', (chunk) => console.log(`[${ms()}] RECV ${JSON.stringify(chunk).slice(0, 500)}`));
sock.on('error', (err) => console.log(`[${ms()}] ERROR ${err.code ?? ''} ${err.message}`));
sock.on('close', (hadError) => console.log(`[${ms()}] CLOSED hadError=${hadError}`));

setTimeout(() => {
  const alive = !sock.destroyed;
  console.log('---');
  console.log(alive ? 'RESULT: still open (no protocol error reported)' : 'RESULT: server closed the connection');
  console.log('NOTE: delivery is proven by the target transcript containing that text, not by this socket.');
  sock.destroy();
  process.exit(0);
}, holdMs);
