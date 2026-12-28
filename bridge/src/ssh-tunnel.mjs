import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * SSH reverse tunnel through tunnl.gg: a free HTTPS front door that needs no
 * account, no VPN and no Cloudflare edge — just the OpenSSH client that ships
 * with Windows 10+. The bridge asks the server for a random HTTPS URL, forwards
 * remote port 80 to the local bridge and parses the URL from the server's JSON
 * output (`output=json`). Free tunnels allow 5 GB/day, two hours idle and 24
 * hours per connection; the bridge reconnects automatically and publishes the
 * new URL through ntfy/DuckDNS.
 *
 * `stable@proxy.tunnl.gg` with an SSH key registered to a free account keeps
 * the same URL across reconnects, so discovery is only a convenience there.
 *
 * The host key is pinned to the value published in tunnl.gg's documentation,
 * and the bridge uses its own known_hosts and empty ssh config so the user's
 * ~/.ssh files are never touched or offered to the service.
 */

export const TUNNL_HOST = 'proxy.tunnl.gg';
export const TUNNL_HOST_KEY =
  'proxy.tunnl.gg ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN3HFkIcqgWI6Sa1E31KiUbcfcrX/5MZl4LnaQnUYL8K';

const TUNNL_URL_RE = /https:\/\/([a-z0-9][a-z0-9-]*)\.tunnl\.gg/gi;
const RESERVED_LABELS = new Set([
  'www', 'tunnl', 'dashboard', 'docs', 'pricing', 'api', 'status', 'admin',
  'blog', 'pro', 'guides', 'terms', 'privacy', 'abuse', 'request-inspector',
  'inspector', 'login', 'app',
]);

export function isTunnlUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:') return false;
    const label = url.hostname.split('.')[0].toLowerCase();
    return /^[a-z0-9][a-z0-9-]*\.tunnl\.gg$/i.test(url.hostname) && !RESERVED_LABELS.has(label);
  } catch {
    return false;
  }
}

/** Prefer an explicit path, then $SSH_BIN, then Windows' bundled OpenSSH. */
export function findSsh(explicit) {
  if (explicit) return explicit;
  if (process.env.SSH_BIN) return process.env.SSH_BIN;
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows';
    const candidates = [
      path.join(root, 'System32', 'OpenSSH', 'ssh.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'OpenSSH', 'ssh.exe'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'ssh';
}

/**
 * Write the bridge-owned known_hosts (with the pinned tunnl.gg key) and an
 * empty ssh config (so ~/.ssh/config options such as ProxyCommand never leak
 * into the tunnel). Returns their paths.
 */
export function prepareTunnlSshFiles(stateDir) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const knownHostsFile = path.join(stateDir, 'ssh-known_hosts');
  const configFile = path.join(stateDir, 'ssh-empty-config');
  let existing = '';
  try {
    existing = fs.readFileSync(knownHostsFile, 'utf8');
  } catch {
    existing = '';
  }
  const keep = existing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line.split(/\s+/)[0] !== TUNNL_HOST);
  keep.push(TUNNL_HOST_KEY);
  fs.writeFileSync(knownHostsFile, `${keep.join('\n')}\n`, { mode: 0o600 });
  if (!fs.existsSync(configFile)) fs.writeFileSync(configFile, '', { mode: 0o600 });
  return { knownHostsFile, configFile };
}

function optionValue(value) {
  return /\s/.test(value) ? `"${value}"` : value;
}

/** The OpenSSH command line for a tunnl.gg reverse tunnel. */
export function tunnlSshArgs({
  port,
  host = TUNNL_HOST,
  identity = null,
  knownHostsFile,
  configFile = null,
}) {
  const args = [];
  if (configFile) args.push('-F', configFile);
  args.push(
    '-n', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${optionValue(knownHostsFile)}`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'LogLevel=ERROR',
  );
  if (identity) {
    args.push('-i', identity, '-o', 'IdentitiesOnly=yes', '-o', 'PubkeyAuthentication=yes');
  } else {
    // Anonymous tunnels need no key; never offer the user's personal SSH keys
    // to a third-party service.
    args.push('-o', 'PubkeyAuthentication=no');
  }
  args.push('-R', `80:127.0.0.1:${port}`);
  args.push(identity ? `stable@${host}` : host);
  args.push('output=json');
  return args;
}

/**
 * Find the tunnel URL in tunnl.gg's output. With `output=json` the server
 * prints {"event":"tunnel","url":"https://…","idle_timeout_seconds":…, …}.
 */
export function parseTunnlOutput(text) {
  const raw = String(text);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const message = JSON.parse(trimmed);
      if (message?.event === 'tunnel' && isTunnlUrl(message.url)) {
        return { url: String(message.url).replace(/\/+$/, ''), info: message };
      }
    } catch {
      // Request log lines or partial output; keep scanning.
    }
  }
  for (const match of raw.matchAll(TUNNL_URL_RE)) {
    if (isTunnlUrl(match[0])) return { url: match[0], info: null };
  }
  return null;
}

/**
 * Check that the public tunnel URL actually reaches the bridge (the SSH
 * connection can stay up while the front door stops forwarding). The bridge's
 * unauthenticated /api/health answers with its service name.
 */
export async function probePublicBridge(url, { timeoutMs = 10_000 } = {}) {
  try {
    const res = await fetch(`${String(url).replace(/\/+$/, '')}/api/health`, {
      headers: { 'user-agent': 'claude-remote-bridge' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      try { await res.arrayBuffer(); } catch {}
      return false;
    }
    const data = await res.json();
    return data?.ok === true && data?.service === 'claude-remote-bridge';
  } catch {
    return false;
  }
}

/**
 * End-to-end health watch for a tunnel URL: after `maxFailures` consecutive
 * failed probes, `onDead` runs once and the watch stops. Returns a stop
 * function. The first probe is delayed by `intervalMs` so a freshly created
 * tunnel is not probed while its route is still settling.
 */
export function watchTunnelUrl(url, {
  onDead,
  intervalMs = 90_000,
  maxFailures = 2,
  probe = null,
  log = console,
} = {}) {
  const check = probe || (() => probePublicBridge(url));
  let stopped = false;
  let timer = null;
  let failures = 0;
  const tick = async () => {
    if (stopped) return;
    const ok = await check();
    if (stopped) return;
    if (ok) {
      failures = 0;
    } else {
      failures += 1;
      if (failures >= maxFailures) {
        stopped = true;
        log?.warn?.(`[bridge] public tunnel URL stopped answering (${failures} failed probes); restarting it`);
        try { onDead?.(); } catch {}
        return;
      }
    }
    timer = setTimeout(tick, intervalMs);
    timer.unref?.();
  };
  timer = setTimeout(tick, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

/** Where the running SSH tunnel records its process id. */
export function tunnelPidFile(stateDir) {
  return path.join(stateDir, 'ssh.pid');
}

function removePidFile(file, pid) {
  try {
    if (Number(fs.readFileSync(file, 'utf8').trim()) !== pid) return;
    fs.unlinkSync(file);
  } catch {}
}

async function processCommandLine(pid) {
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`,
    ], { timeout: 8_000, windowsHide: true });
    return String(stdout || '');
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], { timeout: 5_000 });
    return String(stdout || '');
  } catch {
    return '';
  }
}

