# Remote access

The bridge can expose itself through a **tunnl.gg SSH tunnel**: free, no
account, no VPN, no client to install — just the OpenSSH client that ships with
Windows 10+. The public URL is random and changes when the tunnel reconnects,
so the app also finds it through a **DuckDNS TXT record** and/or a private
**ntfy.sh** topic — stable channels that hold the current URL and the bridge's
LAN addresses, encrypted.

A Cloudflare quick tunnel (through the Aether WARP sidecar on filtered networks)
remains as the automatic fallback when tunnl.gg is unreachable, or can be
selected with `--tunnel-provider cloudflare`.

Pairing is one-time. Enter the pairing token in the app once; it then tries the
last working LAN address, the LAN addresses in the sealed record, and the
tunnel, and keeps retrying until the bridge answers. There is no URL field and
no LAN/remote switch.

Tunnel mode always forces the encrypted transport. The tunnel edge only ever
sees ciphertext.

## Start

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel
```

The default provider order is `tunnl` then `cloudflare`
(`--tunnel-provider auto`). With stable discovery (enable one, or both —
recommended):

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --ntfy
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --duckdns <name>
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --duckdns <name> --ntfy
```

### tunnl.gg SSH tunnel (default)

The bridge runs, hidden:

```bash
ssh -n -T -o BatchMode=yes -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile=<state>/tunnl/ssh-known_hosts -o ExitOnForwardFailure=yes \
    -R 80:127.0.0.1:8787 proxy.tunnl.gg output=json
```

- **Free, no account**: anonymous tunnels get a random
  `https://<words>-<hash>.tunnl.gg` URL. Limits: 5 GB/day, 2 h idle timeout,
  24 h per connection. When the connection ends the bridge reconnects and
  republishes the new URL through discovery.
- **No VPN/proxy**: plain outbound SSH on port 22 (443 also works). Nothing
  extra runs on the PC.
- **Stable URL (optional)**: register an SSH public key in a free tunnl.gg
  account and pass `--tunnel-identity <private-key>`. The bridge then connects
  as `stable@proxy.tunnl.gg` and keeps the same URL across reconnects.
- **Isolation**: the bridge uses its own known_hosts (with tunnl.gg's host key
  pinned) and an empty ssh config, and never offers your personal SSH keys.
- **Health**: the public URL is probed end to end every ~90 s; two failed
  probes in a row recycle the tunnel, and a leftover `ssh.exe` from a killed
  bridge is stopped on the next start.
- Browser navigations to the URL show tunnl.gg's one-time warning page; the
  app's requests (signed transport, SSE, uploads) pass straight through.

### Cloudflare quick tunnel (fallback or explicit)

