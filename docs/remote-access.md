# Remote access

The bridge can expose itself through a **Cloudflare quick tunnel**: outbound
only, no account, no server and no time limit. The public URL is random and
changes on every restart, so the app can also find it through a **DuckDNS TXT
record** or a private **ntfy.sh** topic — a stable channel that holds the
current URL, encrypted.

Tunnel mode always forces the encrypted transport. The tunnel edge only ever
sees ciphertext.

## Start

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp
```

With stable discovery (pick one, or use both so the app can choose):

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp --ntfy
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp --duckdns <name>
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp --duckdns <name> --ntfy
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

## Stable address with DuckDNS

A DuckDNS subdomain gives the app one permanent name to remember. DuckDNS is
only a **bulletin board for the current URL**; no session data passes through
it. The record is written once at startup and refreshed every 6 hours.

1. Sign in at [duckdns.org](https://www.duckdns.org) (Google, GitHub, Twitter or
   Persona) and create a subdomain, for example `cr-ali`.
2. Copy the account token shown at the top of the page.
3. Save the token locally, in `~/.claude-remote/duckdns-token` (one line), or
   export `DUCKDNS_TOKEN`. **Never commit it or paste it into an issue.**
   The name only needs TXT, so also set its IPv4 address to `192.0.2.1` (a
   documentation address) in the DuckDNS panel; the bridge pins the same value
   on every update. Otherwise DuckDNS would publish the updater's source
   address in the A record.
4. Start the bridge with `--duckdns cr-ali` (the full `cr-ali.duckdns.org` also
   works).
5. In the app, keep the LAN URL if you have one, enter `cr-ali.duckdns.org` as
   the DuckDNS name, and use the usual pairing token.

How the record works:

- The TXT value is `v1.<base64url(nonce || AES-256-GCM ciphertext || tag)>`.
- The key is `HKDF-SHA256(pairing token, info "rdv-v1")`; the AAD is
  `rdv-v1|<name>.duckdns.org`, so a record cannot be replayed under another
  name. A forged or stale value simply fails authentication.
- The app reads the record over DNS-over-HTTPS (`dns.google`, with Cloudflare
  as a fallback) and accepts the URL only if it is `https://…trycloudflare.com`.
- DuckDNS sees only an opaque blob; the account token never leaves the PC and
  the tunnel URL is not visible to anyone without the pairing token.

The app prefers a saved LAN URL when it answers. If it stops answering — you
left home, or the tunnel restarted and the URL changed — the app re-resolves the
DuckDNS name at most once a minute, pings the new URL, and swaps it in without
closing the open chat. It tries `dns.google` first and falls back to
`cloudflare-dns.com`; on networks where the first is blocked the fallback is
used automatically.

Verified live on a Galaxy A73: the app read the TXT over DoH, opened the
AES-256-GCM envelope, and connected to the current tunnel with an empty URL
field. The bridge sends the record as two DuckDNS updates (TXT, then the
`192.0.2.1` A-record pin), because DuckDNS ignores `txt` when `ip` is present.

Without `--duckdns`, the app still works: enter the printed URL manually and
update it after each bridge restart.

## Stable address with ntfy.sh

ntfy.sh needs **no account and no setup**. The bridge derives a private topic
from the pairing token (12 bytes of HKDF output, `rdv-topic-v1`), publishes the
encrypted tunnel URL there, and refreshes it every 6 hours. The free public
server keeps messages for about 12 hours, so a running bridge always leaves one
readable message; failed publishes retry after a minute.

- In the app choose **ntfy** under *Discovery*; no name or extra field is
  needed. Both ends derive the same topic from the pairing token.
- The message is the same AES-256-GCM envelope as DuckDNS, with AAD
  `rdv-v1|ntfy|<topic>`; only the pairing token opens it.
- The topic is unguessable without the token. Anyone can post to a public ntfy
  topic, but forged or junk messages fail authentication and are ignored.
- No chat traffic passes through ntfy.sh — only the encrypted URL, a few times
  a day.
- If the PC is off for more than the retention window the message expires; it
  is republished when the bridge starts again.
- `--ntfy` can be combined with `--duckdns`; the app chooses which one to read
  in its Discovery setting.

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
- The app signs and encrypts every authenticated request, on the LAN as well
  as through the tunnel, so LAN-first use works against a bridge started with
  `--tunnel`.
- The pairing token doubles as a pre-shared key. Keys are derived with
  HKDF-SHA256 (`auth-v1`, `enc-v1`).
- Every request carries `X-CR-Auth: v1.<ts>.<nonce>.<hmac>` over
  `ts \n nonce \n method \n target`, with a 5-minute clock window and a replay
  cache.
- Bodies and responses are AES-256-GCM envelopes, with the request method and
  target as AAD; a ciphertext cannot be moved to another route.
- Aether's WARP tunnel is a second, independent layer. The token never leaves
  the phone and the PC.
- DuckDNS stores only the AES-256-GCM envelope of the tunnel URL, bound to the
  DuckDNS name. Anyone can read the record; only the pairing token opens it.
- ntfy.sh stores the same envelope under a topic derived from the pairing
  token. Messages cannot be moved to another topic (the AAD binds them), and
  junk is rejected by the GCM tag.
- The DuckDNS account token stays in `~/.claude-remote/duckdns-token` (or the
  environment). It is never sent to the app or published.
- Aether keeps a WARP device identity in `config-masque.toml`. Keep that file
  private and never commit it; it lives outside this repository.

## Limitations

- The quick-tunnel URL changes on every restart; DuckDNS discovery hides that,
  but the tunnel itself is Cloudflare's testing service, with no SLA.
- DuckDNS discovery needs a free account; ntfy.sh discovery needs none but
  relies on the public server's ~12-hour cache. Without either, re-enter the
  URL after a restart. A named Cloudflare tunnel would need a paid-plan domain
  and is deliberately not used.
- A stale TXT record (PC off) is harmless: the old URL is dead, and the app
  checks the new URL with a health request before switching.
- `cloudflared` and Aether are external binaries; neither is bundled.
- Throughput and latency follow the WARP exit; text, chat and notifications are
  fine, large file transfer is not a goal.
- If the public URL returns Cloudflare **530** right after startup, the tunnel
  is still registering; retry after a few seconds.
