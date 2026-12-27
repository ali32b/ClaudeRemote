import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { quickTunnelUrlFrom, tunnelReady, watchTunnelHealth } from '../src/tunnel.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
