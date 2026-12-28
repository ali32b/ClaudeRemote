import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  duckDnsTokenFile,
  normalizeDuckDnsName,
  readDuckDnsToken,
} from './rendezvous.mjs';
import { normalizeProxyUrl } from './fcm.mjs';

const DEFAULT_STATE_DIR = path.join(os.homedir(), '.claude-remote');

export function parseArgs(argv) {
  const opts = { host: '127.0.0.1', port: 8787 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--host') opts.host = next();
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--name') opts.name = next();
    else if (a === '--lan') opts.host = '0.0.0.0';
    else if (a === '--pair-remote') opts.pairRemote = true;
    else if (a === '--token') opts.token = next();
    else if (a === '--claude-dir') opts.claudeDir = next();
    else if (a === '--codex-dir') opts.codexDir = next();
    else if (a === '--codex-bin') opts.codexBin = next();
    else if (a === '--opencode-url') opts.opencodeUrl = next();
    else if (a === '--opencode-service') opts.opencodeServiceFile = next();
    else if (a === '--state-dir') opts.stateDir = next();
    else if (a === '--tunnel') opts.tunnel = true;
    else if (a === '--tunnel-provider') opts.tunnelProvider = next();
    else if (a === '--tunnel-identity') opts.tunnelIdentity = next();
    else if (a === '--tunnel-proxy') opts.tunnelProxy = next();
    else if (a === '--outbound-proxy') opts.outboundProxy = next();
    else if (a === '--warp') opts.warp = true;
    else if (a === '--aether') opts.aether = next();
    else if (a === '--cloudflared') opts.cloudflared = next();
    else if (a === '--duckdns') opts.duckdns = next();
    else if (a === '--ntfy') opts.ntfy = true;
    else if (a === '--fcm') opts.fcm = next();
    else if (a === '--fcm-proxy') opts.fcmProxy = next();
    else if (a === '--no-push') opts.noPush = true;
    else if (a === '--require-signed') opts.requireSigned = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

/** Prefer an explicit path, then $CLOUDFLARED, then ~/bin, then $PATH. */
export function findCloudflared(explicit) {
  if (explicit) return explicit;
  if (process.env.CLOUDFLARED) return process.env.CLOUDFLARED;
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const local = path.join(os.homedir(), 'bin', name);
  return fs.existsSync(local) ? local : 'cloudflared';
}

export function printUsage() {
  console.log(`ClaudeRemote bridge

Usage: claude-remote-bridge [options]

  --port <n>         HTTP port (default 8787)
  --name <label>     this computer's name in the app (default: its hostname)
  --host <addr>      bind address (default 127.0.0.1, localhost only)
  --lan              shorthand for --host 0.0.0.0 (exposes to your LAN)
  --pair-remote      allow QR pairing through the tunnel (the edge can see the
                     one-time code; pair at home instead unless you must)
  --token <value>    bearer token (default: stored in ~/.claude-remote/token)
  --claude-dir <p>   Claude data directory (default $CLAUDE_CONFIG_DIR or ~/.claude)
  --codex-dir <p>    Codex data directory (default $CODEX_HOME or ~/.codex)
  --codex-bin <p>    Codex engine executable (default: bundled with the Codex
                     app, then PATH; also $CODEX_BIN)
  --opencode-url <u> OpenCode service URL (default: found automatically on
                     this computer)
  --opencode-service <p>  OpenCode service.json (default ~/.config/opencode/service.json)
  --state-dir <p>    where the bridge keeps its token (default ~/.claude-remote)
  --tunnel           start a public tunnel and print its URL: tunnl.gg over SSH
                     first (free, no account, no VPN), Cloudflare quick tunnel
                     as the fallback
  --tunnel-provider <auto|tunnl|cloudflare>  which tunnel service to use
                     (default auto: tunnl.gg, then Cloudflare)
  --tunnel-identity <p>  SSH key registered with a free tunnl.gg account for a
                     stable URL (uses stable@proxy.tunnl.gg; optional)
  --tunnel-proxy <p> HTTP CONNECT proxy for the Cloudflare tunnel edge (host:port or URL)
  --outbound-proxy <p> HTTP CONNECT proxy for tunnel provisioning and discovery
                     updates (DuckDNS/ntfy) when direct access fails
  --warp             use the Aether WARP sidecar when the tunnel edge is not
                     directly reachable (direct edge is tried first)
  --aether <p>       Aether executable (default: $AETHER_BIN, AliVPN's sidecar, PATH)
  --cloudflared <p>  cloudflared executable (default: $CLOUDFLARED, ~/bin, PATH)
  --duckdns <name>   publish the tunnel URL at <name>.duckdns.org (needs --tunnel)
  --ntfy             publish the tunnel URL to ntfy.sh (needs --tunnel, no account)
  --fcm <path>       Firebase service-account JSON for instant push
                     (default ~/.claude-remote/fcm-service-account.json)
  --fcm-proxy <p>    HTTP CONNECT proxy for reaching Google (host:port or URL),
                     for networks where Google is blocked
  --no-push          never send push, even if a service account exists
  --require-signed   reject plain bearer auth; require the encrypted transport

Pairing is one scan: on startup the bridge prints a QR code that pairs the
app in one tap (any camera app). The code is single-network friendly, expires
after 30 minutes, and never contains the pairing token.

With --duckdns, save your DuckDNS account token in
~/.claude-remote/duckdns-token (or set DUCKDNS_TOKEN). The published TXT
record is encrypted with the pairing token, so only the app can read it.
With --ntfy, the topic is derived from the pairing token; the message is
encrypted the same way. Both flags may be used together, and the app tries
them automatically. The sealed record also lists the bridge's LAN addresses,
so the app stays on the local network when it can and falls back to the
tunnel when it can't.

Instant push needs a free Firebase project: save its service-account key in
~/.claude-remote/fcm-service-account.json and the bridge sends one sealed
data message whenever a session goes busy → idle. The phone then does no
background polling at all. The tray's dashboard attaches both that key and
the project's google-services.json (~/.claude-remote/google-services.json);
the bridge hands the app config to a paired phone, which configures Firebase
by itself. Delete the key file (or pass --no-push) to turn sending off.

The bridge is read-only until you POST a message; it never writes to Claude's
configuration and never starts or stops sessions.`);
}

export function loadConfig(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    printUsage();
    process.exit(0);
  }
  const claudeDir = args.claudeDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const codexDir = args.codexDir || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const codexBin = args.codexBin || process.env.CODEX_BIN || null;
  const stateDir = args.stateDir || DEFAULT_STATE_DIR;

  let token = args.token || process.env.BRIDGE_TOKEN || null;
  let tokenCreated = false;
  let tokenFile = null;
  if (!token) {
    tokenFile = path.join(stateDir, 'token');
    try {
      token = fs.readFileSync(tokenFile, 'utf8').trim() || null;
    } catch {
      token = null;
    }
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
      tokenCreated = true;
    }
  }

  const tunnel = Boolean(args.tunnel);
  const tunnelProvider = String(args.tunnelProvider || process.env.TUNNEL_PROVIDER || 'auto').toLowerCase();
  const TUNNEL_PROVIDERS = {
    auto: ['tunnl', 'cloudflare'],
    tunnl: ['tunnl'],
    cloudflare: ['cloudflare'],
  };
  if (!Object.hasOwn(TUNNEL_PROVIDERS, tunnelProvider)) {
    throw new Error(`invalid --tunnel-provider: ${tunnelProvider} (use auto, tunnl or cloudflare)`);
  }
  if (args.tunnelProvider && !tunnel) {
    throw new Error('--tunnel-provider only applies together with --tunnel');
  }
  const tunnelProviders = TUNNEL_PROVIDERS[tunnelProvider];
  let tunnelIdentity = args.tunnelIdentity || process.env.TUNNL_IDENTITY || null;
  if (tunnelIdentity) {
    if (!tunnel) throw new Error('--tunnel-identity only applies together with --tunnel');
    tunnelIdentity = path.resolve(tunnelIdentity);
    if (!fs.existsSync(tunnelIdentity)) {
      throw new Error(`--tunnel-identity file not found: ${tunnelIdentity}`);
    }
  }
  const tunnelProxy = args.tunnelProxy || process.env.TUNNEL_PROXY || null;
  const outboundProxy = args.outboundProxy || process.env.OUTBOUND_PROXY || null;
  if (outboundProxy) {
    try {
      new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(outboundProxy) ? outboundProxy : `http://${outboundProxy}`);
    } catch {
      throw new Error(`invalid --outbound-proxy: ${outboundProxy}`);
    }
  }
  const warp = Boolean(args.warp || args.aether || process.env.CR_WARP === '1');
  if (!tunnel && (tunnelProxy || warp)) {
    throw new Error('--tunnel-proxy and --warp only apply together with --tunnel');
  }
  if (tunnelProxy && warp) {
    throw new Error('use either --tunnel-proxy or --warp, not both');
  }

  const duckdns = args.duckdns ? normalizeDuckDnsName(args.duckdns) : null;
  if (duckdns && !tunnel) {
    throw new Error('--duckdns only applies together with --tunnel');
  }
  let duckdnsToken = null;
  if (duckdns) {
    duckdnsToken = readDuckDnsToken(stateDir);
    if (!duckdnsToken) {
      throw new Error(`DuckDNS token not found; save it to ${duckDnsTokenFile(stateDir)} or set DUCKDNS_TOKEN`);
    }
  }
  const ntfy = !!args.ntfy;
  if (ntfy && !tunnel) {
    throw new Error('--ntfy only applies together with --tunnel');
  }

  // Instant push is opt-in by dropping a Firebase service-account key into the
  // state directory; it is a secret and never lives in the repository. A
  // missing default file simply means push stays off.
  const defaultFcm = path.join(stateDir, 'fcm-service-account.json');
  const fcmExplicit = args.fcm || process.env.FCM_SERVICE_ACCOUNT || null;
  if (fcmExplicit && !fs.existsSync(fcmExplicit)) {
    throw new Error(`FCM service account not found: ${fcmExplicit}`);
  }
  const fcmServiceAccount = args.noPush
    ? null
    : fcmExplicit || (fs.existsSync(defaultFcm) ? defaultFcm : null);

  // The phone needs the same Firebase project's client config
  // (google-services.json). The bridge keeps the copy the tray attached and
  // hands it to a paired phone over the sealed channel, so push is set up in
  // one place — this computer — and every phone follows on its next connect.
  const googleServices = path.join(stateDir, 'google-services.json');

  // Only FCM traffic uses this proxy; the rest of the bridge is unaffected.
  const fcmProxy = args.fcmProxy || process.env.FCM_PROXY || null;
  if (fcmProxy) {
    try {
      new URL(normalizeProxyUrl(fcmProxy));
    } catch {
      throw new Error(`invalid --fcm-proxy: ${fcmProxy}`);
    }
  }

  return {
    host: args.host,
    port: args.port || 8787,
    name: String(args.name || os.hostname() || 'this computer').trim().slice(0, 64),
    pairRemote: Boolean(args.pairRemote),
    claudeDir,
    // Codex Desktop keeps its threads as rollout JSONL under <codex>/sessions.
    // A missing directory simply contributes no Codex sessions.
    codexDir,
    // The Codex desktop app bundles its engine under WindowsApps, which is not
    // on the normal PATH. Null means resolve it automatically at startup.
    codexBin,
    // OpenCode's own local service, when this computer runs one. Absent, the
    // bridge is exactly the Claude-only bridge it was before.
    opencodeUrl: args.opencodeUrl || process.env.OPENCODE_URL || null,
    opencodeServiceFile: args.opencodeServiceFile || null,
    stateDir,
    token,
    tokenFile,
    tokenCreated,
    tunnel,
    tunnelProvider,
    tunnelProviders,
    tunnelIdentity,
    tunnelProxy,
    outboundProxy,
    warp,
    duckdns,
    duckdnsToken,
    ntfy,
    fcmServiceAccount,
    googleServices,
    fcmProxy,
    pushDisabled: Boolean(args.noPush),
    aether: args.aether || null,
    cloudflared: findCloudflared(args.cloudflared),
    // A public tunnel must never accept plaintext bearer credentials.
    requireSigned: Boolean(tunnel || args.requireSigned),
  };
}
