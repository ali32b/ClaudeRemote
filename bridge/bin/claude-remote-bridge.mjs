#!/usr/bin/env node
import path from 'node:path';
import { loadConfig, printUsage } from '../src/config.mjs';
import { acquireInstanceLock } from '../src/instance.mjs';
import { startServer } from '../src/server.mjs';
import {
  provisionQuickTunnelWithFallback,
  startQuickTunnel,
  waitForTunnelReady,
  watchTunnelHealth,
} from '../src/tunnel.mjs';
import { directEdgeReachable, startEdgeForwarder } from '../src/edge-proxy.mjs';
import { probeProxy, startAether, waitForProxy } from '../src/aether.mjs';
import {
  cleanupRecordedTunnel,
  isTunnlUrl,
  startSshTunnel,
  watchTunnelUrl,
} from '../src/ssh-tunnel.mjs';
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
let warpStarting = null;
let warpUsable = false;
let tunnelUsesWarp = null;
let rendezvous = [];
let stopping = false;

const TUNNEL_RESTART_DELAY_MS = 3_000;
const TUNNEL_RETRY_BASE_MS = 5_000;
const TUNNEL_RETRY_MAX_MS = 60_000;
const TUNNEL_RETRY_CAP_MS = 60 * 60_000;
const TUNNEL_READY_TIMEOUT_MS = 25_000;
const WARP_READY_TIMEOUT_MS = 35_000;
// A tunnel that came up and disappeared this quickly is not healthy: count it
// as a failure so its provider backs off instead of reconnecting in a tight loop.
const TUNNEL_SHORT_LIVED_MS = 15_000;
const PROVIDER_LABELS = { tunnl: 'tunnl.gg', cloudflare: 'Cloudflare quick tunnel' };
const providerFailures = new Map();
const providerCooldownUntil = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatDelay(ms) {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.max(1, Math.round(ms / 1000))}s`;
}

function stopWarp() {
  const current = warp;
  const starting = warpStarting;
  warp = null;
  warpStarting = null;
  warpUsable = false;
  tunnelUsesWarp = null;
  if (current) {
    try { current.close(); } catch {}
  }
  if (starting && starting !== current) {
    try { starting.close(); } catch {}
  }
}

// Start (or reuse) the Aether WARP sidecar, but only trust it once HTTPS
// through its proxy actually works. Aether opens its listener before it has a
// usable gateway, and on networks where WARP is blocked it may never get one.
async function ensureWarp() {
  if (warp && warpUsable) return warp;
  stopWarp();
  console.log('[bridge] starting WARP sidecar (Aether)…');
  const current = await startAether({ executable: config.aether, stateDir: config.stateDir });
  warpStarting = current;
  try {
    const usable = await waitForProxy(current.url, { child: current.child, timeoutMs: WARP_READY_TIMEOUT_MS });
    if (!usable) throw new Error('WARP sidecar is not carrying traffic');
    if (warpStarting !== current || stopping) throw new Error('WARP sidecar start was cancelled');
  } catch (err) {
    if (warpStarting === current) warpStarting = null;
    try { current.close(); } catch {}
    throw err;
  }
  warpStarting = null;
  warp = current;
  warpUsable = true;
  current.child.once('exit', (code) => {
    if (warp !== current) return;
    warp = null;
    warpUsable = false;
    if (stopping) return;
    console.log(`[bridge] WARP sidecar exited (code ${code})`);
    if (tunnelUsesWarp === current && tunnel) {
      console.log('[bridge] recycling the tunnel that was using WARP');
      try { tunnel.child.kill(); } catch {}
    }
  });
  return current;
}

// Decide how cloudflared should reach the Cloudflare edge:
//  - an explicit --tunnel-proxy always wins (the forwarder relays through it),
//  - with --warp, the edge is tried directly first and WARP is only started
//    when the edge is filtered (this network), so the common case is fast,
//  - otherwise go direct.
async function pickRoute() {
  if (config.tunnelProxy) return { kind: 'forwarder', proxy: config.tunnelProxy, warp: null };
  if (!config.warp) return { kind: 'direct' };

  if (warp && warpUsable) {
    if (await probeProxy(warp.url, 6_000)) {
      return { kind: 'forwarder', proxy: warp.url, warp };
    }
    console.log('[bridge] WARP proxy stopped answering; discarding it');
    stopWarp();
  }
  if (await directEdgeReachable()) {
    console.log('[bridge] tunnel edge is directly reachable; not using WARP');
    return { kind: 'direct' };
  }
  console.log('[bridge] tunnel edge is not directly reachable; using WARP');
  try {
    const current = await ensureWarp();
    return { kind: 'forwarder', proxy: current.url, warp: current };
  } catch (err) {
    console.log(`[bridge] WARP unavailable (${err.message}); trying the edge directly`);
    return { kind: 'direct', warpFailed: true };
  }
}

// Cloudflare's quick-tunnel API is rate-limited per source address (HTTP 429
// with Retry-After) and cloudflared itself ignores HTTP proxies. The bridge
// asks the API itself, through a local proxy (Karing, WARP, --outbound-proxy)
// when configured and directly otherwise, then hands cloudflared only the
// resulting token; cloudflared then only needs the edge route.
async function provisionTunnel() {
  const proxies = [];
  if (config.outboundProxy) proxies.push(config.outboundProxy);
  if (warp && warpUsable) proxies.push(warp.url);
  if (config.tunnelProxy) proxies.push(config.tunnelProxy);
  return provisionQuickTunnelWithFallback({ proxies, log: console, timeoutMs: 20_000 });
}

async function launchCloudflareTunnel(route, provisioned) {
  let localForwarder = null;
  let warpRef = null;
  try {
    let edgeAddress;
    if (route.kind === 'forwarder') {
      localForwarder = await startEdgeForwarder({ proxy: route.proxy });
      edgeAddress = `127.0.0.1:${localForwarder.port}`;
      warpRef = route.warp || null;
    }
    const started = await startQuickTunnel({
      port: config.port,
      executable: config.cloudflared,
      edgeAddress,
      provisioned,
    });
    const alive = () => started.child.exitCode === null && started.child.signalCode === null;
    const ready = await waitForTunnelReady(started.metricsUrl, {
      timeoutMs: TUNNEL_READY_TIMEOUT_MS,
      isAlive: alive,
    });
    if (!ready) {
      try { started.child.kill(); } catch {}
      throw new Error('cloudflared did not connect to the tunnel edge in time');
    }
    tunnel = started;
    forwarder = localForwarder;
    tunnelUsesWarp = warpRef;
    started.provider = 'cloudflare';
    return started;
  } catch (err) {
    try { localForwarder?.close(); } catch {}
    throw err;
  }
}

// Bring the Cloudflare tunnel up on whichever route works. A failed direct
// attempt with --warp escalates to WARP once, in case the TLS probe gave a
// false negative.
async function establishCloudflareTunnel() {
  const route = await pickRoute();
  const provisioned = await provisionTunnel();
  try {
    return await launchCloudflareTunnel(route, provisioned);
  } catch (err) {
    if (route.kind === 'direct' && config.warp && !route.warpFailed) {
      console.log(`[bridge] direct tunnel failed (${err.message}); trying WARP`);
      try {
        const current = await ensureWarp();
        return await launchCloudflareTunnel({ kind: 'forwarder', proxy: current.url, warp: current }, provisioned);
      } catch (warpErr) {
        console.log(`[bridge] WARP route failed too (${warpErr.message})`);
      }
    }
    throw err;
  }
}

// tunnl.gg: a free SSH reverse tunnel with no account and no VPN. It needs the
// OpenSSH client (bundled with Windows 10+), pins tunnl.gg's host key in the
// bridge's own state directory and never offers the user's personal SSH keys.
async function establishTunnlTunnel() {
  const tunnelDir = path.join(config.stateDir, 'tunnl');
  await cleanupRecordedTunnel(tunnelDir, { log: console });
  const started = await startSshTunnel({
    port: config.port,
    identity: config.tunnelIdentity,
    stateDir: tunnelDir,
    log: console,
  });
  if (!isTunnlUrl(started.url)) {
    started.close();
    throw new Error('tunnl.gg reported an unexpected tunnel URL');
  }
  tunnel = started;
  forwarder = null;
  tunnelUsesWarp = null;
  started.provider = 'tunnl';
  return started;
}

async function establishTunnel(provider) {
  if (provider === 'tunnl') return establishTunnlTunnel();
  return establishCloudflareTunnel();
}

// The phone finds the tunnel URL through these encrypted records. Publishers
// are created on the first working tunnel and reused across restarts, so a new
// URL is pushed out immediately (serialized, newest URL wins).
function ensureDiscovery(tunnelUrl) {
  if (rendezvous.length) {
    for (const publisher of rendezvous) publisher.publish(tunnelUrl);
    return;
  }
  // Prefer the dedicated outbound proxy, then a running WARP sidecar, then an
  // explicit tunnel proxy; requestWithFallback falls back to a direct request.
  const proxy = () => config.outboundProxy || (warpUsable && warp ? warp.url : null) || config.tunnelProxy || null;
  if (config.duckdns) {
    const publisher = startRendezvousPublisher({
      name: config.duckdns,
      pairingToken: config.token,
      duckdnsToken: config.duckdnsToken,
      tunnelUrl,
      lan: lanUrls,
      proxy,
    });
    rendezvous.push(publisher);
    console.log(`[bridge] stable name: ${publisher.host}`);
    console.log('[bridge] enter this name once in the app; it resolves the URL automatically.');
  }
  if (config.ntfy) {
    rendezvous.push(startNtfyPublisher({
      pairingToken: config.token,
      tunnelUrl,
      lan: lanUrls,
      proxy,
    }));
    console.log('[bridge] ntfy.sh is used automatically as a second discovery channel.');
  }
}

function waitForTunnelEnd(started) {
  return new Promise((resolve) => {
    let done = false;
    let stopWatch = () => {};
    let stopProbe = () => {};
    const finish = (reason) => {
      if (done) return;
      done = true;
      stopWatch();
      stopProbe();
      started.child.off?.('exit', onExit);
      resolve(reason);
    };
    const onExit = (code) => finish(`tunnel exited (code ${code})`);
    if (started.child.exitCode !== null || started.child.signalCode !== null) {
      finish(`tunnel exited (code ${started.child.exitCode})`);
      return;
    }
    started.child.once('exit', onExit);
    if (started.provider === 'tunnl') {
      // The SSH session can live on while the public URL stops reaching the
      // bridge; probe it end to end and recycle the tunnel when it goes dark.
      stopProbe = watchTunnelUrl(started.url, {
        onDead: () => {
          try { started.child.kill(); } catch {}
          finish('tunnel URL stopped answering');
        },
      });
    } else {
      // cloudflared can lose every edge connection without exiting: the hostname
      // disappears from DNS and the published URL is dead while the process sits
      // idle. Watch its readiness endpoint and recycle it when that happens.
      stopWatch = watchTunnelHealth({
        metricsUrl: started.metricsUrl,
        onUnhealthy: () => {
          try { started.child.kill(); } catch {}
          finish('tunnel lost its edge connection');
        },
      });
    }
  });
}

// One complete tunnel lifetime: up, published, then wait until it dies.
async function runTunnelOnce(provider) {
  const started = await establishTunnel(provider);
  if (stopping) {
    try { started.child.kill(); } catch {}
    throw new Error('shutting down');
  }
  console.log('');
  console.log(`[bridge] remote URL: ${started.url}`);
  console.log(`[bridge] tunnel provider: ${PROVIDER_LABELS[provider] || provider}`);
  if (config.pairRemote && app.pairing?.code) {
    console.log('[bridge] away from home, pair through the tunnel:');
    console.log(`  ${started.url}/pair?c=${app.pairing.code}`);
  }
  // The tray's pairing window reads this back over loopback to offer a ticket
  // that works from another network.
  app.setTunnelUrl(started.url);
  ensureDiscovery(started.url);

  const reason = await waitForTunnelEnd(started);

  app.setTunnelUrl(null);
  const dead = tunnel;
  tunnel = null;
  tunnelUsesWarp = null;
  try { forwarder?.close(); } catch {}
  forwarder = null;
  try { dead?.child.kill(); } catch {}
  return reason;
}

// Pick the first configured provider that is not in a cooldown. When all of
// them are, the caller sleeps until the earliest cooldown ends.
function pickProvider(now = Date.now()) {
  for (const provider of config.tunnelProviders) {
    if ((providerCooldownUntil.get(provider) ?? 0) <= now) return provider;
  }
  return null;
}

function earliestCooldown(now = Date.now()) {
  let soonest = null;
  for (const provider of config.tunnelProviders) {
    const until = providerCooldownUntil.get(provider) ?? 0;
    if (until > now && (soonest === null || until < soonest)) soonest = until;
  }
  return soonest ?? now + 5_000;
}

// Tunnel failures never stop the bridge: the LAN path keeps serving, and this
// loop keeps retrying in the background, honoring Cloudflare's Retry-After.
// Each provider has its own cooldown, so a rate-limited Cloudflare (or a dead
// tunnl.gg) hands over to the other provider immediately.
async function tunnelLoop() {
  for (;;) {
    if (stopping) return;
    const provider = pickProvider();
    if (!provider) {
      const waitMs = Math.max(1_000, earliestCooldown() - Date.now());
      await sleep(waitMs);
      continue;
    }
    const startedAt = Date.now();
    try {
      const reason = await runTunnelOnce(provider);
      if (stopping) return;
      const lived = Date.now() - startedAt;
      if (lived >= TUNNEL_SHORT_LIVED_MS) {
        providerFailures.delete(provider);
        providerCooldownUntil.delete(provider);
        console.log(`[bridge] ${reason}; restarting the tunnel in ${formatDelay(TUNNEL_RESTART_DELAY_MS)}`);
        await sleep(TUNNEL_RESTART_DELAY_MS);
        continue;
      }
      throw new Error(`${reason} after ${formatDelay(lived)}`);
    } catch (err) {
      if (stopping) return;
      const failures = (providerFailures.get(provider) ?? 0) + 1;
      providerFailures.set(provider, failures);
      const backoff = Math.min(
        TUNNEL_RETRY_MAX_MS,
        TUNNEL_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 4),
      );
      const hinted = Number(err.retryAfterMs);
      const cooldownMs = Number.isFinite(hinted) && hinted > 0
        ? Math.min(hinted + 1_000, TUNNEL_RETRY_CAP_MS)
        : backoff;
      providerCooldownUntil.set(provider, Date.now() + cooldownMs);
      const prefix = err.status === 429
        ? `${PROVIDER_LABELS[provider] || provider} is rate-limited`
        : `${PROVIDER_LABELS[provider] || provider} tunnel failed`;
      console.log(`[bridge] ${prefix}: ${err.message}; next try in ${formatDelay(cooldownMs)}`);
    }
  }
}

if (config.tunnel) {
  console.log(`[bridge] tunnel provider order: ${config.tunnelProviders.map((p) => PROVIDER_LABELS[p] || p).join(' then ')}`);
  console.log('[bridge] tunnel mode requires signed requests + AES-256-GCM; bearer auth is refused.');
  const discoveryModes = [
    config.duckdns ? 'DuckDNS' : null,
    config.ntfy ? 'ntfy.sh' : null,
  ].filter(Boolean);
  console.log(discoveryModes.length
    ? `[bridge] the URL changes; the app finds the new one through ${discoveryModes.join(' + ')}.`
    : '[bridge] the URL changes every time the bridge restarts.');
  void tunnelLoop().catch((err) => {
    console.error(`[bridge] tunnel supervisor stopped: ${err.message}`);
  });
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

function stopTunnel() {
  stopWarp();
  app.setTunnelUrl(null);
  for (const publisher of rendezvous) publisher.close();
  rendezvous = [];
  try { tunnel?.child.kill(); } catch {}
  try { forwarder?.close(); } catch {}
  tunnel = null;
  forwarder = null;
  tunnelUsesWarp = null;
}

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
