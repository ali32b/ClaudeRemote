# ClaudeRemote bridge

A tiny local service that lets the ClaudeRemote Android app see and message the
Code sessions running in Claude Desktop.

- **No dependencies** — plain Node.js 20+, built-in `http` only.
- **Localhost by default** — `--lan` exposes it on your network, still behind a
  bearer token.
- **Read-only unless you send** — it never writes Claude configuration, never
  starts or stops sessions, and never returns inbox paths or tokens.

## Run

```bash
node bridge/bin/claude-remote-bridge.mjs            # http://127.0.0.1:8787
node bridge/bin/claude-remote-bridge.mjs --lan      # reachable on your LAN
```

First run creates a pairing token in `~/.claude-remote/token` and prints it
once. Send it on every request:

```bash
curl -H "Authorization: Bearer <token>" http://127.0.0.1:8787/api/sessions
```

## API

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | liveness, no auth |
| GET | `/api/sessions` | live sessions (id, name, cwd, busy/idle) |
| GET | `/api/sessions/:id` | one session |
| GET | `/api/sessions/:id/transcript?offset=0&limit=200` | incremental transcript tail |
| POST | `/api/sessions/:id/message` `{"text":"…"}` | deliver a message to the session |
| GET | `/api/events?token=…` | SSE: `sessions` events on change, heartbeat |

Transcript reads are incremental: pass the returned `nextOffset` back as
`offset` to get only new entries. If `size` shrinks, the file was replaced —
restart from `offset=0`.

Each entry has a flat `text` plus typed `blocks` (`text`, `tool_use` with a
tool `name`, or `tool_result`) so clients can render prose, code and tool calls
the way the Code tab does.

To open a long session at the live end, request `offset=-1`: the newest
`limit` entries are returned (scanned backwards from the end of the file) and
`nextOffset` is the current file size, so the next call continues with
`readFrom`.

## Notes

- A session's peer token is read from `~/.claude/sessions/<pid>.<hash>.key` at
  send time and is never logged or exposed.
- The inbox protocol is undocumented and may change; see
  [`docs/protocol.md`](../docs/protocol.md).
- Injected messages count toward model usage and cannot approve permissions.
