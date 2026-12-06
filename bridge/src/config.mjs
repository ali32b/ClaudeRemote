import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_STATE_DIR = path.join(os.homedir(), '.claude-remote');

export function parseArgs(argv) {
  const opts = { host: '127.0.0.1', port: 8787 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--host') opts.host = next();
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--lan') opts.host = '0.0.0.0';
    else if (a === '--token') opts.token = next();
    else if (a === '--claude-dir') opts.claudeDir = next();
    else if (a === '--state-dir') opts.stateDir = next();
    else if (a === '--tunnel') opts.tunnel = true;
    else if (a === '--tunnel-proxy') opts.tunnelProxy = next();
    else if (a === '--warp') opts.warp = true;
    else if (a === '--aether') opts.aether = next();
    else if (a === '--cloudflared') opts.cloudflared = next();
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
  --host <addr>      bind address (default 127.0.0.1, localhost only)
  --lan              shorthand for --host 0.0.0.0 (exposes to your LAN)
  --token <value>    bearer token (default: stored in ~/.claude-remote/token)
  --claude-dir <p>   Claude data directory (default $CLAUDE_CONFIG_DIR or ~/.claude)
  --state-dir <p>    where the bridge keeps its token (default ~/.claude-remote)
  --tunnel           start a Cloudflare quick tunnel and print its public URL
  --tunnel-proxy <p> HTTP CONNECT proxy for the tunnel edge (host:port or URL)
  --warp             start the Aether WARP sidecar and reach the edge through it
  --aether <p>       Aether executable (default: $AETHER_BIN, AliVPN's sidecar, PATH)
  --cloudflared <p>  cloudflared executable (default: $CLOUDFLARED, ~/bin, PATH)
  --require-signed   reject plain bearer auth; require the encrypted transport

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
  const tunnelProxy = args.tunnelProxy || process.env.TUNNEL_PROXY || null;
  const warp = Boolean(args.warp || args.aether || process.env.CR_WARP === '1');
  if (!tunnel && (tunnelProxy || warp)) {
    throw new Error('--tunnel-proxy and --warp only apply together with --tunnel');
  }
  if (tunnelProxy && warp) {
    throw new Error('use either --tunnel-proxy or --warp, not both');
  }

  return {
    host: args.host,
    port: args.port || 8787,
    claudeDir,
    stateDir,
    token,
    tokenFile,
    tokenCreated,
    tunnel,
    tunnelProxy,
    warp,
    aether: args.aether || null,
    cloudflared: findCloudflared(args.cloudflared),
    // A public tunnel must never accept plaintext bearer credentials.
    requireSigned: Boolean(tunnel || args.requireSigned),
  };
}
