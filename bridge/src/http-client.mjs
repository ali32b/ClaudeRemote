import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

/**
 * Small HTTP(S) client for rendezvous publishing and tunnel health probes.
 *
 * Node's fetch (undici) connects to a multi-address host one address at a time
 * and can spend the whole connect timeout on a black-holed address. node:http(s)
 * with autoSelectFamily staggers connection attempts across the resolved
 * addresses (happy eyeballs), so a dead address only costs a few hundred ms.
 *
 * On some mobile carriers the DPI drops OpenSSL handshakes to ntfy.sh while the
 * Windows TLS stack (Schannel) gets through. When Node's request fails or its
 * TLS handshake stalls, requestUrl falls back to the curl.exe that ships with
 * Windows 10/11, which uses Schannel — still a direct connection, no proxy or
 * VPN. Elsewhere the fallback is simply unavailable and errors surface as-is.
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 3_500;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function headerValue(headers, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function withoutHeaders(headers, names) {
  const drop = new Set(names.map((name) => name.toLowerCase()));
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (!drop.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

function timeoutError(message) {
  const err = new Error(message);
  err.code = 'ETIMEDOUT';
  return err;
}

/** The curl.exe bundled with Windows, or null when it is not there. */
export function findSystemCurl() {
  const configured = process.env.CLAUDE_REMOTE_CURL;
  if (configured && fs.existsSync(configured)) return configured;
  if (process.platform !== 'win32') return null;
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', 'curl.exe');
  return fs.existsSync(candidate) ? candidate : null;
}

function sendOnce(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  connectTimeoutMs = timeoutMs,
  autoSelectFamilyAttemptTimeout = 300,
} = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const lib = target.protocol === 'http:' ? http : https;
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error(`unsupported protocol: ${target.protocol}`));
      return;
    }
    const payload = body == null
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(String(body), 'utf8');
    const allHeaders = { 'user-agent': 'claude-remote-bridge', ...headers };
    if (payload && headerValue(allHeaders, 'content-length') === undefined) {
      allHeaders['content-length'] = String(payload.length);
    }
    let settled = false;
    let timer = null;
    let connectTimer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(connectTimer);
      fn(value);
    };
    const req = lib.request({
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      method,
      headers: allHeaders,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy(new Error('response body too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        finish(resolve, {
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', (err) => finish(reject, err));
    });
    timer = setTimeout(() => {
      const err = timeoutError(`request timed out after ${timeoutMs}ms`);
      req.destroy(err);
      finish(reject, err);
    }, timeoutMs);
    timer.unref?.();
    // A filtered network can accept the TCP connection and then drop the TLS
    // handshake. Give connection + TLS a shorter deadline than the whole
    // request so requestUrl can switch to the fallback transport quickly.
    connectTimer = setTimeout(() => {
      const err = timeoutError(`connection timed out after ${connectTimeoutMs}ms`);
      req.destroy(err);
      finish(reject, err);
    }, connectTimeoutMs);
    connectTimer.unref?.();
    const connected = () => clearTimeout(connectTimer);
    req.on('socket', (socket) => {
      if (!socket.connecting) {
        // Reused keep-alive socket: already connected.
        connected();
        return;
      }
      const ready = target.protocol === 'https:' ? 'secureConnect' : 'connect';
      socket.once(ready, connected);
      socket.once('close', connected);
    });
    req.on('error', (err) => finish(reject, err));
    if (payload) req.write(payload);
    req.end();
  });
}

function parseCurlDump(raw) {
  let split = raw.indexOf('\r\n\r\n');
  let separator = 4;
  const lf = raw.indexOf('\n\n');
  if (split === -1 || (lf !== -1 && lf < split)) {
    split = lf;
    separator = 2;
  }
  if (split === -1) return { status: 0, headers: {}, body: raw };
  const head = raw.slice(0, split).split(/\r?\n/);
  const status = Number(head[0]?.trim().split(/\s+/)[1] || 0);
  const headers = {};
  for (const line of head.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status, headers, body: raw.slice(split + separator) };
}

/**
 * Same request through Windows curl.exe (Schannel TLS). Headers are dumped
 * ahead of the body with `-D - -o -` and parsed back into { status, headers,
 * body }. The body goes over stdin so secrets never appear on the command line.
 */
export function requestWithCurl(curlPath, targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error(`unsupported protocol: ${target.protocol}`));
      return;
    }
    const args = [
      '-sS',
      '--max-time', (Math.max(1, timeoutMs) / 1000).toFixed(1),
      '-D', '-',
      '-o', '-',
      '-X', String(method).toUpperCase(),
    ];
    let hasBody = body != null;
    const payload = hasBody ? Buffer.from(String(body), 'utf8') : null;
    for (const [key, value] of Object.entries(headers || {})) {
      if (key.toLowerCase() === 'content-length') continue;
      args.push('-H', `${key}: ${value}`);
    }
    if (hasBody) {
      args.push('-H', 'Expect:');
      args.push('--data-binary', '@-');
    }
    args.push(targetUrl);
    let settled = false;
    const chunks = [];
    const errors = [];
    let size = 0;
    const child = spawn(curlPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(reject, timeoutError(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs + 500);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES + 64 * 1024) {
        try { child.kill(); } catch {}
        finish(reject, new Error('response body too large'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => errors.push(chunk));
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = Buffer.concat(errors).toString('utf8').trim();
        const err = new Error(`curl failed (exit ${code})${detail ? `: ${detail}` : ''}`);
        err.code = 'ECURL';
        finish(reject, err);
        return;
      }
      finish(resolve, parseCurlDump(Buffer.concat(chunks).toString('utf8')));
    });
    if (hasBody && payload) child.stdin.end(payload);
    else child.stdin.end();
  });
}

async function requestVia(targetUrl, options, transport) {
  let url = new URL(targetUrl);
  let method = String(options.method || 'GET').toUpperCase();
  let headers = { ...(options.headers || {}) };
  let body = options.body ?? null;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  for (let hop = 0; ; hop += 1) {
    const transportOptions = { ...options, method, headers, body };
    const res = await transport(url.toString(), transportOptions);
    const location = res.headers?.location;
    const redirect = [301, 302, 303, 307, 308].includes(res.status);
    if (!redirect || !location || hop >= maxRedirects) return res;
    url = new URL(String(location), url);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = null;
      headers = withoutHeaders(headers, ['content-type', 'content-length']);
    }
  }
}

/**
 * Request a URL and return `{ status, headers, body }`. Follows a few
 * redirects like fetch did; GETs and POSTs keep working across them. Tries the
 * happy-eyeballs Node client first, then Windows curl.exe when the handshake
 * fails or stalls. Pass `curl: false` to disable the fallback.
 */
export async function requestUrl(targetUrl, options = {}) {
  const curl = options.curl === undefined ? findSystemCurl() : options.curl;
  const connectTimeoutMs = options.connectTimeoutMs
    ?? (curl ? DEFAULT_CONNECT_TIMEOUT_MS : (options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  try {
    return await requestVia(targetUrl, { ...options, connectTimeoutMs }, (url, opts) => sendOnce(url, opts));
  } catch (err) {
    if (!curl) throw err;
    return requestVia(targetUrl, options, (url, opts) => requestWithCurl(curl, url, opts));
  }
}
