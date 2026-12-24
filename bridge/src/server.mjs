import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  listSessions,
  findSession,
  finishedSessions,
  liveRecord,
  readPeerToken,
} from './sessions.mjs';
import {
  transcriptPathFor,
  readFrom,
  readTail,
  readBefore,
  readHeadMode,
  scanPlanEntries,
  textOf,
  imageByRef,
  applyPlanDelta,
} from './transcript.mjs';
import { deliverMessage } from './inject.mjs';
import { peerInboundPolicy, setUserPeerInbound } from './policy.mjs';
import { deriveKeys, verifyAuthHeader, seal, open, aadFor } from './secure.mjs';
import { createPush } from './push.mjs';
import { createOpencode } from './opencode.mjs';
import { createCodex } from './codex.mjs';
import { createLauncher } from './newsession.mjs';
import { browseFolder } from './folders.mjs';
import { localHttpUrls } from './rendezvous.mjs';
import { pngQr } from './qr.mjs';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, x-cr-auth, x-cr-enc',
};

const MAX_BODY = 200_000;
const MAX_TEXT = 100_000;
// Photos travel as one sealed JSON envelope; base64 inflates the image by a
// third, so the wire limit is larger than the image cap.
const MAX_UPLOAD_BODY = 12_000_000;
const MAX_IMAGE_BYTES = 8_000_000;
const MAX_PAIR_BODY = 4_096;

// The QR/link pairing code is a one-time-ish ticket, not the token: it only
// lets a device on the same local network (or the owner's tunnel) fetch the
// token once. It expires, allows a handful of phones, and every failed guess
// is rate-limited.
const PAIR_TTL_MS = 30 * 60_000;
const PAIR_MAX_REDEEMS = 5;
const PAIR_FAIL_WINDOW_MS = 60_000;
const PAIR_FAIL_LIMIT = 12;
// How many recently ended sessions stay listed for reading.
const ENDED_IN_LIST = 5;

function hash(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(hash(a), hash(b));
}

