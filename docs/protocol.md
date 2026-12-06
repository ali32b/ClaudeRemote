# Inbox protocol (verified)

> **Status:** verified end-to-end on Claude Code **2.1.330 / Windows 11** (2026-12-06)
> against a disposable background session. This is *undocumented internal behavior*
> and may change between Claude Code versions. Nothing here involves patching,
> injecting into a running process, or modifying Claude's installation.

## What a session exposes

A live Claude Code session (including every Claude Desktop **Code** tab session,
`entrypoint: "claude-desktop-3p"`) registers a small record:

```
~/.claude/sessions/<pid>.json          # pid, sessionId, cwd, name, status, messagingSocketPath, …
~/.claude/sessions/<pid>.<64hex>.key   # {"peerToken":"<32 hex>","procStartFt":"…","pidDomain":"…"}
```

* `status` is `busy` or `idle` — usable as a live “is it working / waiting for you?”
  signal without any IPC.
* `messagingSocketPath` is a named pipe on Windows
  (`\\.\pipe\LOCAL\cc-msg-<32 hex>`) and a Unix domain socket on macOS/Linux.
* The **`peerToken`** in the `.key` file is the token peers must present. It is
  machine-local and readable by the same user — treat it as a secret and never
  send it anywhere, log it, or commit it.

## Wire format

Connect to `messagingSocketPath` and write newline-terminated JSON lines:

```
{"type":"auth","token":"<peerToken of the TARGET session>"}\n
{"type":"user","message":{"role":"user","content":"<text>"}}\n
```

Observed behavior:

| Situation | Result |
|---|---|
| correct token | connection stays open |
| wrong/absent token | server closes the connection within ~30 ms |
| no complete line within ~30 s | connection closed (build the payload *before* connecting) |
| message accepted | queued on the session; injected as a normal user turn |

The injected turn appears in the target transcript as:

```json
{"type":"user","isMeta":true,
 "message":{"content":"Another Claude session sent a message:\n<text>\n\nThis came from another Claude session …"}}
```

preceded by a `queue-operation / enqueue` record.

## What an injected message can and cannot do

* It is delivered as **plain text from another session**, not as the user.
* It **cannot approve permissions**; it never counts as user consent.
* Slash commands (e.g. `/compact`) arrive as plain text and do not execute.
* It counts toward model usage, like any other message.
* The receiving side applies loop throttling (identical repeats dropped, queue
  capped) and a size cap.

## Reference scripts

[`scripts/probe-inbox.mjs`](../scripts/probe-inbox.mjs) — handshake only
[`scripts/spike-deliver.mjs`](../scripts/spike-deliver.mjs) — deliver one message

```bash
# handshake against the session that owns the current shell
node scripts/probe-inbox.mjs

# deliver one message to a target session by pid (reads its published peerToken)
node scripts/spike-deliver.mjs --pid <pid> --text "hello"
```

Both scripts read paths/tokens from the environment or flags and never print
token values.

## Safety rules for builders

1. **Read-only by default.** Do not write to `~/.claude/settings.json` or any
   other Claude configuration to make this work.
2. **Never** inject into a session the user hasn't explicitly targeted.
3. The bridge must **not** start, stop, or otherwise disturb live sessions.
4. Keep a kill switch and an audit log of delivered messages.
