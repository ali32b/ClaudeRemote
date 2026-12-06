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
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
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

  return {
    host: args.host,
    port: args.port || 8787,
    claudeDir,
    stateDir,
    token,
    tokenFile,
    tokenCreated,
  };
}
