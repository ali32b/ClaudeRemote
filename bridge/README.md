# ClaudeRemote bridge

A tiny local service that lets the ClaudeRemote Android app see and message the
Code sessions running in Claude Desktop, Codex Desktop, and OpenCode.

- **No dependencies** — plain Node.js 20+, built-in `http` only.
- **Localhost by default** — `--lan` exposes it on your network, still behind
  the pairing token (signed requests).
- **Read-only unless you send** — it never starts or stops sessions and never
  returns inbox paths or tokens. The only configuration write is the one-key,
  user-confirmed cross-session opt-in described below.

## Run

```bash
node bridge/bin/claude-remote-bridge.mjs            # http://127.0.0.1:8787
node bridge/bin/claude-remote-bridge.mjs --lan      # reachable on your LAN
```

`--codex-dir <path>` points at a different Codex data directory (default
`$CODEX_HOME` or `~/.codex`). A missing directory simply contributes no Codex
sessions.

`--codex-bin <path>` overrides the Codex engine executable (also `$CODEX_BIN`).
By default the bridge uses the `codex.exe` bundled with the Codex Windows app
(or `Codex.app` on macOS), then falls back to `codex` on `PATH` — no separate
CLI install is needed when the desktop app is installed.

First run creates a pairing token in `~/.claude-remote/token` and prints it
once. Send it on every request:

```bash
curl -H "Authorization: Bearer <token>" http://127.0.0.1:8787/api/sessions
```

Plain bearer (header or `?token=`) is accepted **only from loopback** — it is a
convenience for curl on the same machine. Any client reaching the bridge over
the LAN or a tunnel must use the signed transport (`X-CR-Auth` plus AES-256-GCM
bodies); the Android app does that on every path.

## Start at login

Windows — a per-user sign-in task, no administrator rights:

```powershell
powershell -ExecutionPolicy Bypass -File bridge\autostart\install-windows.ps1
```

It starts `start-bridge.cmd` in the background at sign-in and keeps everything
the bridge prints (the pairing code included) in
`%LOCALAPPDATA%\ClaudeRemote\bridge.log`.
Options come from `bridge\run.args`, exactly like a manual start. Remove it
with `bridge\autostart\uninstall-windows.ps1`.

macOS — a LaunchAgent:

```bash
sh bridge/autostart/install-macos.sh
```

The generated launcher pins the `node` found on your PATH (launchd cannot see
Homebrew) and logs to `~/Library/Logs/ClaudeRemoteBridge.log`. Remove it with
`sh bridge/autostart/uninstall-macos.sh`.

On both systems the bridge refuses a second instance for the same state
directory, so the sign-in copy leaves quietly whenever a bridge you started by
hand is already running.

## Remote (outbound tunnel)

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp
```

Starts a Cloudflare quick tunnel and reaches its edge through the bundled
Aether WARP sidecar — the path that works on networks where the edge port is
blocked. An existing HTTP CONNECT proxy works too:
`--tunnel --tunnel-proxy 127.0.0.1:1820`. See
[`docs/remote-access.md`](../docs/remote-access.md) for the architecture,
security details and limitations.

Tunnel mode implies `--require-signed`: plain bearer auth is refused entirely;
requests are HMAC-signed and bodies are AES-256-GCM envelopes keyed from the
pairing token. (Even without the tunnel, bearer works only from loopback, so a
LAN client always signs.) The Android app always uses this signed transport, so
the same client works locally and remotely. The public URL changes on every
restart.

To let the app find the new URL automatically, add a free DuckDNS name:

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp --duckdns <name>
```

Save the DuckDNS account token in `~/.claude-remote/duckdns-token` (or set
`DUCKDNS_TOKEN`); it never leaves this machine. The bridge writes the current
tunnel URL there encrypted with the pairing token, so the public TXT record
cannot be read without it. Details: [`docs/remote-access.md`](../docs/remote-access.md).

Or use ntfy.sh, which needs no account:

```bash
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --warp --ntfy
```

The topic is derived from the pairing token, and the same encrypted record is
posted there (the free server keeps it for about 12 hours; the bridge refreshes
every 6). `--ntfy` and `--duckdns` can be combined — the app reads both
automatically, so using both is the most reliable setup.