`--tunnel-provider cloudflare` selects the quick tunnel directly; `--warp`
starts the [Aether](https://github.com/CluvexStudio/Aether) sidecar, a small
open-source WARP client, and routes the tunnel edge through it. The bridge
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
[bridge] remote URL: https://<random>.tunnl.gg
```

(or `https://<random>.trycloudflare.com` when the Cloudflare provider is used).

You never need to type that URL. Pair the app once with the pairing token
(`~/.claude-remote/token`); it resolves the current URL through discovery from
then on.

## Pairing from another network

The printed ticket is local by design: `GET /pair` and `POST /pair/redeem`
answer **403** when the request entered through the tunnel edge, so someone who
learns the tunnel URL cannot even try a code. To hand a ticket to a phone that
is not on your Wi-Fi, start the bridge with `--pair-remote`:

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp --pair-remote
```

The bridge then prints a second link on the tunnel URL, and the Windows tray's
**Anywhere** tab shows the same ticket as a QR and a copyable link. Only those
two pairing routes change: every other tunneled request still needs the signed,
sealed transport. The ticket is unchanged — a random code, valid for 30 minutes
or 5 phones, with failed attempts rate-limited per client.

One caveat belongs in this document because the rest of the transport is
end-to-end encrypted: during a remote pairing the tunnel edge necessarily
relays the ticket and the token it redeems into. That is the only moment the
edge is not looking at ciphertext. Pair on your home network when you can, and
use `--pair-remote` when the phone is already away. The pairing token itself
does not rotate; the ticket that exposed it expires on its own.

The tray reads its tickets over loopback only: `/pair/link` and `/pair/qr.png`
refuse every non-loopback client and every tunneled request, with or without
the flag.

## Stable address with DuckDNS

A DuckDNS subdomain gives the app one permanent name to remember. DuckDNS is
only a **bulletin board for the current URL**; no session data passes through
it. The record is written once at startup and refreshed every 6 hours.

1. Sign in at [duckdns.org](https://www.duckdns.org) (Google, GitHub, Twitter or
   Persona) and create a subdomain, for example `my-claude`.
2. Copy the account token shown at the top of the page.
3. Save the token locally, in `~/.claude-remote/duckdns-token` (one line), or
   export `DUCKDNS_TOKEN`. **Never commit it or paste it into an issue.**
   The name only needs TXT, so also set its IPv4 address to `192.0.2.1` (a
   documentation address) in the DuckDNS panel; the bridge pins the same value
   on every update. Otherwise DuckDNS would publish the updater's source
   address in the A record.
4. Start the bridge with `--duckdns my-claude` (the full `my-claude.duckdns.org` also
   works).
5. In the app, enter the pairing token and, optionally, `my-claude.duckdns.org`
   as the DuckDNS name — once. No URL is entered, at home or away.

How the record works:

- The TXT value is `v1.<base64url(nonce || AES-256-GCM ciphertext || tag)>`;
  the plaintext is the JSON payload `{v: 1, ts, url, lan: [...]}`.
- The key is `HKDF-SHA256(pairing token, info "rdv-v1")`; the AAD is
  `rdv-v1|<name>.duckdns.org`, so a record cannot be replayed under another
  name. A forged or stale value simply fails authentication.
- The app reads the record over DNS-over-HTTPS (`cloudflare-dns.com`, with
  `dns.google` as a fallback) and accepts the tunnel only if it is
  `https://…trycloudflare.com` or `https://…tunnl.gg`; LAN entries must be
  plain-HTTP private IPv4 origins. If several valid records exist, the newest
  `ts` wins.
- DuckDNS sees only an opaque blob; the account token never leaves the PC and
  neither the tunnel URL nor the LAN addresses are visible without the pairing
  token.

The app keeps the last LAN address that worked and tries it first, so at home
no internet is used. When it stops answering — you left home, the bridge moved
to another Wi-Fi, or the tunnel restarted — the app reads the sealed record
(at most once a minute), tries the published LAN addresses, then the tunnel,
and swaps the live client without closing the open chat. Every candidate is
checked with the authenticated `/api/ping` route first, so a stale record or a
different device is rejected. While on the tunnel it also re-probes the
remembered LAN address every 30 seconds and switches back as soon as it
answers.

Verified live on a Galaxy A73: the app read the TXT over DoH, opened the
AES-256-GCM envelope, and connected to the current tunnel with no URL entered.
The bridge sends the record as two DuckDNS updates (TXT, then the `192.0.2.1`
A-record pin), because DuckDNS ignores `txt` when `ip` is present.

Without `--duckdns`, remote auto-connection relies on `--ntfy` (or vice versa).
With neither, the app still works at home over the LAN, but it cannot discover
a changing tunnel URL.

## Stable address with ntfy.sh

ntfy.sh needs **no account and no setup**. The bridge derives a private topic
from the pairing token (12 bytes of HKDF output, `rdv-topic-v1`), publishes the
same sealed `{v, ts, url, lan}` record there, and refreshes it every 6 hours.
The free public server keeps messages for about 12 hours, so a running bridge
always leaves one readable message. A failed publish is retried right away and
then with exponential backoff (15 s up to 2 min for ntfy.sh, 30 s up to 10 min
for DuckDNS), and repeated identical failures are logged at most every few
minutes instead of flooding the bridge log.

Direct rendezvous requests try `ntfy.sh`'s addresses in parallel (happy
eyeballs) so one black-holed address does not burn the timeout. On some mobile
carriers the DPI drops Node's OpenSSL handshake to ntfy.sh while the Windows
TLS stack gets through; the bridge then falls back to the `curl.exe` bundled
with Windows 10/11 (Schannel) — still a direct request, no VPN or proxy.

