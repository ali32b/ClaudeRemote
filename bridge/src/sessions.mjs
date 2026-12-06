import fs from 'node:fs';
import path from 'node:path';

const PID_JSON = /^\d+\.json$/;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sessionsDir(claudeDir) {
  return path.join(claudeDir, 'sessions');
}

function toPublic(rec) {
  return {
    sessionId: rec.sessionId,
    pid: rec.pid ?? null,
    name: rec.name ?? null,
    cwd: rec.cwd ?? null,
    status: rec.status ?? null,
    kind: rec.kind ?? null,
    entrypoint: rec.entrypoint ?? null,
    startedAt: rec.startedAt ?? null,
    hostSessionId: rec.hostSessionId ?? null,
    hasInbox: Boolean(rec.messagingSocketPath),
  };
}

/** Public list of live sessions. Never exposes socket paths or tokens. */
export function listSessions(claudeDir) {
  let names;
  try {
    names = fs.readdirSync(sessionsDir(claudeDir));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!PID_JSON.test(n)) continue;
    const rec = readJson(path.join(sessionsDir(claudeDir), n));
    if (!rec || !rec.sessionId || !rec.messagingSocketPath) continue;
    out.push(toPublic(rec));
  }
  out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return out;
}

export function findSession(claudeDir, sessionId) {
  return listSessions(claudeDir).find((s) => s.sessionId === sessionId) ?? null;
}

/**
 * Internal: the live pid record for a session, including its inbox socket and
 * pid. Only for the bridge itself — never send socket paths to clients.
 */
export function liveRecord(claudeDir, sessionId) {
  let names;
  try {
    names = fs.readdirSync(sessionsDir(claudeDir));
  } catch {
    return null;
  }
  for (const n of names) {
    if (!PID_JSON.test(n)) continue;
    const rec = readJson(path.join(sessionsDir(claudeDir), n));
    if (rec?.sessionId === sessionId && rec.messagingSocketPath) {
      return { pid: rec.pid, socketPath: rec.messagingSocketPath, status: rec.status ?? null };
    }
  }
  return null;
}

/**
 * The per-session published peer token (`{"peerToken":…}` in
 * `<pid>.<64hex>.key`). This is the token the inbox expects in its auth line.
 * Secret: keep in memory only, never log it or return it over HTTP.
 */
export function readPeerToken(claudeDir, pid) {
  const dir = sessionsDir(claudeDir);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const prefix = `${pid}.`;
  for (const n of names) {
    if (n.startsWith(prefix) && n.endsWith('.key')) {
      const blob = readJson(path.join(dir, n));
      if (blob?.peerToken) return blob.peerToken;
    }
  }
  return null;
}
