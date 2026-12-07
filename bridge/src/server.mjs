import http from 'node:http';
import crypto from 'node:crypto';
import { listSessions, findSession, liveRecord, readPeerToken } from './sessions.mjs';
import { transcriptPathFor, readFrom, readTail, readBefore, readHeadMode, textOf } from './transcript.mjs';
import { deliverMessage } from './inject.mjs';
import { peerInboundPolicy, setUserPeerInbound } from './policy.mjs';
import { deriveKeys, verifyAuthHeader, seal, open, aadFor } from './secure.mjs';
import { createPush } from './push.mjs';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, x-cr-auth, x-cr-enc',
};

const MAX_BODY = 200_000;
const MAX_TEXT = 100_000;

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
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

export function startServer(config, log = console) {
  const sseClients = new Set();
  const keys = deriveKeys(config.token);
  // Instant push is optional; without a service account this object simply
  // never sends and the app's watcher remains the fallback.
  const push = createPush(config, log);
  let lastSnapshot = '';
  let closed = false;
  // The Code tab's task list is recorded as repeated update_plan calls. Keep
  // the newest one per session and hide the raw calls from the transcript, so
  // the app can show one live checklist instead of hundreds of tool cards.
  const plans = new Map();
  const planCallIds = new Map();
  // The turn-wrap-up tool records its question box too. A question stays in
  // the transcript (the app draws it as a card); its result text is noise, and
  // recap-only calls are internal and drop out entirely.
  const turnResultIds = new Map();
  const turnHiddenIds = new Map();
  // A session's current permission mode, learned from its transcript. It
  // decides whether an unattested peer message is delivered or parked.
  const sessionModes = new Map();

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

  function sessionsWithInbound() {
    return listSessions(config.claudeDir).map((s) => ({ ...s, inbound: inboundFor(s) }));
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
    for (const e of entries) {
      for (const b of e.blocks ?? []) {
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
    if (!resultIds?.size) return entries;
    return entries.map((e) => {
      const blocks = (e.blocks ?? []).filter(
        (b) =>
          !(b.type === 'tool_result' && b.id && resultIds.has(b.id)) &&
          !(b.type === 'tool_use' && b.id && hiddenIds?.has(b.id)),
      );
      return blocks.length === (e.blocks ?? []).length
        ? e
        : { ...e, blocks, text: textOf(blocks) };
    });
  }

  function notePlans(sessionId, entries, keepNewest = false) {
    let latest = null;
    let ids = planCallIds.get(sessionId);
    for (const e of entries) {
      for (const b of e.blocks ?? []) {
        if (b.type === 'tool_use' && b.plan) {
          latest = { ...b.plan, ts: e.ts ?? null };
          if (!ids) {
            ids = new Set();
            planCallIds.set(sessionId, ids);
          }
          if (b.id) ids.add(b.id);
        }
      }
    }
    // Backwards pages may hold an older checklist; only collect its call ids,
    // never let it replace the newest plan already cached.
    if (latest && !(keepNewest && plans.has(sessionId))) plans.set(sessionId, latest);
  }

  function hidePlanCalls(sessionId, entries) {
    const ids = planCallIds.get(sessionId);
    if (!ids?.size) return entries;
    return entries.map((e) => {
      const blocks = (e.blocks ?? []).filter(
        (b) =>
          !(b.type === 'tool_use' && b.plan) &&
          !(b.type === 'tool_result' && b.id && ids.has(b.id)),
      );
      // Keep the flat text consistent too: older clients fall back to it when
      // the block list is empty, and it must not leak the hidden plan calls.
      return blocks.length === (e.blocks ?? []).length
        ? e
        : { ...e, blocks, text: textOf(blocks) };
    });
  }

  function snapshot() {
    return JSON.stringify({ sessions: sessionsWithInbound() });
  }

  function sseData(res, data) {
    const json = JSON.stringify(data);
    return res.crEnc ? JSON.stringify({ enc: seal(res.crEnc.key, res.crEnc.aad, json) }) : json;
  }

  function broadcast(event, data) {
    for (const res of sseClients) {
      try {
        res.write(`event: ${event}\ndata: ${sseData(res, data)}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    if (req.method === 'GET' && path === '/api/health') {
      sendJson(res, 200, { ok: true, service: 'claude-remote-bridge', version: '0.1.0' });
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
    // Encrypted responses are opt-in per request; the app enables them for
    // https URLs (the tunnel). The AAD ties each envelope to its route.
    res.crEnc = req.headers['x-cr-enc'] === 'v1'
      ? { key: keys.encKey, aad: aadFor(req) }
      : null;

    try {
      // Cheap authenticated probe: lets the app check a LAN or tunnel
      // candidate before switching the live client over to it.
      if (req.method === 'GET' && path === '/api/ping') {
        sendJson(res, 200, { ok: true, service: 'claude-remote-bridge' });
        return;
      }

      if (req.method === 'GET' && path === '/api/sessions') {
        sendJson(res, 200, { sessions: sessionsWithInbound() });
        return;
      }

      if (req.method === 'GET' && path === '/api/events') {
        res.writeHead(200, {
          ...CORS,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        res.write('retry: 3000\n\n');
        res.write(`event: sessions\ndata: ${sseData(res, JSON.parse(snapshot()))}\n\n`);
        sseClients.add(res);
        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            /* closed */
          }
        }, 20_000);
        req.on('close', () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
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

      const m = /^\/api\/sessions\/([^/]+)(?:\/(transcript|message))?$/.exec(path);
      if (!m) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const sessionId = decodeURIComponent(m[1]);
      const action = m[2] ?? null;
      const session = findSession(config.claudeDir, sessionId);
      if (!session) {
        sendJson(res, 404, { error: 'no such live session' });
        return;
      }

      if (req.method === 'GET' && action === null) {
        sendJson(res, 200, { session: { ...session, inbound: inboundFor(session) } });
        return;
      }

      if (req.method === 'GET' && action === 'transcript') {
        const file = transcriptPathFor(config.claudeDir, session);
        if (!file) {
          sendJson(res, 404, { error: 'transcript not found for this session' });
          return;
        }
        seedMode(session, file);
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Math.min(Number(url.searchParams.get('limit') ?? '200'), 1000);
        const before = Number(url.searchParams.get('before') ?? '0');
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
          const tail = readTail(file, limit);
          // A first open may start after the newest plan call; scan a wider
          // tail once so the checklist appears even in a long session.
          if (!plans.has(sessionId) && limit < 1200) {
            const wide = readTail(file, 1200);
            notePlans(sessionId, wide.entries);
            noteMode(sessionId, wide.mode);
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
        const { entries, nextOffset, size, mode } = readFrom(file, Number.isFinite(offset) ? offset : 0);
        notePlans(sessionId, entries);
        noteTurns(sessionId, entries);
        noteMode(sessionId, mode);
        const sliced = entries.length > limit ? entries.slice(-limit) : entries;
        sendJson(res, 200, {
          entries: hideTurnCalls(sessionId, hidePlanCalls(sessionId, sliced)),
          nextOffset,
          size,
          plan: plans.get(sessionId) ?? null,
          inbound: inboundFor(session),
        });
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
      sendJson(res, code, { error: code === 500 ? 'internal error' : String(err.message ?? err) });
      if (code === 500) log.error('[bridge] unhandled:', err);
    }
  });

  const watcher = setInterval(() => {
    if (closed) return;
    const sessions = sessionsWithInbound();
    const snap = JSON.stringify({ sessions });
    if (snap !== lastSnapshot) {
      lastSnapshot = snap;
      broadcast('sessions', JSON.parse(snap));
    }
    // One look per second is also exactly what push needs: a busy → idle
    // transition is noticed here, on the bridge, and sent to the phone. The
    // phone itself does no background work.
    push.onSessions(sessions).catch((err) => log.error('[push]', err));
  }, 1000);
  watcher.unref();
  lastSnapshot = snapshot();

  return new Promise((resolve) => {
    server.listen(config.port, config.host, () => {
      log.log(`[bridge] listening on http://${config.host}:${config.port}`);
      resolve({
        server,
        close() {
          closed = true;
          clearInterval(watcher);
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
