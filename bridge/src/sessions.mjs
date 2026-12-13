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

/* ---------- Sessions that ended, still readable ---------- */

/**
 * The Code tab releases a tab's engine when the machine needs the memory
 * (CliGovernor pauses it by pid). The session is not closed — its transcript
 * stays on disk and its tab stays in the Code tab — but it drops out of the
 * live registry, and the phone used to lose it entirely. These recent
 * transcripts stay in the list as "paused": readable, not sendable. The tab
 * brings the session back; when it does, the live entry wins.
 */

const PAST_WINDOW_MS = 24 * 60 * 60 * 1000;
const PAST_SCAN_MAX = 12;
const PAST_INFO_TTL_MS = 10_000;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;

// file -> { mtime, size, info } so a rescan re-reads only changed transcripts.
const pastInfo = new Map();
let pastCache = { dir: null, at: 0, list: [] };

function readJsonLines(file, maxBytes, fromEnd) {
  const out = [];
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(maxBytes, size);
    const start = fromEnd ? size - length : 0;
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, start);
    // A chunk can cut a line; JSON.parse drops that fragment below.
    for (const line of buf.subarray(0, read).toString('utf8').split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        out.push(JSON.parse(text));
      } catch {
        /* most often the cut first line of a tail read */
      }
    }
  } catch {
    /* vanished or unreadable between stat and open */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
  return out;
}

function isProgress(text) {
  // System reminders, hook output and command noise are not what the user
  // asked; a title should read like the first thing they typed.
  return !text || text.startsWith('<') || text.startsWith('[') || text.startsWith('Caveat:');
}

function textOfUserEntry(input) {
  const content = input?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ')
    .trim();
}

function headInfo(entries) {
  let cwd = null;
  let firstUser = '';
  let custom = null;
  for (const e of entries) {
    if (!cwd && typeof e?.cwd === 'string' && e.cwd) cwd = e.cwd;
    if (typeof e?.customTitle === 'string' && e.customTitle.trim()) custom = e.customTitle.trim();
    if (!firstUser && e?.type === 'user') {
      const text = textOfUserEntry(e);
      if (!isProgress(text)) firstUser = text;
    }
    if (!firstUser && e?.type === 'queue-operation' && e.operation === 'enqueue') {
      const text = typeof e.content === 'string' ? e.content.trim() : '';
      if (!isProgress(text)) firstUser = text;
    }
  }
  return { cwd, firstUser, custom };
}

function lastCustomTitle(entries) {
  let title = null;
  for (const e of entries) {
    if (typeof e?.customTitle === 'string' && e.customTitle.trim()) title = e.customTitle.trim();
  }
  return title;
}

function cleanTitle(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, 80);
}

function transcriptInfo(candidate) {
  const cached = pastInfo.get(candidate.file);
  if (cached && cached.mtime === candidate.mtime && cached.size === candidate.size) {
    return cached.info;
  }
  const head = readJsonLines(candidate.file, HEAD_BYTES, false);
  const tail = readJsonLines(candidate.file, TAIL_BYTES, true);
  const { cwd, firstUser, custom } = headInfo(head);
  const title = cleanTitle(lastCustomTitle(tail) || custom || firstUser || '') || 'Ended session';
  const info = { cwd, title };
  pastInfo.set(candidate.file, { mtime: candidate.mtime, size: candidate.size, info });
  return info;
}

/**
 * Recent transcripts that no live session owns, newest first. Synchronous on
 * purpose: the routes that read transcripts already read files synchronously,
 * and a rescan parses only transcripts whose size or mtime changed.
 */
export function finishedSessions(claudeDir, now = Date.now()) {
  if (pastCache.dir === claudeDir && now - pastCache.at < PAST_INFO_TTL_MS) {
    return pastCache.list;
  }
  const projects = path.join(claudeDir, 'projects');
  let dirs;
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    pastCache = { dir: claudeDir, at: now, list: [] };
    return pastCache.list;
  }
  const candidates = [];
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(path.join(projects, dir));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(projects, dir, name);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (now - st.mtimeMs > PAST_WINDOW_MS) continue;
      candidates.push({ sessionId: name.slice(0, -'.jsonl'.length), file, mtime: st.mtimeMs, size: st.size });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const list = [];
  for (const c of candidates.slice(0, PAST_SCAN_MAX)) {
    let info;
    try {
      info = transcriptInfo(c);
    } catch {
      continue;
    }
    list.push({
      sessionId: c.sessionId,
      pid: null,
      // The leading mark is the only state the phone's list can draw without
      // an app update; it reads as "this tab is paused on the computer".
      name: `⏸ ${info.title}`,
      cwd: info.cwd,
      status: 'paused',
      kind: null,
      entrypoint: null,
      startedAt: c.mtime,
      hostSessionId: null,
      hasInbox: false,
      live: false,
      file: c.file,
    });
  }
  // Drop memo entries for files that left the window, so the map stays small.
  const seen = new Set(candidates.map((c) => c.file));
  for (const key of pastInfo.keys()) if (!seen.has(key)) pastInfo.delete(key);
  pastCache = { dir: claudeDir, at: now, list };
  return list;
}
