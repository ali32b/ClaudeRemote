import fs from 'node:fs';
import path from 'node:path';

/**
 * Claude Code's cross-session message gate.
 *
 * A message that arrives on a session's inbox is a *peer* message. Claude Code
 * only delivers it to the model when the `crossSessionInbound` setting says so
 * (or when the sender's permission class matches). Otherwise it parks the
 * message behind a "Held message from another session" review card — and the
 * Desktop Code tab may show nothing to approve at all, so a prompt sent from
 * the phone can silently expire there.
 *
 * Values: "accept" delivers peer messages, "hold" parks them for review,
 * "refuse" drops them. Unset means mode parity. This bridge is not a Claude
 * session, so it cannot attest a permission class; a session that bypasses
 * permission prompts holds its messages.
 *
 * Precedence (Claude Code's own rules): managed policy may tighten; a
 * repository may tighten but never relax; the user's explicit value wins over
 * the default. An unrecognised value parks messages while it is present.
 */

const VALUES = new Set(['accept', 'hold', 'refuse']);
const TIGHTENING = new Set(['hold', 'refuse']);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function valueOf(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(doc, 'crossSessionInbound')) return undefined;
  const v = doc.crossSessionInbound;
  return typeof v === 'string' && VALUES.has(v) ? v : 'invalid';
}

function managedDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode');
  }
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  return '/etc/claude-code';
}

/** Values from the machine-wide managed sources, in file-name order. */
function managedValues() {
  const dir = managedDir();
  const out = [];
  const base = valueOf(readJson(path.join(dir, 'managed-settings.json')));
  if (base !== undefined) out.push(base);
  let names = [];
  try {
    names = fs.readdirSync(path.join(dir, 'managed-settings.d')).sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const v = valueOf(readJson(path.join(dir, 'managed-settings.d', name)));
    if (v !== undefined) out.push(v);
  }
  return out;
}

/** A repository's settings may only tighten the gate, never relax it. */
function projectValues(cwd) {
  if (!cwd) return [];
  const dir = path.join(cwd, '.claude');
  const out = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    const v = valueOf(readJson(path.join(dir, name)));
    if (v !== undefined) out.push(v);
  }
  return out;
}

/**
 * The effective inbound policy for one session.
 *
 * `mode` is the session's current permission mode (from its transcript); it
 * only matters when no explicit setting exists. `managed` exists so tests can
 * run without the machine's real managed policy.
 */
export function peerInboundPolicy({ claudeDir, cwd = null, mode = null, managed } = {}) {
  const invalid = (source) => ({
    value: 'hold',
    source,
    mode,
    autoDelivery: false,
    reason: 'invalid-setting',
  });

  for (const v of managed !== undefined ? managed : managedValues()) {
    if (v === 'invalid') return invalid('managed');
    if (TIGHTENING.has(v)) {
      return { value: v, source: 'managed', mode, autoDelivery: false, reason: 'managed-setting' };
    }
  }
  for (const v of projectValues(cwd)) {
    if (v === 'invalid') return invalid('project');
    if (TIGHTENING.has(v)) {
      return { value: v, source: 'project', mode, autoDelivery: false, reason: 'repo-setting' };
    }
  }

  const user = valueOf(readJson(path.join(claudeDir, 'settings.json')));
  if (user === 'invalid') return invalid('user');
  if (user !== undefined) {
    const auto = user === 'accept';
    return {
      value: user,
      source: 'user',
      mode,
      autoDelivery: auto,
      reason: user === 'refuse' ? 'explicit-refuse' : auto ? 'explicit-accept' : 'explicit-hold',
    };
  }

  // No explicit setting: mode parity. A sender that asserts no class (this
  // bridge) is delivered automatically unless the session bypasses prompts.
  const auto = mode !== null && mode !== 'bypassPermissions';
  return { value: null, source: null, mode, autoDelivery: auto, reason: 'mode-parity' };
}

/**
 * Write `crossSessionInbound: "accept"` to the user's settings file. Only the
 * one value is supported, and only this key is touched. Used by the app's
 * explicit one-tap opt-in; never called on its own.
 */
export function setUserPeerInbound(claudeDir, value) {
  if (value !== 'accept') {
    throw Object.assign(new Error('only the value "accept" can be set'), { statusCode: 400 });
  }
  const file = path.join(claudeDir, 'settings.json');
  let doc = {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    doc = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw Object.assign(new Error('~/.claude/settings.json is not a JSON object; not touching it'), {
      statusCode: 409,
    });
  }
  doc.crossSessionInbound = value;
  const tmp = `${file}.claude-remote.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}