function sendJson(res, code, obj) {
  let body = JSON.stringify(obj);
  if (res.crEnc) {
    body = JSON.stringify({ enc: seal(res.crEnc.key, res.crEnc.aad, body) });
  }
  res.writeHead(code, {
    ...CORS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendHtml(res, code, html) {
  res.writeHead(code, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

function sendPng(res, code, png) {
  res.writeHead(code, {
    ...CORS,
    'content-type': 'image/png',
    'cache-control': 'no-store',
    'content-length': png.length,
  });
  res.end(png);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** The extension of an image by its magic bytes; null rejects anything else. */
function imageExtension(buffer) {
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer.subarray(1, 4).toString('latin1') === 'PNG') {
    return 'png';
  }
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  if (buffer.length > 6 && buffer.subarray(0, 3).toString('latin1') === 'GIF') {
    return 'gif';
  }
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

function tokenFrom(req, url) {
  const header = req.headers.authorization ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (m) return m[1];
  return url.searchParams.get('token');
}

/**
 * Plain bearer auth sends the pairing token itself. That is fine for a local
 * curl on the bridge machine, but over an untrusted network a passive sniffer
 * would capture the token and could then impersonate the app completely. The
 * Android app never uses bearer auth — it signs and encrypts every request —
 * so bearer (and the `?token=` query form) is accepted from loopback only.
 * LAN and tunnel clients must use the signed transport.
 */
function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * Cloudflare adds these headers at its edge. The pairing ticket stays off the
 * tunnel by default: an edge that sees it could redeem it and learn the token,
 * which would defeat the transport's end-to-end property. Pair at home, on the
 * LAN; --pair-remote opts in when that is impossible.
 */
function viaTunnel(req) {
  return Boolean(
    req.headers['x-forwarded-for'] ||
      req.headers['cf-connecting-ip'] ||
      req.headers['x-real-ip'],
  );
}

function pairBlockedPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><title>Pair on your home network</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
background:#0b1020;color:#eef2ff;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{width:min(420px,100%);background:#151b31;border:1px solid rgba(255,255,255,.07);
border-radius:24px;padding:26px}p{color:#9aa6c8}</style></head><body><main>
<h1>Pair on your home network</h1>
<p>For safety, the pairing code is not accepted through the tunnel: the tunnel
edge would be able to see it and learn your token. Connect the phone to the
same Wi-Fi as the computer and scan the QR again.</p>
<p>If you truly need to pair remotely, restart the bridge with
<code>--pair-remote</code> and accept that trade-off.</p></main></body></html>`;
}

export function startServer(config, log = console, deps = {}) {
  const sseClients = new Set();
  const keys = deriveKeys(config.token);
  // Instant push is optional; without a service account this object simply
  // never sends and the app's watcher remains the fallback.
  const push = createPush(config, log);
  // OpenCode's local service, when this computer runs one. It contributes its
  // sessions to the same list and chat routes; with no service it stays silent.
  const opencode = createOpencode(config, log);
  // Codex Desktop's threads sit as rollout JSONL on disk; like Claude's, they
  // are read incrementally and prompted through the engine bundled with the
  // Codex app (or a CLI on PATH).
  const codex = createCodex(config, log, deps.codex);
  // New sessions: Claude starts in the background, Codex from its first
  // message, OpenCode through its own service.
  const launcher = deps.launcher ?? createLauncher(config, log, { codex, opencode });
  // The tunnel URL arrives from the launcher once cloudflared reports it. The
  // tray reads it back over loopback to offer a pairing ticket that works from
  // another network; it changes on every tunnel restart.
  const runtime = { tunnelUrl: null };
  let lastSnapshot = '';
  // Transcript signatures (mtime:size) per session, so a chat change can be
  // announced on the event stream instead of the phone polling the file. The
  // first look at a session only seeds this map — it does not wake anyone.
  const chatMarks = new Map();
  let closed = false;
  // The Code tab's task list is recorded as repeated update_plan calls. Keep
  // the newest one per session and hide the raw calls from the transcript, so
  // the app can show one live checklist instead of hundreds of tool cards.
  const plans = new Map();
  const planCallIds = new Map();
  // Which plan calls already moved the checklist, and how far each transcript
  // has been scanned for them. The same call can be seen more than once (a
  // wide first look and the tail read overlap, and the watcher may get there
  // before a client reads the page), so each id is applied exactly once. The
  // watcher follows every live transcript, which keeps the checklist current
  // even while no chat is open on the phone.
  const planApplied = new Map();
  const planCursors = new Map();
  // One in-flight plan scan per session. Scans are async and yield between
  // chunks, so the watcher must not start a second one on the next tick.
  const planScans = new Map();
  // The turn-wrap-up tool records its question box too. A question stays in
  // the transcript (the app draws it as a card); its result text is noise, and
  // recap-only calls are internal and drop out entirely.
  const turnResultIds = new Map();
  const turnHiddenIds = new Map();
  // A wrap-up call can be refused (e.g. an action the app cannot offer right
  // now). Its input still looks like a question, so remember the call and
  // drop it once its error result arrives — a refusal asked nothing.
  const turnErrorIds = new Map();
  // A session's current permission mode, learned from its transcript. It
  // decides whether an unattested peer message is delivered or parked.
  const sessionModes = new Map();

  // ── pairing & uploads ────────────────────────────────────────────────
  // The QR code names this computer and carries a short ticket that the app
  // exchanges for the real pairing token. The ticket lives in memory only and
  // never survives a bridge restart.
  const machineName = String(config.name || os.hostname() || 'this computer').slice(0, 64);
  const uploadsDir = nodePath.join(
    config.stateDir || nodePath.join(os.homedir(), '.claude-remote'),
    'uploads',
  );
  let pairCode = crypto.randomBytes(16).toString('base64url');
  let pairCreatedAt = Date.now();
  let pairRedeems = 0;
  const pairFailures = new Map();

  function freshPairCode() {
    if (Date.now() - pairCreatedAt > PAIR_TTL_MS || pairRedeems >= PAIR_MAX_REDEEMS) {
      pairCode = crypto.randomBytes(16).toString('base64url');
      pairCreatedAt = Date.now();
      pairRedeems = 0;
    }
    return pairCode;
  }

  /**
   * Folders the New session sheet offers without typing: every live agent's
   * working directory, newest first, plus OpenCode's recent projects.
   */
  async function recentFolders() {
    const rows = [];
    const seen = new Set();
    const add = (directory, at) => {
      if (typeof directory !== 'string' || !directory.trim()) return;
      const full = nodePath.resolve(directory.trim());
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        return;
      }
      if (!stat.isDirectory()) return;
      const key = process.platform === 'win32' ? full.toLowerCase() : full;
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ directory: full, active: Number(at) || 0 });
    };
    for (const session of listSessions(config.claudeDir)) {
      add(session.cwd, session.startedAt);
    }
    try {
      for (const session of await codex.listSessions()) {
        add(session.cwd, session.startedAt);
      }
    } catch {
      // A missing Codex directory simply contributes no folders.
    }
    try {
      for (const project of await opencode.projects()) {
        add(project.directory, project.active);
      }
    } catch {
      // OpenCode may not be running; the other agents still have folders.
    }
    rows.sort((a, b) => b.active - a.active);
    return rows.slice(0, 20);
  }

  function pairCodeMatches(input) {
    freshPairCode();
    return typeof input === 'string' &&
      input.length === pairCode.length &&
      safeEqual(input, pairCode);
  }

  function pairRateLimited(ip) {
    const now = Date.now();
    const entry = pairFailures.get(ip);
    return Boolean(entry && now < entry.resetAt && entry.count >= PAIR_FAIL_LIMIT);
  }

  function notePairFailure(ip) {
    const now = Date.now();
    const entry = pairFailures.get(ip);
    if (!entry || now >= entry.resetAt) {
      pairFailures.set(ip, { count: 1, resetAt: now + PAIR_FAIL_WINDOW_MS });
    } else {
      entry.count += 1;
    }
    // The map only lives for a single failure window per address.
    if (pairFailures.size > 64) {
      for (const [key, value] of pairFailures) {
        if (now >= value.resetAt) pairFailures.delete(key);
      }
    }
  }

  function pairOrigin(req) {
    const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = forwarded === 'https' ? 'https' : 'http';
    return `${proto}://${req.headers.host || `localhost:${config.port}`}`;
  }

  function deepLink(origin, code) {
    return `clauderemote://pair?url=${encodeURIComponent(origin)}` +
      `&code=${encodeURIComponent(code)}&name=${encodeURIComponent(machineName)}`;
  }

  function pairPage(req, code) {
    const origin = pairOrigin(req);
    const link = deepLink(origin, code);
    const machine = escapeHtml(machineName);
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Pair ClaudeRemote</title>
<style>
:root{--ink:#0b1020;--card:#151b31;--hi:#eef2ff;--lo:#9aa6c8;--accent:#7c9cff;--violet:#9b7cff}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
  background:radial-gradient(90% 60% at 85% 0%,rgba(155,124,255,.28),transparent 60%),
             radial-gradient(70% 50% at 0% 100%,rgba(124,156,255,.18),transparent 60%),var(--ink);
  color:var(--hi);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{width:min(420px,100%);background:rgba(21,27,49,.94);border:1px solid rgba(255,255,255,.07);
  border-radius:26px;padding:28px 26px 24px;box-shadow:0 24px 80px rgba(0,0,0,.45)}
.mark{width:52px;height:52px;border-radius:16px;display:grid;place-items:center;font-weight:700;
  letter-spacing:.5px;color:#0b1020;background:linear-gradient(135deg,var(--accent),var(--violet))}
h1{font-size:24px;line-height:1.25;margin:18px 0 8px}
p{margin:0 0 14px;color:var(--lo);font-size:15px}
strong{color:var(--hi);font-weight:600}
.go{display:block;text-align:center;text-decoration:none;color:#0b1020;font-weight:600;
  padding:15px 18px;border-radius:16px;margin:20px 0 14px;
  background:linear-gradient(135deg,var(--accent),var(--violet))}
.small{font-size:13px;color:var(--lo);opacity:.85;margin:0}
.small a{color:var(--accent)}
.fa{direction:rtl;text-align:right;font-size:13px;color:var(--lo);margin-top:16px;
  border-top:1px solid rgba(255,255,255,.07);padding-top:14px}
</style></head><body><main>
<div class="mark">CR</div>
<h1>Pair this phone</h1>
<p>This link pairs <strong>${machine}</strong> with ClaudeRemote. It expires in
30 minutes and never contains your pairing token.</p>
<a class="go" href="${escapeHtml(link)}">Open ClaudeRemote</a>
<p class="small">Nothing happened? Make sure the app is installed, then tap the
button above. Pair on your own network — at home, or through your own tunnel.</p>
<p class="fa">در گوشی، دکمهٔ بالا را بزنید تا برنامه باز شود و خودکار جفت شود.
این لینک ۳۰ دقیقه معتبر است و توکن واقعی داخلش نیست.</p>
</main>
<script>setTimeout(function(){location.href=${JSON.stringify(link)};},500);</script>
</body></html>`;
  }

  function noteMode(sessionId, mode) {
    if (typeof mode === 'string' && mode) sessionModes.set(sessionId, mode);
  }

  function inboundFor(session) {
    return peerInboundPolicy({
      claudeDir: config.claudeDir,
      cwd: session?.cwd ?? null,
      mode: session ? sessionModes.get(session.sessionId) ?? null : null,
    });
  }

  async function allSessions() {
    const live = listSessions(config.claudeDir);
    const liveIds = new Set(live.map((s) => s.sessionId));
    // The Code tab pauses a tab's engine when the machine needs its memory;
    // its transcript stays on disk and its tab stays in the Code tab. Keep
    // those recent sessions in the list, read-only, so they do not vanish
    // from the phone — a live entry always wins when both exist.
    const ended = finishedSessions(config.claudeDir)
      .filter((s) => !liveIds.has(s.sessionId))
      .slice(0, ENDED_IN_LIST)
      .map(({ file, ...s }) => ({ ...s, inbound: null }));
    const claude = [...live.map((s) => ({ ...s, inbound: inboundFor(s) })), ...ended];
    // Codex and OpenCode sessions sit in the same list, marked by kind; either
    // source is simply empty when it is not installed or running.
    return [...claude, ...(await codex.listSessions()), ...(await opencode.listSessions())];
  }

  /** Seed the mode cache from the transcript head when a chat first opens. */
  function seedMode(session, file) {
    if (sessionModes.has(session.sessionId)) return;
    try {
      noteMode(session.sessionId, readHeadMode(file));
    } catch {
      /* no transcript yet */
    }
  }

  function noteTurns(sessionId, entries) {
    let resultIds = turnResultIds.get(sessionId);
    let hiddenIds = turnHiddenIds.get(sessionId);
    let errorIds = turnErrorIds.get(sessionId);
    for (const e of entries) {
      for (const b of e.blocks ?? []) {
        if (b.type === 'tool_result' && b.error && b.id && resultIds?.has(b.id)) {
          // The wrap-up call was refused, so the question it described never
          // went to the user; drop both the call and this result.
          if (!errorIds) {
            errorIds = new Set();
            turnErrorIds.set(sessionId, errorIds);
          }
          errorIds.add(b.id);
          continue;
        }
        if (b.type !== 'tool_use' || b.name !== 'mcp__ccd_turn__wrap_up' || !b.id) continue;
        if (!resultIds) {
          resultIds = new Set();
          turnResultIds.set(sessionId, resultIds);
        }
        resultIds.add(b.id);
        if (!b.turn) {
          if (!hiddenIds) {
            hiddenIds = new Set();
            turnHiddenIds.set(sessionId, hiddenIds);
          }
          hiddenIds.add(b.id);
        }
      }
    }
  }

  function hideTurnCalls(sessionId, entries) {
    const resultIds = turnResultIds.get(sessionId);
    const hiddenIds = turnHiddenIds.get(sessionId);
    const errorIds = turnErrorIds.get(sessionId);
    if (!resultIds?.size && !errorIds?.size) return entries;
    return entries.map((e) => {
      const blocks = (e.blocks ?? []).filter(
        (b) =>
          !(b.type === 'tool_result' && b.id && resultIds?.has(b.id)) &&
          !(b.type === 'tool_use' && b.id && (hiddenIds?.has(b.id) || errorIds?.has(b.id))),
      );
      return blocks.length === (e.blocks ?? []).length
        ? e
        : { ...e, blocks, text: textOf(blocks) };
    });
  }

  function notePlans(sessionId, entries, keepNewest = false) {
    let ids = planCallIds.get(sessionId);
    // Backwards pages may hold an older checklist and stale adjustments; only
    // collect their call ids (so they stay hidden), never touch the newest
    // plan already cached.
    if (keepNewest) {
      for (const e of entries) {
        for (const b of e.blocks ?? []) {
          if (b.type !== 'tool_use' || !(b.plan || b.planDelta)) continue;
          if (!ids) {
            ids = new Set();
            planCallIds.set(sessionId, ids);
          }
          if (b.id) ids.add(b.id);
        }
      }
      return;
    }
    let applied = planApplied.get(sessionId);
    let latest = plans.get(sessionId) ?? null;
    let changed = false;
    for (const e of entries) {
      for (const b of e.blocks ?? []) {
        if (b.type !== 'tool_use') continue;
        // Only the checklist calls themselves move the plan. A wrap_up ends
        // the turn but leaves the task list standing — the Code tab keeps
        // showing the same pending steps into the next turn — so it is not a
        // plan move and must not check anything off.
        if (!b.plan && !b.planDelta) continue;
        if (b.plan || b.planDelta) {
          if (!ids) {
            ids = new Set();
            planCallIds.set(sessionId, ids);
          }
          if (b.id) ids.add(b.id);
        }
        // Overlapping reads and the watcher both deliver the same call; apply
        // it once or an `advance` would check off a second item by accident.
        if (b.id) {
          if (!applied) {
            applied = new Set();
            planApplied.set(sessionId, applied);
          }
          if (applied.has(b.id)) continue;
          applied.add(b.id);
        }
        if (b.plan) {
          latest = { ...b.plan, ts: e.ts ?? null };
          changed = true;
        } else if (b.planDelta) {
          // A bare advance/done/start applies to the checklist on screen, so
          // the card keeps moving between full updates instead of freezing
          // at the last whole-list call.
          const next = applyPlanDelta(latest, b.planDelta);
          if (next) {
            latest = { ...next, ts: e.ts ?? null };
            changed = true;
          }
        }
      }
    }
    if (latest && changed) plans.set(sessionId, latest);
  }

  /**
   * Scan a transcript from its start once, so the newest full plan and every
   * delta after it are applied in order, and remember how far that scan read.
   * The scan runs in yielding chunks and parses only plan-tool lines: a
   * synchronous whole-file read on a long transcript blocked the event loop
   * for seconds and made the bridge look offline. Returns the scan promise,
   * or null when there is nothing new to read.
   */
  function schedulePlans(sessionId, file, size) {
    const active = planScans.get(sessionId);
    if (active) return active;
    const cursor = planCursors.get(sessionId);
    const full = cursor === undefined || size < cursor;
    if (!full && size <= cursor) return null;
    if (full && cursor !== undefined) {
      // The transcript was replaced or truncated: start that session over.
      plans.delete(sessionId);
      planApplied.delete(sessionId);
      planCallIds.delete(sessionId);
      planCursors.delete(sessionId);
    }
    const start = full ? 0 : cursor;
    const run = (async () => {
      try {
        const page = await scanPlanEntries(file, start);
        notePlans(sessionId, page.entries);
        planCursors.set(sessionId, page.nextOffset);
      } catch {
        if (full) planCursors.delete(sessionId);
      } finally {
        if (planScans.get(sessionId) === run) planScans.delete(sessionId);
      }
    })();
    planScans.set(sessionId, run);
    return run;
  }

  function hidePlanCalls(sessionId, entries) {
    const ids = planCallIds.get(sessionId);
    if (!ids?.size) return entries;
    return entries.map((e) => {
      const blocks = (e.blocks ?? []).filter(
        (b) =>
          !(b.type === 'tool_use' && (b.plan || b.planDelta)) &&
          !(b.type === 'tool_result' && b.id && ids.has(b.id)),
      );
      // Keep the flat text consistent too: older clients fall back to it when
      // the block list is empty, and it must not leak the hidden plan calls.
      return blocks.length === (e.blocks ?? []).length
        ? e
        : { ...e, blocks, text: textOf(blocks) };
    });
  }

  async function snapshot() {
    return JSON.stringify({ sessions: await allSessions() });
  }

  function sseData(res, data) {
    const json = JSON.stringify(data);
    return res.crEnc ? JSON.stringify({ enc: seal(res.crEnc.key, res.crEnc.aad, json) }) : json;
  }

  function writeEvent(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${sseData(res, data)}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }

  function broadcast(event, data) {
    for (const res of sseClients) writeEvent(res, event, data);
  }

  /**
   * A chat event says "this transcript grew", and only the chat on screen can
   * use it. The app subscribes with ?chat=<sessionId> while a chat is open
   * and ?chat= while it is on the session list; an older app sends no chat
   * parameter and still receives every event. That keeps one phone watching
   * one chat from waking its radio for every other thread working away.
   */
  function broadcastChat(sessionId) {
    for (const res of sseClients) {
      const wanted = res.crChat;
      if (wanted != null && wanted !== sessionId) continue;
      writeEvent(res, 'chat', { sessionId });
    }
  }

  function broadcastQueue(sessionId, items) {
    for (const res of sseClients) {
      const wanted = res.crChat;
      if (wanted != null && wanted !== sessionId) continue;
      writeEvent(res, 'queue', { sessionId, items });
    }
  }

  const server = http.createServer(async (req, res) => {
    // A fixed base: req.url carries the path and query only. Building the
    // base from the Host header let a malformed Host throw right here —
    // before auth and outside the try/catch below, which an unhandled
    // rejection turns into a dead process.
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    if (req.method === 'GET' && path === '/api/health') {
      sendJson(res, 200, { ok: true, service: 'claude-remote-bridge', version: '0.3.0' });
      return;
    }

    // The desktop tray app draws the pairing QR on the computer itself. The
    // ticket stays readable only on this machine: a LAN client could otherwise
    // fetch it without ever seeing the screen, and the tunnel edge must never
    // see it at all.
    if (req.method === 'GET' && (path === '/pair/link' || path === '/pair/qr.png')) {
      if (!isLoopback(req) || viaTunnel(req)) {
        sendJson(res, 403, { error: 'the pairing ticket is only readable on this computer' });
        return;
      }
      const code = freshPairCode();
      const lan = config.host === '0.0.0.0' ? localHttpUrls(config.port) : [];
      const lanLink = `${lan[0] || `http://127.0.0.1:${config.port}`}/pair?c=${code}`;
      // The tunnel link exists only when remote pairing was opted into and
      // the tunnel is actually up; otherwise it would be a dead end.
      const tunnelLink = config.pairRemote && runtime.tunnelUrl
        ? `${runtime.tunnelUrl}/pair?c=${code}`
        : null;
      const wantsTunnel = url.searchParams.get('net') === 'tunnel';
      const link = wantsTunnel && tunnelLink ? tunnelLink : lanLink;
      if (path === '/pair/qr.png') {
        sendPng(res, 200, pngQr(link));
      } else {
        sendJson(res, 200, {
          ok: true,
          name: machineName,
          link,
          lanLink,
          tunnelLink,
          pairRemote: Boolean(config.pairRemote),
          expiresInMs: Math.max(0, PAIR_TTL_MS - (Date.now() - pairCreatedAt)),
          redeemsLeft: Math.max(0, PAIR_MAX_REDEEMS - pairRedeems),
        });
      }
      return;
    }

    // QR pairing is reachable without a token — that is its whole job. The
    // page only renders for a live ticket, and redemption is rate-limited.
    if (req.method === 'GET' && (path === '/pair' || path === '/pair/')) {
      const code = url.searchParams.get('c') || url.searchParams.get('code') || '';
      if (viaTunnel(req) && !config.pairRemote) {
        sendHtml(res, 403, pairBlockedPage());
      } else if (pairCodeMatches(code)) {
        sendHtml(res, 200, pairPage(req, code));
      } else {
        sendHtml(res, 403, `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><title>Pairing link expired</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
background:#0b1020;color:#eef2ff;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{width:min(420px,100%);background:#151b31;border:1px solid rgba(255,255,255,.07);
border-radius:24px;padding:26px}p{color:#9aa6c8}</style></head><body><main>
<h1>Pairing link expired</h1>
<p>Open the terminal where the bridge is running and scan the QR code printed
there again, or restart the bridge.</p></main></body></html>`);
      }
      return;
    }

    if (req.method === 'POST' && path === '/pair/redeem') {
      if (viaTunnel(req) && !config.pairRemote) {
        sendJson(res, 403, { error: 'pair on the same network, or start the bridge with --pair-remote' });
        return;
      }
      const ip = req.socket?.remoteAddress ?? 'unknown';
      if (pairRateLimited(ip)) {
        sendJson(res, 429, { error: 'too many attempts; wait a minute' });
        return;
      }
      let raw;
      try {
        raw = await readBody(req, MAX_PAIR_BODY);
      } catch (err) {
        sendJson(res, err?.statusCode ?? 400, { error: 'pairing request too large' });
        return;
      }
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        sendJson(res, 400, { error: 'body must be JSON' });
        return;
      }
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!pairCodeMatches(code)) {
        notePairFailure(ip);
        sendJson(res, 403, { error: 'pairing code is invalid or expired' });
        return;
      }
      pairRedeems += 1;
      const lan = config.host === '0.0.0.0' ? localHttpUrls(config.port) : [];
      log.log(`[bridge] paired with a new device (${pairRedeems}/${PAIR_MAX_REDEEMS} for this code)`);
      sendJson(res, 200, {
        ok: true,
        token: config.token,
        name: machineName,
        lan,
        origin: pairOrigin(req),
      });
      return;
    }

    const signed = verifyAuthHeader(req, keys.authKey);
    const bearer = tokenFrom(req, url);
    const bearerOk = !config.requireSigned && isLoopback(req) &&
      Boolean(bearer) && safeEqual(bearer, config.token);
    if (!signed && !bearerOk) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    // The signature covers the method and URL only, never the body. A
    // sealed body is therefore mandatory on every authenticated request
    // that has one: otherwise a party who can replay a captured signature
    // (the tunnel edge, an on-path proxy) could keep the signature and
    // swap in a body of its choosing. The app seals everything it sends;
    // GET and HEAD are bodyless and stay as they are.
    if (signed && req.method !== 'GET' && req.method !== 'HEAD' &&
        req.headers['x-cr-enc'] !== 'v1') {
      sendJson(res, 400, { error: 'sealed body required' });
      return;
    }
    // Encrypted responses are opt-in per request; the AAD ties each
    // envelope to its route.
    res.crEnc = req.headers['x-cr-enc'] === 'v1'
      ? { key: keys.encKey, aad: aadFor(req) }
      : null;

    try {
      // Cheap authenticated probe: lets the app check a LAN or tunnel
      // candidate before switching the live client over to it.
      if (req.method === 'GET' && path === '/api/ping') {
        sendJson(res, 200, {
          ok: true,
          service: 'claude-remote-bridge',
          name: machineName,
          version: '0.3.0',
        });
        return;
      }

      // A photo picked in the app: one sealed envelope, saved under the user's
      // own state directory. The prompt then carries the local path, which is
      // exactly what a Code session can read. The file name is generated here;
      // nothing the phone sends reaches the filesystem path.
      if (req.method === 'POST' && path === '/api/upload') {
        let raw = await readBody(req, MAX_UPLOAD_BODY);
        if (res.crEnc) {
          const envelope = JSON.parse(raw || '{}');
          if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
          raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
        }
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          sendJson(res, 400, { error: 'body must be JSON' });
          return;
        }
        const data = typeof payload.data === 'string' ? payload.data : '';
        if (!data) {
          sendJson(res, 400, { error: 'image data is required' });
          return;
        }
        const bytes = Buffer.from(data, 'base64');
        if (!bytes.length) {
          sendJson(res, 400, { error: 'image data is empty' });
          return;
        }
        if (bytes.length > MAX_IMAGE_BYTES) {
          sendJson(res, 413, { error: 'image is larger than 8 MB' });
          return;
        }
        const extension = imageExtension(bytes);
        if (!extension) {
          sendJson(res, 415, { error: 'unsupported image type (png, jpg, gif, webp)' });
          return;
        }
        fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
        const file = nodePath.join(
          uploadsDir,
          `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${extension}`,
        );
        fs.writeFileSync(file, bytes, { mode: 0o600 });
        log.log(`[bridge] photo saved: ${file} (${bytes.length} bytes)`);
        sendJson(res, 200, { ok: true, path: file });
        return;
      }

      if (req.method === 'GET' && path === '/api/sessions') {
        sendJson(res, 200, { sessions: await allSessions() });
        return;
      }

      if (req.method === 'GET' && path === '/api/folders') {
        sendJson(res, 200, browseFolder(url.searchParams.get('path') ?? ''));
        return;
      }

      if (req.method === 'GET' && path === '/api/folders/recent') {
        sendJson(res, 200, { folders: await recentFolders() });
        return;
      }

      if (req.method === 'POST' && path === '/api/sessions') {
        let raw = await readBody(req);
        if (res.crEnc) {
          try {
            const envelope = JSON.parse(raw || '{}');
            if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
            raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
          } catch {
            sendJson(res, 400, { error: 'could not decrypt body' });
            return;
          }
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { error: 'body must be JSON' });
          return;
        }
        const session = await launcher.create({
          kind: parsed.kind,
          directory: parsed.directory,
          title: parsed.title,
          message: parsed.message,
        });
        sendJson(res, 200, { session });
        return;
      }

      if (req.method === 'GET' && path === '/api/opencode/projects') {
        sendJson(res, 200, { projects: await opencode.projects() });
        return;
      }

      if (req.method === 'POST' && path === '/api/opencode/sessions') {
        let raw = await readBody(req);
        if (res.crEnc) {
          try {
            const envelope = JSON.parse(raw || '{}');
            if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
            raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
          } catch {
            sendJson(res, 400, { error: 'could not decrypt body' });
            return;
          }
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { error: 'body must be JSON' });
          return;
        }
        const directory = typeof parsed.directory === 'string' ? parsed.directory.trim() : '';
        if (!directory) {
          sendJson(res, 400, { error: 'directory is required' });
          return;
        }
        const title = typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 120) : '';
        const session = await opencode.createSession({ directory, title });
        log.log(`[bridge] opencode session created id=${session.sessionId}`);
        sendJson(res, 200, { session });
        return;
      }

      if (req.method === 'GET' && path === '/api/events') {
        // ?chat=<sessionId> narrows chat events to the one chat on screen;
        // ?chat= marks a new app that has no chat open. A missing parameter
        // keeps the old broadcast-to-everyone behaviour for older apps.
        const chatParam = url.searchParams.get('chat');
        res.crChat = chatParam === null ? null : chatParam;
        res.writeHead(200, {
          ...CORS,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        res.write('retry: 3000\n\n');
        res.write(`event: sessions\ndata: ${sseData(res, JSON.parse(await snapshot()))}\n\n`);
        sseClients.add(res);
        log.log(`[bridge] session stream opened (${sseClients.size} open)`);
        // Confirm a fresh subscription with one chat event for its chat: a
        // change that lands between the app's first transcript pull and this
        // stream opening would otherwise wait for the next change.
        if (res.crChat) writeEvent(res, 'chat', { sessionId: res.crChat });
        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            /* closed */
          }
        }, 20_000);
        // A write into a socket that died without a close event emits 'error'
        // asynchronously; with no listener Node would take the bridge down.
        res.on('error', () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
        });
        req.on('close', () => {
          clearInterval(heartbeat);
          if (sseClients.delete(res)) {
            log.log(`[bridge] session stream closed (${sseClients.size} open)`);
          }
        });
        return;
      }

      // One-tap opt-in for unattended peer delivery. Only this one setting is
      // writable, and only to "accept": the app asks the user to confirm it.
      if (req.method === 'POST' && path === '/api/settings/peer-inbound') {
        let raw = await readBody(req);
        if (res.crEnc) {
          try {
            const envelope = JSON.parse(raw || '{}');
            if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
            raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
          } catch {
            sendJson(res, 400, { error: 'could not decrypt body' });
            return;
          }
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { error: 'body must be JSON' });
          return;
        }
        if (parsed.value !== 'accept') {
          sendJson(res, 400, { error: 'only value "accept" is supported' });
          return;
        }
        try {
          setUserPeerInbound(config.claudeDir, 'accept');
        } catch (err) {
          sendJson(res, err?.statusCode ?? 500, { error: String(err?.message ?? err) });
          return;
        }
        const target = typeof parsed.sessionId === 'string'
          ? findSession(config.claudeDir, parsed.sessionId)
          : null;
        if (target) {
          const file = transcriptPathFor(config.claudeDir, target);
          if (file) seedMode(target, file);
        }
        sendJson(res, 200, { ok: true, inbound: inboundFor(target) });
        return;
      }

      // The phone registers its FCM token once through the signed transport.
      // From then on the bridge pushes a sealed "finished" data message when a
      // session goes busy → idle; no background polling runs on the phone.
      if (req.method === 'GET' && path === '/api/push') {
        sendJson(res, 200, { ok: true, ...push.status() });
        return;
      }

      // The Firebase app config (google-services.json) a paired phone uses to
      // configure push by itself. It is not a secret — it ships inside every
      // APK — and the service-account key is never exposed here. 404 simply
      // means the tray has not attached one yet; the phone keeps the watcher.
      if (req.method === 'GET' && path === '/api/push/config') {
        const config = push.clientConfig();
        if (!config) {
          sendJson(res, 404, { ok: false, error: 'push is not configured on this computer' });
          return;
        }
        sendJson(res, 200, { ok: true, config });
        return;
      }

      if (
        req.method === 'POST' &&
        (path === '/api/push/register' || path === '/api/push/unregister')
      ) {
        let raw = await readBody(req);
        if (res.crEnc) {
          try {
            const envelope = JSON.parse(raw || '{}');
            if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
            raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
          } catch {
            sendJson(res, 400, { error: 'could not decrypt body' });
            return;
          }
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { error: 'body must be JSON' });
          return;
        }
        const fcmToken = typeof parsed.fcmToken === 'string' ? parsed.fcmToken.trim() : '';
        if (!fcmToken) {
          sendJson(res, 400, { error: 'fcmToken is required' });
          return;
        }
        const registering = path === '/api/push/register';
        const changed = registering ? push.register(fcmToken) : push.unregister(fcmToken);
        if (registering && !changed) {
          sendJson(res, 400, { error: 'invalid fcmToken' });
          return;
        }
        if (changed) {
          log.log(
            `[push] ${registering ? 'registered' : 'unregistered'} a device; total=${push.status().devices}`,
          );
        }
        sendJson(res, 200, { ok: true, ...push.status() });
        return;
      }

      const queueMatch = /^\/api\/sessions\/([^/]+)\/queue(?:\/([^/]+))?$/.exec(path);
      if (queueMatch) {
        const sessionId = decodeURIComponent(queueMatch[1]);
        const queuedId = queueMatch[2] ? decodeURIComponent(queueMatch[2]) : null;
        if (!sessionId.startsWith('codex:')) {
          sendJson(res, 400, { error: 'only Codex sessions have a message queue' });
          return;
        }
        const codexId = sessionId.slice('codex:'.length);
        const session = codex.getSession(codexId);
        if (!session) {
          sendJson(res, 404, { error: 'no such live session' });
          return;
        }
        if (req.method === 'GET' && !queuedId) {
          sendJson(res, 200, { ok: true, ...(await codex.listQueue(codexId)) });
          return;
        }
        if (req.method === 'PATCH' && queuedId) {
          let raw = await readBody(req);
          if (res.crEnc) {
            try {
              const envelope = JSON.parse(raw || '{}');
              if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
              raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
            } catch {
              sendJson(res, 400, { error: 'could not decrypt body' });
              return;
            }
          }
          let parsed;
          try {
            parsed = JSON.parse(raw || '{}');
          } catch {
            sendJson(res, 400, { error: 'body must be JSON' });
            return;
          }
          const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
          if (!text) {
            sendJson(res, 400, { error: 'text is required' });
            return;
          }
          if (text.length > MAX_TEXT) {
            sendJson(res, 413, { error: `text longer than ${MAX_TEXT} characters` });
            return;
          }
          const result = await codex.updateQueued(codexId, queuedId, text);
          if (Array.isArray(result.items)) broadcastQueue(sessionId, result.items);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (req.method === 'DELETE' && queuedId) {
          const result = await codex.deleteQueued(codexId, queuedId);
          if (Array.isArray(result.items)) broadcastQueue(sessionId, result.items);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }

      const m = /^\/api\/sessions\/([^/]+)(?:\/(transcript|message|image|form|stop))?$/.exec(
        path,
      );
      if (!m) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const sessionId = decodeURIComponent(m[1]);
      const action = m[2] ?? null;
      // OpenCode sessions are addressed in the app as opencode:<id>; Claude's
      // keep their plain session id.
      const opencodeId = sessionId.startsWith('opencode:')
        ? sessionId.slice('opencode:'.length)
        : null;
      const codexId = sessionId.startsWith('codex:')
        ? sessionId.slice('codex:'.length)
        : null;
      let session;
      let ended = null;
      if (opencodeId) {
        session = await opencode.sessionById(opencodeId);
      } else if (codexId) {
        // Opening a chat (or one of its images) parses the rollout in full.
        // It may be a large thread the list only summarized, so read it
        // chunked on this request path instead of in the watcher's tick.
        session =
          action === 'transcript' || action === 'image'
            ? ((await codex.loadSession(codexId)) ?? codex.getSession(codexId))
            : codex.getSession(codexId);
      } else {
        session = findSession(config.claudeDir, sessionId);
        if (!session) {
          // A tab the Code tab paused: the transcript is still readable, the
          // inbox is gone until its tab runs the engine again.
          ended = finishedSessions(config.claudeDir).find((s) => s.sessionId === sessionId) ?? null;
          session = ended;
        }
      }
      if (!session) {
        sendJson(res, 404, { error: 'no such live session' });
        return;
      }

      if (req.method === 'POST' && action === 'stop') {
        if (opencodeId) {
          const result = await opencode.interrupt(opencodeId);
          log.log(
            `[bridge] opencode stop session=${sessionId} interrupted=${result.interrupted}`,
          );
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (codexId) {
          const result = await codex.stop(codexId);
          log.log(
            `[bridge] codex stop session=${sessionId} interrupted=${result.interrupted}`,
          );
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        sendJson(res, 501, {
          error:
            'Stopping Claude Code sessions is not supported through the bridge interface',
        });
        return;
      }

      if (req.method === 'GET' && action === null) {
        // The list route strips the internal transcript path; this one shares
        // the same rows (a paused session carries `file`), so strip it here
        // too instead of sending an absolute path to the phone.
        const { file: _internalFile, ...publicSession } = session;
        sendJson(res, 200, {
          session: {
            ...publicSession,
            inbound: opencodeId || codexId || ended ? null : inboundFor(session),
          },
        });
        return;
      }

      if (req.method === 'GET' && action === 'transcript') {
        // Unparseable paging parameters fall back instead of flowing on as
        // NaN: a NaN limit made the slice below read the whole file.
        const pageNumber = (name, fallback) => {
          const n = Number(url.searchParams.get(name) ?? '');
          return Number.isFinite(n) ? n : fallback;
        };
        const offset = pageNumber('offset', 0);
        const limit = Math.min(Math.max(pageNumber('limit', 200), 1), 1000);
        const before = pageNumber('before', 0);
        if (opencodeId) {
          // The OpenCode service has no file to tail; its module pages the
          // message list itself and returns the app's transcript shape.
          sendJson(res, 200, await opencode.transcript(opencodeId, { offset, limit, before }));
          return;
        }
        if (codexId) {
          // Codex's rollout offsets are entry indexes, paged by its module.
          sendJson(res, 200, await codex.transcript(codexId, { offset, limit, before }));
          return;
        }
        // An ended tab's file is whatever the scan found; a live session's
        // is derived from its cwd.
        const file = ended ? ended.file : transcriptPathFor(config.claudeDir, session);
        if (!file) {
          sendJson(res, 404, { error: 'transcript not found for this session' });
          return;
        }
        if (!ended) seedMode(session, file);
        if (Number.isFinite(before) && before > 0) {
          // One page of older history, walking back from a cursor the client
          // got with an earlier response.
          const page = readBefore(file, before, limit);
          notePlans(sessionId, page.entries, true);
          noteTurns(sessionId, page.entries);
          sendJson(res, 200, {
            entries: hideTurnCalls(sessionId, hidePlanCalls(sessionId, page.entries)),
            beforeOffset: page.beforeOffset,
            size: page.size,
            plan: null,
            inbound: inboundFor(session),
          });
          return;
        }
        if (Number.isFinite(offset) && offset < 0) {
          // Negative offset = "open at the live end": return the newest entries.
          // The watcher keeps the checklist current; if this session was never
          // scanned (a chat opened in the first second after a bridge start),
          // seed it from the whole transcript so the newest full plan and every
          // delta after it are applied in order.
          const tail = readTail(file, limit);
          if (!planCursors.has(sessionId)) {
            try {
              const scan = schedulePlans(sessionId, file, fs.statSync(file).size);
              if (scan) await scan;
            } catch {
              /* transcript vanished between reads */
            }
          }
          notePlans(sessionId, tail.entries);
          noteTurns(sessionId, tail.entries);
          noteMode(sessionId, tail.mode);
          sendJson(res, 200, {
            ...tail,
            beforeOffset: tail.startOffset,
            entries: hideTurnCalls(sessionId, hidePlanCalls(sessionId, tail.entries)),
            plan: plans.get(sessionId) ?? null,
            inbound: inboundFor(session),
          });
          return;
        }
        const { entries, ends, nextOffset, size, mode } = readFrom(
          file,
          Number.isFinite(offset) ? offset : 0,
        );
        notePlans(sessionId, entries);
        noteTurns(sessionId, entries);
        noteMode(sessionId, mode);
        // A backlog can be longer than one page — the phone does not pull while
        // its screen is off. Send it from the oldest end, with the cursor
        // stopping at the last delivered entry: slicing the newest page and
        // jumping the cursor to EOF silently dropped everything in between.
        const truncated = entries.length > limit;
        const sliced = truncated ? entries.slice(0, limit) : entries;
        sendJson(res, 200, {
          entries: hideTurnCalls(sessionId, hidePlanCalls(sessionId, sliced)),
          nextOffset: truncated ? ends[limit - 1] : nextOffset,
          more: truncated,
          size,
          plan: plans.get(sessionId) ?? null,
          inbound: inboundFor(session),
        });
        return;
      }

      if (req.method === 'GET' && action === 'image') {
        // One image, by the ref a transcript block carried. It is read from
        // the transcript on the computer only in response to a tap, so a
        // screenshot neither rides the transcript nor waits in a cache.
        const ref = url.searchParams.get('ref') ?? '';
        if (!ref) {
          sendJson(res, 400, { error: 'ref is required' });
          return;
        }
        if (opencodeId) {
          const image = await opencode.image(opencodeId, ref);
          sendJson(res, 200, { ok: true, mime: image.mime, data: image.data });
          return;
        }
        if (codexId) {
          const image = await codex.image(codexId, ref);
          sendJson(res, 200, { ok: true, mime: image.mime, data: image.data });
          return;
        }
        const file = ended ? ended.file : transcriptPathFor(config.claudeDir, session);
        if (!file) {
          sendJson(res, 404, { error: 'transcript not found for this session' });
          return;
        }
        const image = imageByRef(file, ref, MAX_IMAGE_BYTES);
        sendJson(res, 200, { ok: true, mime: image.mime, data: image.data });
        return;
      }

      if (req.method === 'POST' && action === 'form') {
        if (!opencodeId) {
          sendJson(res, 400, { error: 'only OpenCode sessions have question forms' });
          return;
        }
        let raw = await readBody(req);
        if (res.crEnc) {
          try {
            const envelope = JSON.parse(raw || '{}');
            if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
            raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
          } catch {
            sendJson(res, 400, { error: 'could not decrypt body' });
            return;
          }
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { error: 'body must be JSON' });
          return;
        }
        const formId = typeof parsed.formId === 'string' ? parsed.formId.trim() : '';
        const answer = parsed.answer;
        if (!formId) {
          sendJson(res, 400, { error: 'formId is required' });
          return;
        }
        if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
          sendJson(res, 400, { error: 'answer must be an object' });
          return;
        }
        await opencode.answer(opencodeId, formId, answer);
        log.log(`[bridge] opencode form answered session=${sessionId} form=${formId}`);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && action === 'message') {
        let raw = await readBody(req);
        if (res.crEnc) {
          try {
            const envelope = JSON.parse(raw || '{}');
            if (typeof envelope.enc !== 'string') throw new Error('encrypted body required');
            raw = open(res.crEnc.key, res.crEnc.aad, envelope.enc);
          } catch {
            sendJson(res, 400, { error: 'could not decrypt body' });
            return;
          }
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { error: 'body must be JSON' });
          return;
        }
        const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
        if (!text) {
          sendJson(res, 400, { error: 'text is required' });
          return;
        }
        if (text.length > MAX_TEXT) {
          sendJson(res, 413, { error: `text longer than ${MAX_TEXT} characters` });
          return;
        }

        if (opencodeId) {
          // One plain prompt; the service queues it when the session is busy,
          // exactly as typing in its own window would.
          await opencode.send(opencodeId, text);
          log.log(`[bridge] opencode message sent session=${sessionId} chars=${text.length}`);
          sendJson(res, 200, { ok: true, delivery: 'direct', inbound: null });
          return;
        }

        if (codexId) {
          // Busy threads queue through the app server; idle threads resume
          // headlessly and fall back to the queue if the app holds the lock.
          // Say which one happened: the phone must not call a queued prompt
          // delivered when it only waits behind the running turn.
          const result = await codex.send(codexId, text);
          const delivery = ['queued', 'steered'].includes(result?.delivery)
            ? result.delivery
            : 'direct';
          log.log(
            `[bridge] codex message sent session=${sessionId} chars=${text.length} delivery=${delivery}`,
          );
          const payload = { ok: true, delivery, inbound: null };
          if (Array.isArray(result?.queue)) payload.queue = result.queue;
          if (typeof result?.queueSupported === 'boolean') {
            payload.queueSupported = result.queueSupported;
          }
          if (Array.isArray(result?.queue)) broadcastQueue(sessionId, result.queue);
          sendJson(res, 200, payload);
          return;
        }

        if (ended) {
          // The tab's engine is paused, so nothing on the computer would read
          // this message. Say why instead of failing like a broken bridge.
          sendJson(res, 409, {
            error:
              'This session is paused on the computer. Open its tab in Claude Desktop, then send again.',
          });
          return;
        }

        const live = liveRecord(config.claudeDir, sessionId);
        if (!live?.socketPath) {
          sendJson(res, 409, { error: 'session has no inbox socket' });
          return;
        }
        const peerToken = readPeerToken(config.claudeDir, live.pid);
        if (!peerToken) {
          sendJson(res, 409, { error: 'session has not published a peer token' });
          return;
        }
        const file = transcriptPathFor(config.claudeDir, session);
        if (file) seedMode(session, file);
        const inbound = inboundFor(session);
        if (inbound.value === 'refuse') {
          sendJson(res, 409, {
            error: 'this session refuses cross-session messages (crossSessionInbound: refuse)',
            inbound,
          });
          return;
        }
        try {
          await deliverMessage({ socketPath: live.socketPath, token: peerToken, text });
        } catch (err) {
          sendJson(res, 502, { error: 'delivery failed', detail: String(err.message ?? err) });
          return;
        }
        log.log(
          `[bridge] message delivered session=${sessionId} chars=${text.length} ` +
            `delivery=${inbound.autoDelivery ? 'direct' : 'held'} reason=${inbound.reason}`,
        );
        sendJson(res, 200, {
          ok: true,
          delivery: inbound.autoDelivery ? 'direct' : 'held',
          inbound,
        });
        return;
      }

      sendJson(res, 405, { error: 'method not allowed' });
    } catch (err) {
      const code = err?.statusCode ?? 500;
      if (res.headersSent) {
        // The failure came after a response had begun — the event stream
        // writes its headers before its first snapshot. A second writeHead
        // here would throw inside this catch and, with no process-level
        // handler, take the whole bridge down. Close the socket instead; the
        // phone reconnects on its own.
        try {
          res.end();
        } catch {
          /* already gone */
        }
      } else {
        sendJson(res, code, {
          error: code === 500 ? 'internal error' : String(err.message ?? err),
        });
      }
      if (code === 500) log.error('[bridge] unhandled:', err);
    }
  });

  let watcherBusy = false;
  let queuePollBusy = false;
  const queueWatch = new Map();

  async function pollWatchedQueues(sessions) {
    const watched = new Set();
    for (const res of sseClients) {
      if (typeof res.crChat === 'string' && res.crChat.startsWith('codex:')) {
        watched.add(res.crChat);
      }
    }
    for (const sid of [...queueWatch.keys()]) {
      if (!watched.has(sid)) queueWatch.delete(sid);
    }
    const now = Date.now();
    for (const sid of watched) {
      const previous = queueWatch.get(sid);
      if (previous?.unsupported) continue;
      if (previous && now - previous.at < 2000) continue;
      const session = sessions.find((item) => item.sessionId === sid);
      if (!session) {
        queueWatch.delete(sid);
        continue;
      }
      try {
        const listed = await codex.listQueue(sid.slice('codex:'.length));
        if (!listed.supported) {
          queueWatch.set(sid, { at: now, snapshot: '[]', unsupported: true });
          continue;
        }
        const items = Array.isArray(listed.items) ? listed.items : [];
        const snapshot = JSON.stringify(items);
        if (!previous) {
          queueWatch.set(sid, { at: now, snapshot });
          if (items.length) broadcastQueue(sid, items);
          continue;
        }
        if (previous.snapshot !== snapshot) {
          broadcastQueue(sid, items);
        }
        queueWatch.set(sid, { at: now, snapshot });
      } catch {
        // A transient app-server failure is retried on a later tick.
        queueWatch.set(sid, { at: now, snapshot: previous?.snapshot ?? '[]' });
      }
    }
  }

  const watcher = setInterval(async () => {
    if (closed || watcherBusy) return;
    watcherBusy = true;
    try {
      const sessions = await allSessions();
      const snap = JSON.stringify({ sessions });
      if (snap !== lastSnapshot) {
        lastSnapshot = snap;
        broadcast('sessions', JSON.parse(snap));
      }
      // OpenCode sessions have no transcript file here, and Codex keeps its
      // own: each module reports when its thread grew.
      for (const sessionId of opencode.drainChats()) {
        broadcastChat(sessionId);
      }
      for (const sessionId of codex.drainChats()) {
        broadcastChat(sessionId);
      }
      if (!queuePollBusy && sseClients.size > 0) {
        queuePollBusy = true;
        pollWatchedQueues(sessions)
          .catch((err) => log.error('[bridge] queue watcher:', err))
          .finally(() => {
            queuePollBusy = false;
          });
      }
      // Claude's chats are followed on disk, so other kinds are skipped.
      // The same look notices a session's transcript growing. A phone with a
      // screen open receives {sessionId} here and fetches only that transcript,
      // instead of asking the bridge for it every couple of seconds — the poll
      // disappears and the radio wakes only when there is something to show.
      // Seeding a previously unseen session parses its whole transcript, so at
      // most one seed runs per tick.
      let seedBudget = 1;
      for (const s of sessions) {
        if (s.kind === 'opencode' || s.kind === 'codex') continue;
        const file = transcriptPathFor(config.claudeDir, s);
        let mark = '';
        let size = 0;
        if (file) {
          try {
            const st = fs.statSync(file);
            size = st.size;
            mark = `${Math.trunc(st.mtimeMs)}:${size}`;
          } catch {
            mark = '';
          }
        }
        const prev = chatMarks.get(s.sessionId);
        chatMarks.set(s.sessionId, mark);
        if (prev !== undefined && prev !== mark) {
          broadcastChat(s.sessionId);
        }
        // Follow the task list even while no chat is open on the phone: the
        // Code tab keeps writing update_plan calls that must not be missed.
        if (file && mark && (planCursors.has(s.sessionId) || seedBudget > 0)) {
          const hadCursor = planCursors.has(s.sessionId);
          const before = planScans.get(s.sessionId);
          const scan = schedulePlans(s.sessionId, file, size);
          // At most one fresh full seed starts per tick; incremental scans are
          // cheap and run alongside it.
          if (!hadCursor && scan && scan !== before) seedBudget -= 1;
        }
      }
      // Sessions end; everything derived from them would otherwise accumulate
      // for the process' lifetime.
      const live = new Set(sessions.map((s) => s.sessionId));
      for (const map of [
        chatMarks,
        plans,
        planCallIds,
        planApplied,
        planCursors,
        turnResultIds,
        turnHiddenIds,
        turnErrorIds,
        sessionModes,
      ]) {
        if (map.size <= live.size) continue;
        for (const id of map.keys()) {
          if (!live.has(id)) map.delete(id);
        }
      }
      // One look per second is also exactly what push needs: a busy → idle
      // transition is noticed here, on the bridge, and sent to the phone. The
      // phone itself does no background work.
      push.onSessions(sessions).catch((err) => log.error('[push]', err));
    } catch (err) {
      log.error('[bridge] watcher:', err);
    } finally {
      watcherBusy = false;
    }
  }, 1000);
  watcher.unref();

  return new Promise((resolve) => {
    server.listen(config.port, config.host, () => {
      log.log(`[bridge] listening on http://${config.host}:${config.port}`);
      resolve({
        server,
        pairing: {
          get code() {
            return freshPairCode();
          },
          get name() {
            return machineName;
          },
        },
        // The launcher feeds the live tunnel URL in (and clears it when the
        // tunnel restarts), so local pairing UI can offer a remote ticket.
        setTunnelUrl(url) {
          runtime.tunnelUrl = url || null;
        },
        close() {
          closed = true;
          clearInterval(watcher);
          queueWatch.clear();
          codex.close?.();
          for (const res of sseClients) {
            try {
              res.end();
            } catch {
              /* ignore */
            }
          }
          sseClients.clear();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}