The sealed record is JSON — `{v, ts, url, lan}` — holding the tunnel URL and
the bridge's current LAN origins (up to three, when started with `--lan`).
That is what makes pairing one-time: the app remembers the token, tries the
last working LAN address, then the published LAN addresses, then the tunnel,
and keeps retrying until the bridge is back. It never asks for a URL.

## Instant push (optional)

The phone can sleep completely between notifications. Save a Firebase
service-account key at `~/.claude-remote/fcm-service-account.json` (or pass
`--fcm <path>`) and restart the bridge: the existing one-second session
watcher notices `busy → idle` and sends one small data message to every
registered phone. The payload is sealed with the pairing token and is
data-only, so the session name never leaves the two machines in the clear.
The phone registers its FCM token through the signed transport; no polling
runs on the phone in the background. `--no-push` turns sending off without
removing the key.

Create the key once in the Firebase console (Project settings → Service
accounts → Generate new private key). It is a secret: keep it in
`~/.claude-remote/`, never in this repository.

If Google is blocked on the bridge's network, pass an HTTP CONNECT proxy with
`--fcm-proxy 127.0.0.1:3066` (or set `FCM_PROXY`). Only the FCM OAuth and send
requests go through it; every other bridge request stays direct.

## API

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | liveness, no auth |
| GET | `/api/ping` | authenticated no-op probe (candidate selection) |
| GET | `/api/sessions` | live sessions (id, name, cwd, busy/idle) |
| GET | `/api/folders?path=…` | browse folders for the New session sheet (subfolders, parent, roots) |
| GET | `/api/folders/recent` | recent Claude, Codex and OpenCode workspaces |
| POST | `/api/sessions` `{"kind":"codex","directory":"…","title":"…","message":"…"}` | start a new session (`kind`: claude, codex or opencode; `message` is required for Codex) |
| GET | `/api/sessions/:id` | one session |
| GET | `/api/sessions/:id/transcript?offset=0&limit=200` | incremental transcript tail |
| GET | `/api/sessions/:id/transcript?before=<cursor>&limit=200` | one page of older history (backwards from a cursor) |
| POST | `/api/sessions/:id/message` `{"text":"…"}` | deliver a message; returns `{ok, delivery, inbound}` |
| POST | `/api/settings/peer-inbound` `{"value":"accept","sessionId":"…"}` | one-key opt-in for direct cross-session delivery |
| POST | `/api/push/register` `{"fcmToken":"…"}` | register a phone for instant push (idempotent) |
| POST | `/api/push/unregister` `{"fcmToken":"…"}` | forget a phone |
| GET | `/api/push` | push status `{ready, devices}` |
| GET | `/api/events?token=…` | SSE: `sessions` events on change, heartbeat |

Claude session ids are plain. Codex and OpenCode sessions are addressed as
`codex:<thread>` and `opencode:<id>`.

Transcript reads are incremental: pass the returned `nextOffset` back as
`offset` to get only new entries. If `size` shrinks, the source was replaced or
truncated — restart from `offset=0`.

Claude's offsets are byte cursors; Codex's are entry indexes (its `before`
cursor is an entry index too); OpenCode pages inside its service. The app
treats each cursor as opaque, so one client works with all three.

Each entry has a flat `text` plus typed `blocks` (`text`, `tool_use` with a
tool `name` and call `id`, or `tool_result`) so clients can render prose, code
and tool calls the way the Code tab does.

**Task list.** The Code tab records its checklist as repeated
`mcp__ccd_turn__update_plan` (or `TodoWrite`) tool calls. The bridge lifts the
items out of those calls instead of leaking them as tool cards: the newest one
per session is returned as a top-level `plan` (`{items:[{content,status}],
scope}`) on every transcript response, and the raw calls and their results are
filtered out of `entries`. The first open scans a wider tail so the checklist
appears even in a long session.

Codex's `update_plan` calls are lifted the same way once
`[tools.update_plan] enabled = true` is set in Codex's config. A call the
runtime rejects (for example `unsupported call: update_plan`) is ignored, so it
never freezes a stale checklist on the phone.

To open a long session at the live end, request `offset=-1`: the newest
`limit` entries are returned (scanned backwards from the end of the file) and
`nextOffset` is the current file size, so the next call continues with
`readFrom`.

