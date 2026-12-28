import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { requestViaProxy } from './http-proxy.mjs';

/**
 * Aether is a small open-source WARP/MASQUE sidecar. It matters on networks
 * that drop the Cloudflare tunnel edge (TCP 7844): WARP's HTTP/2 transport with
 * ClientHello fragmentation gets through, and Aether exposes it as a local
 * HTTP CONNECT proxy for the edge forwarder. This module only starts and stops
 * the binary; it never modifies another app's configuration.
 */

const AETHER_CONFIG_FILES = [
  'config-masque.toml',
  'config-masque-lastconn.toml',
  'config-wg.toml',
  'config-wg-lastconn.toml',
];

export function findAether(explicit) {
  if (explicit) return explicit;
  if (process.env.AETHER_BIN) return process.env.AETHER_BIN;
  const name = process.platform === 'win32' ? 'aether.exe' : 'aether';
  const candidates = [];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    // AliVPN Desktop ships Aether next to its own WARP configs.
    candidates.push(path.join(process.env.LOCALAPPDATA, 'AliVpnDesktop', 'aether', name));
  }
  candidates.push(path.join(os.homedir(), 'bin', name));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function listenOnFreePorts(count) {
  return new Promise((resolve, reject) => {
    const servers = [];
    const ports = [];
    const next = () => {
      const server = net.createServer();
      server.once('error', (err) => {
        for (const s of servers) s.close();
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        ports.push(server.address().port);
        servers.push(server);
        if (ports.length < count) next();
        else Promise.all(servers.map((s) => new Promise((done) => s.close(done)))).then(() => resolve(ports));
      });
    };
    next();
  });
}

function waitForPort(port, child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    const attempt = () => {
      if (settled) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        settled = true;
        reject(new Error(`Aether exited before its proxy was ready (code ${child.exitCode})`));
        return;
      }
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.setTimeout(1000);
      socket.once('connect', () => {
        settled = true;
        socket.destroy();
        resolve();
      });
      socket.once('timeout', () => socket.destroy());
      socket.once('error', () => socket.destroy());
      socket.once('close', () => {
        if (settled) return;
        if (Date.now() >= deadline) {
          settled = true;
          reject(new Error(`Aether proxy did not start within ${Math.round(timeoutMs / 1000)}s`));
        } else {
          setTimeout(attempt, 250);
        }
      });
    };
    attempt();
  });
}

/**
 * Aether keeps its WARP identity and cached gateways in its work directory.
 * The bridge must own that directory: pointing Aether at AliVPN Desktop's
 * folder makes Aether fail with "Access is denied" while AliVPN uses it. The
 * first time the bridge-owned folder is empty it is seeded with a copy of an
 * existing config (the bridge's own legacy `~/bin` first, then the binary's
 * folder), so no new WARP registration is needed on filtered networks.
 */
export function seedAetherConfig({ exe = null, stateDir, log = console, donorDirs = null }) {
  const workDir = path.join(stateDir, 'aether');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });

  const donors = [];
  const addDonor = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (resolved === path.resolve(workDir)) return;
    if (!donors.includes(resolved)) donors.push(resolved);
  };
  if (donorDirs) {
    for (const dir of donorDirs) addDonor(dir);
  } else {
    addDonor(path.join(os.homedir(), 'bin'));
    if (exe && (exe.includes('/') || exe.includes('\\'))) {
      addDonor(path.dirname(path.resolve(exe)));
    }
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
      addDonor(path.join(process.env.LOCALAPPDATA, 'AliVpnDesktop', 'aether'));
    }
  }

  let copied = 0;
  let fromDir = null;
  for (const name of AETHER_CONFIG_FILES) {
    const target = path.join(workDir, name);
    if (fs.existsSync(target)) continue;
    for (const dir of donors) {
      const source = path.join(dir, name);
      try {
        if (!fs.existsSync(source)) continue;
        fs.copyFileSync(source, target);
        try { fs.chmodSync(target, 0o600); } catch {}
        copied += 1;
        fromDir = dir;
        break;
      } catch {
        // Keep looking in the next donor.
      }
    }
  }
  if (copied > 0) log.log(`[bridge] seeded WARP config from ${fromDir} into ${workDir}`);
  return { workDir, copied };
}

/**
 * Start Aether with a local SOCKS5 + HTTP proxy. Resolves with { url, child }
 * once the HTTP proxy accepts connections; `url` is a proxy URL for the edge
 * forwarder. Accepting connections only means Aether has opened its listener;
 * use waitForProxy() to know that WARP actually carries traffic.
 */
export async function startAether({ executable, stateDir, log = console, timeoutMs = 45_000 }) {
  const exe = findAether(executable);
  if (exe === 'aether' || exe === 'aether.exe') {
    log.warn('[bridge] Aether binary not found; set AETHER_BIN or pass --aether <path>');
  }
  const { workDir } = seedAetherConfig({ exe, stateDir, log });

  const [socksPort, httpPort] = await listenOnFreePorts(2);
  const env = {
    ...process.env,
    HOME: workDir,
    TMPDIR: workDir,
    AETHER_CONFIG: path.join(workDir, 'config.toml'),
    AETHER_MASQUE_CONFIG: path.join(workDir, 'config-masque.toml'),
    AETHER_WG_CONFIG: path.join(workDir, 'config-wg.toml'),
  };
  // These flags are the combination that survives networks which reset
  // ClientHellos whose SNI ends in cloudflareclient.com: MASQUE over HTTP/2
  // with the hello split into fragments.
  const args = [
    '--masque', '--turbo', '-4',
    '--bind', `127.0.0.1:${socksPort}`,
    '--http-proxy', `127.0.0.1:${httpPort}`,
    '--quick-reconnect', '--h2', '--fragment',
  ];

  let child;
  try {
    child = spawn(exe, args, {
      cwd: workDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    throw err;
  }

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString().trimEnd();
    if (text) log.log(text.split('\n').map((line) => `[aether] ${line}`).join('\n'));
  });
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString().trimEnd();
    if (text) log.error(text.split('\n').map((line) => `[aether] ${line}`).join('\n'));
  });

  try {
    await new Promise((resolve, reject) => {
      child.once('error', (err) => reject(new Error(`cannot run ${exe}: ${err.message}`)));
      waitForPort(httpPort, child, timeoutMs).then(resolve, reject);
    });
  } catch (err) {
    child.kill();
    throw new Error(`${err.message}. Is ${exe} a working Aether binary?`);
  }

  log.log(`[bridge] WARP sidecar ready: http proxy 127.0.0.1:${httpPort}, socks 127.0.0.1:${socksPort}`);
  return {
    url: `http://127.0.0.1:${httpPort}`,
    socksUrl: `socks5://127.0.0.1:${socksPort}`,
    child,
    close() {
      child.kill();
    },
  };
}

/** True when HTTPS through the proxy answers; proves WARP carries data. */
export async function probeProxy(proxyUrl, timeoutMs = 8_000) {
  try {
    const res = await requestViaProxy(proxyUrl, 'https://www.cloudflare.com/cdn-cgi/trace', { timeoutMs });
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * Wait for the Aether proxy to carry real traffic, not just accept sockets.
 * Returns false early if the sidecar process exits.
 */
export async function waitForProxy(proxyUrl, {
  child = null,
  timeoutMs = 50_000,
  intervalMs = 1_000,
  probe = probeProxy,
} = {}) {
  const alive = () => !child || (child.exitCode === null && child.signalCode === null);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!alive()) return false;
    if (await probe(proxyUrl)) return true;
    if (!alive()) return false;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
