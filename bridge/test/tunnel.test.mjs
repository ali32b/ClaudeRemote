import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  parseQuickTunnelProvision,
  provisionQuickTunnel,
  provisionQuickTunnelWithFallback,
  quickTunnelArgs,
  quickTunnelUrlFrom,
  tunnelReady,
  waitForTunnelReady,
  watchTunnelHealth,
} from '../src/tunnel.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PROVISION_OK = {
  success: true,
  result: { id: 'tun-1', name: 'qt-abc', hostname: 'silly-otter-notes.trycloudflare.com', account_tag: 'acct', secret: 'c2VjcmV0' },
};

test('finds the quick tunnel URL in the banner', () => {
  const text = [
    'INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
    'INF |  https://indianapolis-combined-departments-fly.trycloudflare.com                           |',
  ].join('\n');
  assert.equal(
    quickTunnelUrlFrom(text),
    'https://indianapolis-combined-departments-fly.trycloudflare.com',
  );
});

test('never mistakes the Cloudflare API host for a tunnel', () => {
  const text = [
    'ERR Failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel":',
    'dial tcp: lookup api.trycloudflare.com: no such host',
  ].join('\n');
  assert.equal(quickTunnelUrlFrom(text), null);
});

test('skips an API URL and still finds the real tunnel after it', () => {
  const text =
    'Post "https://api.trycloudflare.com/tunnel" failed\n' +
    'INF |  https://silly-otter-notes.trycloudflare.com  |';
  assert.equal(quickTunnelUrlFrom(text), 'https://silly-otter-notes.trycloudflare.com');
});

test('the reserved hosts alone are not a tunnel URL', () => {
  assert.equal(quickTunnelUrlFrom('see https://www.trycloudflare.com and https://docs.trycloudflare.com'), null);
});

