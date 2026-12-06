# Remote access

The bridge can expose itself through a **Cloudflare quick tunnel**: outbound
only, no account, no server and no time limit. The public URL is random and
changes on every restart.

Tunnel mode always forces the encrypted transport. The tunnel edge only ever
sees ciphertext.

## Start

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp
```

`--warp` starts the [Aether](https://github.com/CluvexStudio/Aether) sidecar, a
small open-source WARP client, and routes the tunnel edge through it. The bridge
looks for Aether at:

1. the path passed with `--aether <path>`,
2. `$AETHER_BIN`,
3. `%LOCALAPPDATA%\AliVpnDesktop\aether\aether.exe` (AliVPN Desktop ships it),
4. `~/bin/aether(.exe)`, then `PATH`.

If you already run an HTTP CONNECT proxy that can reach Cloudflare's tunnel
edge, skip Aether:

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --tunnel-proxy 127.0.0.1:1820
```

`--tunnel-proxy` accepts `host:port`, `http://host:port`, or a URL with basic
auth. Use either `--tunnel-proxy` or `--warp`, not both.

On first connect the bridge prints:

```
[bridge] remote URL: https://<random>.trycloudflare.com
```

Enter that URL and the pairing token (`~/.claude-remote/token`) in the app.

## Why the WARP sidecar

On some networks — Iran among them — direct TLS to the tunnel edge on TCP
**7844** is dropped. Normal Cloudflare HTTPS (443) works; only the tunnel edge
port is affected. The edge addresses come from `region1/2.v2.argotunnel.com`
SRV records, and the HTTP/2 endpoint's own name, `h2.cftunnel.com`, has **no A
record** — so a TLS-sniffing proxy that re-dials the SNI name cannot connect
either.

Aether's WARP transport (MASQUE over HTTP/2 with ClientHello fragmentation)
does get through, and it exposes a local HTTP CONNECT proxy. cloudflared has no
upstream-proxy option, so the bridge runs a loopback forwarder that:

1. accepts cloudflared's edge connection on `127.0.0.1`,
2. issues `CONNECT <edge-ip>:7844` through Aether,
3. pipes bytes both ways, rotating over Cloudflare's published edge IPs.

cloudflared is started with `--edge 127.0.0.1:<forwarder> --protocol http2`.
The edge IP is never rewritten, which matters: an SNI-based proxy would try to
dial the nonexistent `h2.cftunnel.com`.

No Cloudflare account, domain or payment is involved. WARP is free, and quick
tunnels have no time limit.

## Security

- Tunnel mode **refuses bearer auth**; signed requests are mandatory.
- The pairing token doubles as a pre-shared key. Keys are derived with
  HKDF-SHA256 (`auth-v1`, `enc-v1`).
- Every request carries `X-CR-Auth: v1.<ts>.<nonce>.<hmac>` over
  `ts \n nonce \n method \n target`, with a 5-minute clock window and a replay
  cache.
- Bodies and responses are AES-256-GCM envelopes, with the request method and
  target as AAD; a ciphertext cannot be moved to another route.
- Aether's WARP tunnel is a second, independent layer. The token never leaves
  the phone and the PC.
- Aether keeps a WARP device identity in `config-masque.toml`. Keep that file
  private and never commit it; it lives outside this repository.

## Limitations

- The URL changes on every restart. A stable hostname needs a named Cloudflare
  tunnel (account + domain), which this project deliberately avoids.
- `cloudflared` and Aether are external binaries; neither is bundled.
- Throughput and latency follow the WARP exit; text, chat and notifications are
  fine, large file transfer is not a goal.
- If the public URL returns Cloudflare **530** right after startup, the tunnel
  is still registering; retry after a few seconds.
