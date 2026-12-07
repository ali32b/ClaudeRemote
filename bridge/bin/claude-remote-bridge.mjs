#!/usr/bin/env node
import { loadConfig, printUsage } from '../src/config.mjs';
import { startServer } from '../src/server.mjs';
import { startQuickTunnel } from '../src/tunnel.mjs';
import { startEdgeForwarder } from '../src/edge-proxy.mjs';
import { startAether } from '../src/aether.mjs';
import { localHttpUrls, startNtfyPublisher, startRendezvousPublisher } from '../src/rendezvous.mjs';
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

// The app learns these through the encrypted rendezvous record and tries them
// before the tunnel, so it stays on the local network whenever it can.
const exposesLan = !['127.0.0.1', 'localhost', '::1'].includes(config.host);
const lanUrls = exposesLan ? () => localHttpUrls(config.port) : () => [];

const sessions = listSessions(config.claudeDir);
console.log(`[bridge] claude dir: ${config.claudeDir}`);
console.log(`[bridge] live sessions: ${sessions.length}`);
for (const s of sessions) {
  console.log(`  · ${s.name ?? '(unnamed)'}  ${s.status ?? '?'}  ${s.sessionId.slice(0, 8)}  ${s.cwd ?? ''}`);
}

if (config.host === '0.0.0.0') {
  console.log('[bridge] LAN mode: reachable from other devices on this network. Requests are authenticated with the pairing token.');
}
if (config.fcmServiceAccount) {
  console.log('[bridge] instant push is on: the phone sleeps between notifications.');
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

let tunnel = null;
let forwarder = null;
let warp = null;
let rendezvous = [];

function stopTunnel() {
  for (const publisher of rendezvous) publisher.close();
  rendezvous = [];
  tunnel?.child.kill();
  forwarder?.close();
  warp?.close();
  tunnel = null;
  forwarder = null;
  warp = null;
}

if (config.tunnel) {
  try {
    let proxy = config.tunnelProxy;
    if (config.warp) {
      console.log('[bridge] starting WARP sidecar (Aether)…');
      warp = await startAether({ executable: config.aether, stateDir: config.stateDir });
      proxy = warp.url;
    }
    let edgeAddress;
    if (proxy) {
      forwarder = await startEdgeForwarder({ proxy });
      edgeAddress = `127.0.0.1:${forwarder.port}`;
      console.log('[bridge] tunnel edge will be reached through ' + proxy);
    }
    console.log('[bridge] starting Cloudflare quick tunnel…');
    tunnel = await startQuickTunnel({
      port: config.port,
      executable: config.cloudflared,
      edgeAddress,
    });
  } catch (err) {
    console.error(`[bridge] tunnel failed: ${err.message}`);
    stopTunnel();
    await app.close();
    process.exit(1);
  }
  console.log('');
  console.log(`[bridge] remote URL: ${tunnel.url}`);
  console.log('[bridge] pair the app once with the pairing token; it finds the bridge itself from then on.');
  console.log('[bridge] tunnel mode requires signed requests + AES-256-GCM; bearer auth is refused.');
  const discoveryModes = [
    config.duckdns ? 'DuckDNS' : null,
    config.ntfy ? 'ntfy.sh' : null,
  ].filter(Boolean);
  console.log(discoveryModes.length
    ? `[bridge] the URL changes; the app finds the new one through ${discoveryModes.join(' + ')}.`
    : '[bridge] the URL changes every time the bridge restarts.');
  const rendezvousProxy = config.warp ? warp?.url : config.tunnelProxy || null;
  if (config.duckdns) {
    const publisher = startRendezvousPublisher({
      name: config.duckdns,
      pairingToken: config.token,
      duckdnsToken: config.duckdnsToken,
      tunnelUrl: tunnel.url,
      lan: lanUrls,
      proxy: rendezvousProxy,
    });
    rendezvous.push(publisher);
    console.log(`[bridge] stable name: ${publisher.host}`);
    console.log('[bridge] enter this name once in the app; it resolves the URL automatically.');
  }
  if (config.ntfy) {
    rendezvous.push(startNtfyPublisher({
      pairingToken: config.token,
      tunnelUrl: tunnel.url,
      lan: lanUrls,
      proxy: rendezvousProxy,
    }));
    console.log('[bridge] ntfy.sh is used automatically as a second discovery channel.');
  }
  console.log('');
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('\n[bridge] shutting down');
  stopTunnel();
  await app.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