test('tunnelReady follows cloudflared /ready', async () => {
  let status = 200;
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/ready' ? status : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status, readyConnections: status === 200 ? 1 : 0 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await tunnelReady(url), true);
    status = 503;
    assert.equal(await tunnelReady(url), false);
    assert.equal(await tunnelReady('http://127.0.0.1:1', 300), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('watchTunnelHealth recycles a tunnel stuck at zero ready connections', async () => {
  let calls = 0;
  let probes = 0;
  const stop = watchTunnelHealth({
    metricsUrl: 'http://metrics',
    intervalMs: 10,
    unhealthyAfterMs: 25,
    probe: async () => {
      probes += 1;
      return false;
    },
    onUnhealthy: () => {
      calls += 1;
    },
    log: { warn() {} },
  });
  await sleep(160);
  assert.equal(calls, 1);
  const seen = probes;
  await sleep(60);
  assert.equal(probes, seen, 'stops probing after calling onUnhealthy');
  stop();
});

test('watchTunnelHealth resets its timer whenever the tunnel is ready', async () => {
  let healthy = false;
  let calls = 0;
  const stop = watchTunnelHealth({
    metricsUrl: 'http://metrics',
    intervalMs: 15,
    unhealthyAfterMs: 60,
    probe: async () => healthy,
    onUnhealthy: () => {
      calls += 1;
    },
    log: { warn() {} },
  });
  await sleep(35);
  healthy = true;
  await sleep(70);
  assert.equal(calls, 0, 'a ready probe clears the failure window');
  healthy = false;
  await sleep(200);
  assert.equal(calls, 1);
  stop();
});

test('parses a quick tunnel provisioning reply into a URL and token', () => {
  const { url, token } = parseQuickTunnelProvision(200, {}, JSON.stringify(PROVISION_OK));
  assert.equal(url, 'https://silly-otter-notes.trycloudflare.com');
  assert.deepEqual(JSON.parse(Buffer.from(token, 'base64').toString('utf8')), {
    a: 'acct',
    t: 'tun-1',
    s: 'c2VjcmV0',
  });
});

test('provisioning errors carry the status and Retry-After', () => {
  assert.throws(
    () => parseQuickTunnelProvision(429, { 'retry-after': '120' }, ''),
    (err) => err.status === 429 && err.retryAfterMs === 120_000,
  );
  assert.throws(() => parseQuickTunnelProvision(200, {}, 'not json'), /invalid JSON/);
  assert.throws(
    () => parseQuickTunnelProvision(200, {}, JSON.stringify({ success: true, result: { hostname: 'api.trycloudflare.com' } })),
    /incomplete/,
  );
});

test('token-mode cloudflared args keep global flags before run', () => {
  const args = quickTunnelArgs({ port: 8787, edgeAddress: '127.0.0.1:5555', metricsPort: 6000, token: 'tok' });
  assert.ok(args.indexOf('--protocol') < args.indexOf('run'));
  assert.ok(args.includes('http2'));
  assert.ok(args.indexOf('--edge') < args.indexOf('run'));
  assert.ok(args.indexOf('--metrics') < args.indexOf('run'));
  assert.equal(args[args.indexOf('--edge') + 1], '127.0.0.1:5555');
  assert.equal(args[args.indexOf('--url') + 1], 'http://127.0.0.1:8787');
  assert.equal(args[args.indexOf('--token') + 1], 'tok');
  assert.ok(args.includes('run'));
});

test('provisioning tries each proxy then falls back to direct', async () => {
  const calls = [];
  const request = async (proxy, _url, options) => {
    calls.push({ proxy, method: options.method });
    if (proxy === 'http://bad') throw new Error('connect ECONNREFUSED');
    if (proxy === 'http://limited') return { status: 429, headers: { 'retry-after': '300' }, body: '' };
    return { status: 200, headers: {}, body: JSON.stringify(PROVISION_OK) };
  };
  const ok = await provisionQuickTunnelWithFallback({
    proxies: ['http://bad', 'http://limited', 'http://good'],
    request,
    log: { warn() {} },
  });
  assert.equal(ok.url, 'https://silly-otter-notes.trycloudflare.com');
  assert.deepEqual(calls.map((c) => c.proxy), ['http://bad', 'http://limited', 'http://good']);
  assert.ok(calls.every((c) => c.method === 'POST'));

  // All routes refused: the longest Retry-After wins so the caller backs off.
  const failing = async (proxy) => {
    if (proxy === 'http://limited') return { status: 429, headers: { 'retry-after': '300' }, body: '' };
    throw new Error('down');
  };
  await assert.rejects(
    provisionQuickTunnelWithFallback({ proxies: ['http://limited', 'http://dead'], request: failing, log: { warn() {} } }),
    (err) => err.status === 429 && err.retryAfterMs === 300_000,
  );
  // Direct is tried last even when every proxy fails.
  const directCalls = [];
  await assert.rejects(
    provisionQuickTunnelWithFallback({
      proxies: ['http://dead'],
      request: async (proxy) => {
        directCalls.push(proxy);
        throw new Error('no route');
      },
      log: { warn() {} },
    }),
    /no route/,
  );
  assert.deepEqual(directCalls, ['http://dead', null]);
});

test('provisionQuickTunnel sends a JSON POST and returns the parsed result', async () => {
  let seen = null;
  const result = await provisionQuickTunnel({
    request: async (proxy, url, options) => {
      seen = { proxy, url, options };
      return { status: 200, headers: {}, body: JSON.stringify(PROVISION_OK) };
    },
  });
  assert.equal(result.url, 'https://silly-otter-notes.trycloudflare.com');
  assert.equal(seen.proxy, null);
  assert.equal(seen.url, 'https://api.trycloudflare.com/tunnel');
  assert.equal(seen.options.body, '{}');
  assert.equal(seen.options.headers['content-type'], 'application/json');
});

test('waitForTunnelReady waits for a ready edge and gives up if the process dies', async () => {
  let probes = 0;
  const ready = await waitForTunnelReady('http://metrics', {
    intervalMs: 5,
    timeoutMs: 1_000,
    probe: async () => ++probes >= 3,
  });
  assert.equal(ready, true);
  assert.equal(probes, 3);

  let alive = true;
  const result = await waitForTunnelReady('http://metrics', {
    intervalMs: 5,
    timeoutMs: 1_000,
    probe: async () => {
      alive = false;
      return false;
    },
    isAlive: () => alive,
  });
  assert.equal(result, false);
});

test('watchTunnelHealth can be stopped before it fires, and is inert without metrics', async () => {
  let calls = 0;
  const stop = watchTunnelHealth({
    metricsUrl: 'http://metrics',
    intervalMs: 10,
    unhealthyAfterMs: 10,
    probe: async () => false,
    onUnhealthy: () => {
      calls += 1;
    },
    log: { warn() {} },
  });
  stop();
  await sleep(60);
  assert.equal(calls, 0);

  let probed = 0;
  const inert = watchTunnelHealth({
    metricsUrl: null,
    probe: async () => {
      probed += 1;
      return false;
    },
    onUnhealthy: () => {
      calls += 1;
    },
  });
  await sleep(40);
  inert();
  assert.equal(probed, 0);
  assert.equal(calls, 0);
});
