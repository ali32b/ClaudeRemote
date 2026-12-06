#!/usr/bin/env node
import { loadConfig, printUsage } from '../src/config.mjs';
import { startServer } from '../src/server.mjs';
import { listSessions } from '../src/sessions.mjs';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`error: ${err.message}`);
  printUsage();
  process.exit(2);
}

const app = await startServer(config);

const sessions = listSessions(config.claudeDir);
console.log(`[bridge] claude dir: ${config.claudeDir}`);
console.log(`[bridge] live sessions: ${sessions.length}`);
for (const s of sessions) {
  console.log(`  · ${s.name ?? '(unnamed)'}  ${s.status ?? '?'}  ${s.sessionId.slice(0, 8)}  ${s.cwd ?? ''}`);
}

if (config.host === '0.0.0.0') {
  console.log('[bridge] LAN mode: reachable from other devices on this network. Every request needs the bearer token.');
}
if (config.tokenCreated) {
  console.log('');
  console.log('[bridge] pairing token created (stored in ' + config.tokenFile + '):');
  console.log('  ' + config.token);
  console.log('');
} else if (config.tokenFile) {
  console.log(`[bridge] pairing token: ${config.tokenFile}`);
} else {
  console.log('[bridge] pairing token: supplied (env/flag)');
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('\n[bridge] shutting down');
  await app.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