/**
 * A tray restart kills the bridge process on Windows, which can leave its
 * ssh.exe child behind (the firewall-friendly tunnel keeps forwarding to the
 * new bridge on the same port). Before starting a new tunnel, stop the one a
 * previous bridge recorded — but only after verifying the process is still our
 * ssh tunnel, so a recycled pid can never kill an unrelated program.
 */
export async function cleanupRecordedTunnel(stateDir, { log = console } = {}) {
  const file = tunnelPidFile(stateDir);
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(file, 'utf8').trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    try { fs.unlinkSync(file); } catch {}
    return false;
  }
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch (err) {
    alive = err?.code === 'EPERM';
  }
  if (!alive) {
    try { fs.unlinkSync(file); } catch {}
    return false;
  }
  let command = '';
  try {
    command = await processCommandLine(pid);
  } catch {
    command = '';
  }
  const ours = command.includes(TUNNL_HOST)
    && command.includes('output=json')
    && command.includes('ssh');
  if (ours) {
    try {
      process.kill(pid);
      log?.log?.(`[bridge] stopped a leftover tunnl.gg ssh tunnel (pid ${pid})`);
    } catch {}
  }
  try { fs.unlinkSync(file); } catch {}
  return ours;
}

/**
 * Start the SSH reverse tunnel. Resolves with { url, child, info, close() }
 * once tunnl.gg reports the public URL; the caller owns the process. The child
 * exiting later means the tunnel closed (idle timeout, 24h limit, network
 * drop) and the caller reconnects to get a fresh URL.
 */
export async function startSshTunnel({
  port,
  executable = null,
  identity = null,
  stateDir,
  log = console,
  timeoutMs = 25_000,
}) {
  const exe = findSsh(executable);
  const { knownHostsFile, configFile } = prepareTunnlSshFiles(stateDir);
  const args = tunnlSshArgs({ port, identity, knownHostsFile, configFile });

  let child;
  try {
    child = spawn(exe, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    throw new Error(`cannot run ${exe}: ${err.message}`);
  }

  const pidFile = tunnelPidFile(stateDir);
  if (child.pid) {
    try { fs.writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 }); } catch {}
  }
  child.once('exit', () => {
    if (child.pid) removePidFile(pidFile, child.pid);
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderrTail = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      const last = stderrTail.trim().split(/\r?\n/).filter(Boolean).pop();
      reject(new Error(
        `ssh tunnel did not report a URL within ${Math.round(timeoutMs / 1000)}s${last ? `: ${last}` : ''}`,
      ));
    }, timeoutMs);
    timer.unref?.();

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      stdout += chunk.toString();
      if (stdout.length > 64_000) stdout = stdout.slice(-32_000);
      const parsed = parseTunnlOutput(stdout);
      if (!parsed) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.removeAllListeners('data');
      child.stdout.resume();
      resolve({
        url: parsed.url,
        child,
        info: parsed.info,
        close() {
          try { child.kill(); } catch {}
        },
      });
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (!text) return;
      stderrTail = `${stderrTail}\n${text}`.slice(-1500);
      // LogLevel=ERROR keeps this quiet except for real connection errors.
      if (!settled) {
        log?.log?.(`[bridge] ssh: ${text.split(/\r?\n/).filter(Boolean).map((line) => line.trim()).join(' | ')}`);
      }
    });

    child.once('error', (err) => fail(new Error(`cannot run ${exe}: ${err.message}`)));
    child.once('exit', (code) => {
      if (settled) return;
      const last = stderrTail.trim().split(/\r?\n/).filter(Boolean).pop();
      fail(new Error(`ssh tunnel exited with code ${code}${last ? `: ${last}` : ''}`));
    });
  });
}
