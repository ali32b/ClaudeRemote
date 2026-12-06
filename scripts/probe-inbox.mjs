#!/usr/bin/env node
/**
 * Probe / post to a Claude Code session inbox.
 *
 * Every Claude Code session that has cross-session messaging enabled binds an
 * inbox socket: a named pipe on Windows (`\\.\pipe\LOCAL\cc-msg-<hash>`) and a
 * Unix domain socket on macOS/Linux. Claude Code exports the path and a
 * per-session token to hooks and Bash commands as
 * CLAUDE_CODE_MESSAGING_SOCKET / CLAUDE_CODE_MESSAGING_TOKEN.
 *
 * On Windows the first line of the connection MUST be an auth line:
 *   {"type":"auth","token":"<token>"}
 * otherwise Claude Code closes the connection and delivers nothing.
 * Claude Code closes a connection that has not sent a complete line within 30s,
 * so build the payload first and connect when it is ready.
 *
 * Usage:
 *   node probe-inbox.mjs                       # handshake only (no message sent)
 *   node probe-inbox.mjs --line '{"...":""}'   # send one extra JSON line
 *   node probe-inbox.mjs --socket <path> --token <token>
 *   node probe-inbox.mjs --hold 20000          # keep the connection open longer
 *
 * The token is never printed; only its length is.
 */
import net from 'node:net';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};

const socketPath = flag('--socket', process.env.CLAUDE_CODE_MESSAGING_SOCKET);
const token = flag('--token', process.env.CLAUDE_CODE_MESSAGING_TOKEN);
const extraLine = flag('--line', null);
const holdMs = Number(flag('--hold', '5000'));

if (!socketPath) {
  console.error('error: no inbox socket. Set CLAUDE_CODE_MESSAGING_SOCKET or pass --socket <path>.');
  process.exit(2);
}
if (!token) {
  console.error('error: no token. Set CLAUDE_CODE_MESSAGING_TOKEN or pass --token <token>.');
  process.exit(2);
}

console.log(`socket   : ${socketPath}`);
console.log(`token    : <${token.length} chars>`);
console.log(`platform : ${process.platform}`);
console.log(`payload  : ${extraLine ? 'auth line + 1 message line' : 'auth line only (handshake)'}`);
console.log('---');

const started = Date.now();
const elapsed = () => `${Date.now() - started}ms`;

const sock = net.connect(socketPath);
sock.setEncoding('utf8');

sock.on('connect', () => {
  console.log(`[${elapsed()}] CONNECTED`);
  sock.write(`${JSON.stringify({ type: 'auth', token })}\n`);
  console.log(`[${elapsed()}] AUTH SENT`);

  if (extraLine) {
    // Deliberately short delay: send the message line on the same connection.
    setTimeout(() => {
      sock.write(`${extraLine}\n`);
      console.log(`[${elapsed()}] MESSAGE LINE SENT`);
    }, 250);
  }
});

sock.on('data', (chunk) => {
  console.log(`[${elapsed()}] RECV ${JSON.stringify(chunk).slice(0, 600)}`);
});

sock.on('error', (err) => {
  console.log(`[${elapsed()}] ERROR ${err.code ?? ''} ${err.message}`);
});

sock.on('close', (hadError) => {
  console.log(`[${elapsed()}] CLOSED (hadError=${hadError})`);
});

setTimeout(() => {
  const alive = !sock.destroyed;
  console.log('---');
  console.log(alive ? 'RESULT: connection stayed open after auth (token accepted)' : 'RESULT: connection was closed (auth rejected or protocol mismatch)');
  sock.destroy();
  process.exit(0);
}, holdMs);
