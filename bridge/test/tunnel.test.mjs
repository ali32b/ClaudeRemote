import assert from 'node:assert/strict';
import test from 'node:test';
import { quickTunnelUrlFrom } from '../src/tunnel.mjs';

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
