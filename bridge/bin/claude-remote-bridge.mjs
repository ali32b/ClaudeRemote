#!/usr/bin/env node
import { loadConfig, printUsage } from '../src/config.mjs';
import { acquireInstanceLock } from '../src/instance.mjs';
import { startServer } from '../src/server.mjs';
import { startQuickTunnel, watchTunnelHealth } from '../src/tunnel.mjs';
import { startEdgeForwarder } from '../src/edge-proxy.mjs';
import { startAether } from '../src/aether.mjs';
import { localHttpUrls, startNtfyPublisher, startRendezvousPublisher } from '../src/rendezvous.mjs';
import { listSessions } from '../src/sessions.mjs';
import { terminalQr } from '../src/qr.mjs';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`error: ${err.message}`);
  printUsage();
  process.exit(2);
}

// One bridge per state directory, however it was started: a hand-run copy, a
// sign-in task, the launcher. A duplicate leaves quietly instead of competing
// for the port, the DuckDNS record and push. A crash leaves the pid behind;
// the next start sees it is gone and takes over.
const releaseLock = acquireInstanceLock(config.stateDir);
if (!releaseLock) {
  console.log(`[bridge] another bridge is already running for ${config.stateDir} - leaving it alone.`);
  process.exit(0);
}
process.on('exit', releaseLock);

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
  if (process.stdout.isTTY) {
    // Interactive start: show the token once so it can be typed into the
    // app's manual pairing screen.
    console.log('[bridge] pairing token created (stored in ' + config.tokenFile + '):');
    console.log('  ' + config.token);
  } else {
    // Autostart redirects this output into a log file; keep the secret out
    // of it and point at the token file, which is the user's own.
    console.log('[bridge] pairing token created in ' + config.tokenFile);
  }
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
let tunnelEdgeAddress = null;
let stopTunnelWatch = null;
let stopping = false;

const TUNNEL_RETRY_MS = 5_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stopTunnel() {
  stopTunnelWatch?.();
  stopTunnelWatch = null;
  app.setTunnelUrl(null);
  for (const publisher of rendezvous) publisher.close();
  rendezvous = [];
  tunnel?.child.kill();
  forwarder?.close();
  warp?.close();
  tunnel = null;
  forwarder = null;
  warp = null;
}

// cloudflared can fail right after start (a dropped edge connection, WARP
// re-validating): retry a few times before giving up.
async function startTunnel() {
  const attempts = 5;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await startQuickTunnel({
        port: config.port,
        executable: config.cloudflared,
        edgeAddress: tunnelEdgeAddress ?? undefined,
      });
    } catch (err) {
      if (attempt >= attempts) throw err;
      console.log(`[bridge] tunnel attempt ${attempt} failed: ${err.message}; retrying in ${TUNNEL_RETRY_MS / 1000}s`);
      await sleep(TUNNEL_RETRY_MS);
    }
  }
}

// A tunnel that dies later (edge reset, WARP reconnect) is brought back on a
// new URL, and discovery is told about it. The LAN path keeps working
// throughout, so the phone never loses the bridge for long.
function watchTunnel() {
  const current = tunnel;
  if (!current) return;
  current.child.once('exit', (code) => {
    if (stopping) return;
    stopTunnelWatch?.();
    stopTunnelWatch = null;
    console.log(`[bridge] tunnel exited (code ${code}); restarting in ${TUNNEL_RETRY_MS / 1000}s`);
    app.setTunnelUrl(null);
    void restartTunnel();
  });
  // cloudflared can lose every edge connection without exiting: the hostname
  // disappears from DNS and the published URL is dead while the process sits
  // idle. Watch its readiness endpoint and recycle it when that happens.
  stopTunnelWatch?.();
  stopTunnelWatch = watchTunnelHealth({
    metricsUrl: current.metricsUrl,
    onUnhealthy: () => {
      console.log('[bridge] tunnel lost its edge connection; restarting it');
      app.setTunnelUrl(null);
      try {
        current.child.kill();
      } catch {}
    },
  });
}

async function restartTunnel() {
  for (;;) {
    await sleep(TUNNEL_RETRY_MS);
    if (stopping) return;
    try {
      tunnel = await startTunnel();
    } catch (err) {
      console.log(`[bridge] tunnel restart failed: ${err.message}`);
      continue;
    }
    console.log(`[bridge] remote URL: ${tunnel.url}`);
    app.setTunnelUrl(tunnel.url);
    watchTunnel();
    for (const publisher of rendezvous) publisher.publish(tunnel.url);
    return;
  }
}

if (config.tunnel) {
  try {
    let proxy = config.tunnelProxy;
    if (config.warp) {
      console.log('[bridge] starting WARP sidecar (Aether)…');
      warp = await startAether({ executable: config.aether, stateDir: config.stateDir });
      proxy = warp.url;
    }
    if (proxy) {
      forwarder = await startEdgeForwarder({ proxy });
      tunnelEdgeAddress = `127.0.0.1:${forwarder.port}`;
      console.log('[bridge] tunnel edge will be reached through ' + proxy);
    }
    console.log('[bridge] starting Cloudflare quick tunnel…');
    tunnel = await startTunnel();
  } catch (err) {
    console.error(`[bridge] tunnel failed: ${err.message}`);
    stopTunnel();
    await app.close();
    process.exit(1);
  }
  // The tray's pairing window reads this back over loopback to offer a
  // ticket that works from another network.
  app.setTunnelUrl(tunnel.url);
  watchTunnel();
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

// One scan is the whole setup. The QR carries a short-lived ticket, never the
// pairing token; the app exchanges it at /pair/redeem and stores the token
// itself. LAN is preferred so pairing works with no internet at all.
function printPairing() {
  const code = app.pairing.code;
  const lan = exposesLan ? localHttpUrls(config.port) : [];
  const tunnelUrl = tunnel?.url ?? null;
  const base = lan[0] || tunnelUrl || `http://127.0.0.1:${config.port}`;
  const link = `${base}/pair?c=${code}`;
  console.log('');
  console.log(`[bridge] this computer: ${app.pairing.name}`);
  console.log('[bridge] pair a phone — open this link there, or scan it in any camera app:');
  const qr = terminalQr(link);
  if (qr) console.log(qr);
  console.log(`  ${link}`);
  // Tunnel pairing only works when it was opted into; without the flag the
  // route answers 403, so do not print a link that leads nowhere.
  if (tunnelUrl && base !== tunnelUrl && config.pairRemote) {
    console.log('[bridge] away from home, pair through the tunnel:');
    console.log(`  ${tunnelUrl}/pair?c=${code}`);
  }
  console.log('[bridge] the code expires in 30 minutes or after 5 phones; restart for a fresh one.');
  console.log('');
}

printPairing();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('\n[bridge] shutting down');
  stopTunnel();
  await app.close();
  releaseLock();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
