import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

/**
 * Minimal Firebase Cloud Messaging HTTP v1 client.
 *
 * Sending needs a short-lived OAuth2 access token, minted from a Firebase
 * service-account key with a signed JWT assertion. That key is a real secret:
 * it lives in ~/.claude-remote/ (never in the repository), and only the bridge
 * ever reads it. Nothing here is needed until FCM push is set up — the bridge
 * runs exactly as before without it.
 *
 * On networks where Google is blocked, pass an HTTP CONNECT proxy; the client
 * then tunnels both requests to Google through it, and nothing else on the
 * bridge goes near the proxy.
 */

const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_BASE_URL = 'https://fcm.googleapis.com';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const REQUEST_TIMEOUT_MS = 15_000;

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

/** Accept "host:port" as well as a full http:// URL. */
export function normalizeProxyUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
}

/** An https.Agent whose sockets are TLS connections made through CONNECT. */
function proxyAgent(proxy, host, port) {
  const auth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString('base64')}`
      : null;
  const headers = { Host: `${host}:${port}` };
  if (auth) headers['Proxy-Authorization'] = auth;

  return new https.Agent({
    keepAlive: false,
    createConnection(_options, done) {
      const connect = http.request({
        host: proxy.hostname,
        port: Number(proxy.port || 80),
        method: 'CONNECT',
        path: `${host}:${port}`,
        headers,
        agent: false,
      });
      connect.once('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          done(new FcmError(`proxy refused CONNECT (${res.statusCode})`));
          return;
        }
        const secure = tls.connect({ socket, servername: host });
        secure.once('secureConnect', () => done(null, secure));
        secure.once('error', done);
      });
      connect.once('error', done);
      connect.setTimeout(REQUEST_TIMEOUT_MS, () => {
        connect.destroy(new Error('proxy CONNECT timed out'));
      });
      connect.end();
    },
  });
}

/** One HTTPS request over a CONNECT tunnel. */
function tunnelRequest(proxy, url, { method = 'GET', headers = {}, body } = {}) {
  const target = new URL(url);
  const host = target.hostname;
  const port = Number(target.port || 443);
  const agent = proxyAgent(proxy, host, port);
  const payload = body instanceof URLSearchParams ? body.toString() : body;

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host,
        port,
        method,
        path: `${target.pathname}${target.search}`,
        headers: { Host: target.host, ...headers },
        agent,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('request timed out')));
    req.once('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  }).finally(() => agent.destroy());
}

/** Error carrying the HTTP status and FCM's own error code, when present. */
export class FcmError extends Error {
  constructor(message, { status = 0, body = '', fcmCode = null } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.fcmCode = fcmCode;
  }
}

function fcmCodeOf(body) {
  try {
    const details = JSON.parse(body)?.error?.details;
    if (Array.isArray(details)) {
      const hit = details.find((d) => typeof d?.errorCode === 'string');
      if (hit) return hit.errorCode;
    }
  } catch {
    /* not JSON */
  }
  return null;
}

export class FcmClient {
  constructor({
    serviceAccount,
    proxy = null,
    log = console,
    tokenUrl = DEFAULT_TOKEN_URL,
    baseUrl = DEFAULT_BASE_URL,
    fetchImpl = fetch,
    now = Date.now,
  }) {
    if (typeof serviceAccount?.private_key !== 'string' || !serviceAccount.private_key) {
      throw new Error('service account JSON has no private_key');
    }
    if (typeof serviceAccount?.client_email !== 'string' || !serviceAccount.client_email) {
      throw new Error('service account JSON has no client_email');
    }
    this.account = serviceAccount;
    this.projectId = serviceAccount.project_id ?? null;
    this.log = log;
    this.tokenUrl = tokenUrl;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.proxy = normalizeProxyUrl(proxy) ? new URL(normalizeProxyUrl(proxy)) : null;
    this.now = now;
    this.cached = null;
  }

  /**
   * A POST whose body is read as text. Plain fetch by default; through the
   * configured CONNECT proxy when Google is not directly reachable.
   */
  async request(url, init) {
    if (this.proxy) return tunnelRequest(this.proxy, url, init);
    const res = await this.fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  }

  /** A cached OAuth2 access token, refreshed shortly before it expires. */
  async accessToken() {
    const now = this.now();
    if (this.cached && this.cached.expiresAt - 120_000 > now) return this.cached.value;

    const iat = Math.floor(now / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: this.account.client_email,
        scope: SCOPE,
        aud: this.tokenUrl,
        iat,
        exp: iat + 3600,
      }),
    );
    const signature = crypto
      .createSign('RSA-SHA256')
      .update(`${header}.${claims}`)
      .sign(this.account.private_key);
    const assertion = `${header}.${claims}.${b64url(signature)}`;

    let res;
    try {
      res = await this.request(this.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
      });
    } catch (err) {
      throw new FcmError(`token endpoint unreachable: ${err.message}`);
    }
    const text = res.text;
    if (!res.ok) {
      throw new FcmError(`token endpoint ${res.status}: ${text.slice(0, 300)}`, {
        status: res.status,
        body: text,
      });
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new FcmError('token endpoint returned invalid JSON', { status: res.status, body: text });
    }
    if (typeof json.access_token !== 'string' || !json.access_token) {
      throw new FcmError('token endpoint returned no access_token', { status: res.status, body: text });
    }
    const ttl = Number(json.expires_in ?? 3600);
    this.cached = { value: json.access_token, expiresAt: now + ttl * 1000 };
    return this.cached.value;
  }

  /**
   * Send one data message to one device token. Data values are strings, as
   * FCM requires; the app decrypts them with the pairing token.
   */
  async send({ token, data, ttl = '3600s', priority = 'high' }) {
    if (!this.projectId) throw new FcmError('service account JSON has no project_id');
    const access = await this.accessToken();
    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.projectId)}/messages:send`;
    let res;
    try {
      res = await this.request(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${access}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ message: { token, data, android: { priority, ttl } } }),
      });
    } catch (err) {
      throw new FcmError(`FCM unreachable: ${err.message}`);
    }
    if (res.ok) return;
    const text = res.text;
    throw new FcmError(`FCM ${res.status}: ${text.slice(0, 300)}`, {
      status: res.status,
      body: text,
      fcmCode: fcmCodeOf(text),
    });
  }
}