- Nothing to choose in the app: both ntfy.sh and DuckDNS are read
  automatically, and either record is enough. Using both is recommended.
- The message is the same AES-256-GCM envelope as DuckDNS, with AAD
  `rdv-v1|ntfy|<topic>`; only the pairing token opens it.
- The topic is unguessable without the token. Anyone can post to a public ntfy
  topic, but forged or junk messages fail authentication and are ignored; the
  app keeps the authenticated record with the newest `ts`.
- No chat traffic passes through ntfy.sh — only the encrypted record, a few
  times a day.
- If the PC is off for more than the retention window the message expires; it
  is republished when the bridge starts again, and the app reconnects without
  any input.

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

- Plain bearer auth (the `Authorization` header or a `?token=` query) is
  accepted **only from loopback** (`127.0.0.1`), so a token sniffed on the LAN
  cannot be replayed by another host. Tunnel mode refuses it entirely; LAN and
  tunnel clients must use the signed transport.
- The app signs and encrypts every authenticated request, on the LAN as well
  as through the tunnel, so LAN-first use works against a bridge started with
  `--tunnel`.
- The pairing token doubles as a pre-shared key. Keys are derived with
  HKDF-SHA256 (`auth-v1`, `enc-v1`).
- Every request carries `X-CR-Auth: v1.<ts>.<nonce>.<hmac>` over
  `ts \n nonce \n method \n target`, with a 5-minute clock window and a replay
  cache.
- Bodies and responses are AES-256-GCM envelopes, with the request method and
  target as AAD; a ciphertext cannot be moved to another route. Sealing is
  mandatory on every signed request that carries a body — an unsealed one is
  refused — so a captured signature cannot be replayed with different
  contents by the tunnel edge or anything else on the path.
- Aether's WARP tunnel is a second, independent layer. The token never leaves
  the phone and the PC.
- DuckDNS stores only the AES-256-GCM envelope of the `{url, lan, ts}` record,
  bound to the DuckDNS name. Anyone can read the record; only the pairing token
  opens it.
- ntfy.sh stores the same envelope under a topic derived from the pairing
  token. Records cannot be moved to another topic (the AAD binds them), and
  junk is rejected by the GCM tag.
- The DuckDNS account token stays in `~/.claude-remote/duckdns-token` (or the
  environment). It is never sent to the app or published.
- Aether keeps a WARP device identity in `config-masque.toml`. Keep that file
  private and never commit it; it lives outside this repository.

## Limitations

- The tunnl.gg URL changes when the free tunnel reconnects (2 h idle, 24 h max
  connection, 5 GB/day); discovery hides that, and the bridge republishes
  immediately. A free tunnl.gg account with a registered key gives a stable URL
  (`--tunnel-identity`).
- The quick-tunnel URL changes on every restart; discovery hides that, but the
  tunnel itself is Cloudflare's testing service, with no SLA.
- DuckDNS discovery needs a free account; ntfy.sh discovery needs none but
  relies on the public server's ~12-hour cache. Without either, the app still
  works at home over the LAN, but it cannot find a changed tunnel URL when
  away. A named Cloudflare tunnel would need a paid-plan domain and is
  deliberately not used.
- A stale record (PC off) is harmless: the old URL is dead, and the app checks
  every candidate with the authenticated `/api/ping` route before switching.
- If the bridge is off for days, the app keeps retrying. When the bridge comes
  back it republishes the record (and refreshes ntfy before the old message
  expires), so no re-pairing is needed.
- The OpenSSH client is required for the tunnl.gg tunnel (bundled with Windows
  10+); `cloudflared` and Aether are external binaries for the fallback;
  none is bundled.
- Throughput and latency follow the tunnel provider; text, chat and
  notifications are fine, large file transfer is not a goal.
- If the public URL returns Cloudflare **530** right after startup, the tunnel
  is still registering; retry after a few seconds.