**Questions.** A turn's question box is recorded in the transcript too:

- `mcp__ccd_turn__wrap_up` becomes a `turn` block (`{ask, actions:[{label,
  action}], blocked}`) and is drawn as a question card with answer buttons.
  Calls with no `ask` are internal and filtered out; the tool result text is
  always filtered out.
- `AskUserQuestion` becomes an `ask` block (`{questions:[{question, header,
  multiSelect, options:[{label, description}]}]}`), drawn as the multiple-choice
  card the Code tab shows.

**File edits.** An `Edit`, `MultiEdit`, `Write` or `NotebookEdit` call carries
an `edit` object: `{file, path, added, removed, lines:[{t,text}],
truncated}` where `t` is `' '` (context), `'-'` (removed) or `'+'` (added).
The common head and tail are trimmed with two lines of context kept, so the
app can draw the Code tab's "Edited README.md +11 -4" card and its colored
hunk without diffing anything itself. A `Write` reads as pure addition.

**Older history.** Every transcript response carries `beforeOffset`, a cursor
for the page just before what it returned (`0` at the start of the session).
Request it with `before=<cursor>` to walk backwards through a long
session; that page also carries its own `beforeOffset`, so the calls tile the
transcript without gaps. Task-list and wrap-up bookkeeping is updated from
these pages too, but an older checklist never replaces the newest cached one.

## Codex Desktop

Codex (the ChatGPT desktop app's Codex panel, and the `codex` CLI) keeps every
thread as an append-only JSONL rollout under
`<codex>/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl`. A forked thread
gets a second file that shares the thread id and carries only its tail; the
bridge merges the files by each record's global ordinal. Threads appear as
`kind:"codex"` with a `codex:<thread>` id, named from Codex's
`session_index.jsonl` (or the first prompt), and are tailed read-only.
Messages, reasoning, tool calls/results, `apply_patch` edits, plans, compaction
markers and inline images map to the same `entries` shape as Claude's. The
harness's own user turns (environment context, AGENTS.md) are filtered out.

The bridge talks to the engine bundled with the desktop app (or `--codex-bin`,
`$CODEX_BIN`, or a CLI on `PATH`). A busy thread is sent with
`codex queue --thread <thread> --message <text>`, which hands the prompt to the
running Codex app server exactly like typing in the desktop. An idle thread is
resumed headlessly with `codex exec resume`; if the desktop app's writer lock
rejects that resume, the bridge falls back to `codex queue` so the message is
not lost. New Codex threads can be started from the phone with a chosen folder
and first message. Codex has no question-form route, so `/form` stays
OpenCode-only. A started turn whose rollout has been quiet for 30 minutes no
longer reads as working (the app can be closed mid-run).

## Sending and the cross-session gate

Claude Code treats an inbox message from the bridge as a message from another
session, and its `crossSessionInbound` setting decides what happens: `"accept"`
delivers it, `"hold"` parks it behind a review card, `"refuse"` drops it. When
the setting is unset, delivery depends on the session's permission mode — a
`bypassPermissions` session holds it. The Desktop Code tab does not always show
that review card, so a prompt can silently go nowhere even though the socket
accepted it.

The bridge computes the effective policy — managed policy first, then the
repository's `.claude` settings, then the user's explicit value, then mode
parity — and attaches it to session and transcript responses as `inbound`:
`{value, source, mode, autoDelivery, reason}`. Sending returns
`{ok, delivery: "direct" | "held", inbound}`, so the app can say which happened.

When the gate would hold messages, the app shows a **Delivery held** banner.
Its confirmed **Enable auto-delivery** action calls
`/api/settings/peer-inbound`, which writes exactly one key —
`crossSessionInbound: "accept"` — to `~/.claude/settings.json`, preserving every
other key. Managed (`hold`/`refuse`) or repository policy still wins; the
response reports that instead. Remove the key to undo the opt-in.

## Notes

- A session's peer token is read from `~/.claude/sessions/<pid>.<hash>.key` at
  send time and is never logged or exposed.
- The inbox protocol is undocumented and may change; see
  [`docs/protocol.md`](../docs/protocol.md).
- Injected messages count toward model usage and cannot approve permissions.
