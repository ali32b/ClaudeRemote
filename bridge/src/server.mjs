import http from 'node:http';
import crypto from 'node:crypto';
import { listSessions, findSession, liveRecord, readPeerToken } from './sessions.mjs';
import { transcriptPathFor, readFrom, readTail } from './transcript.mjs';
import { deliverMessage } from './inject.mjs';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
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
  const body = JSON.stringify(obj);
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

export function startServer(config, log = console) {
  const sseClients = new Set();
  let lastSnapshot = '';
  let closed = false;

  function snapshot() {
    return JSON.stringify({ sessions: listSessions(config.claudeDir) });
  }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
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

    const token = tokenFrom(req, url);
    if (!token || !safeEqual(token, config.token)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    try {
      if (req.method === 'GET' && path === '/api/sessions') {
        sendJson(res, 200, { sessions: listSessions(config.claudeDir) });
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
        res.write(`event: sessions\ndata: ${snapshot()}\n\n`);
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
        sendJson(res, 200, { session });
        return;
      }

      if (req.method === 'GET' && action === 'transcript') {
        const file = transcriptPathFor(config.claudeDir, session);
        if (!file) {
          sendJson(res, 404, { error: 'transcript not found for this session' });
          return;
        }
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Math.min(Number(url.searchParams.get('limit') ?? '200'), 1000);
        if (Number.isFinite(offset) && offset < 0) {
          // Negative offset = "open at the live end": return the newest entries.
          const tail = readTail(file, limit);
          sendJson(res, 200, tail);
          return;
        }
        const { entries, nextOffset, size } = readFrom(file, Number.isFinite(offset) ? offset : 0);
        const sliced = entries.length > limit ? entries.slice(-limit) : entries;
        sendJson(res, 200, { entries: sliced, nextOffset, size });
        return;
      }

      if (req.method === 'POST' && action === 'message') {
        const raw = await readBody(req);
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
        try {
          await deliverMessage({ socketPath: live.socketPath, token: peerToken, text });
        } catch (err) {
          sendJson(res, 502, { error: 'delivery failed', detail: String(err.message ?? err) });
          return;
        }
        log.log(`[bridge] message delivered session=${sessionId} chars=${text.length}`);
        sendJson(res, 200, { ok: true });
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
    const snap = snapshot();
    if (snap !== lastSnapshot) {
      lastSnapshot = snap;
      broadcast('sessions', JSON.parse(snap));
    }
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
