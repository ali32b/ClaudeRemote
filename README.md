# ClaudeRemote

**Drive Claude Desktop's _Code_ tab from your phone.**

A small bridge on your PC + a native Android app. Works on your home Wi-Fi with
**zero internet**, or remotely through an outbound-only tunnel — no server, no
account, no cloud in the middle.

> **Status:** M1 complete — the inbox protocol is verified end-to-end
> ([`docs/protocol.md`](docs/protocol.md)) and the **bridge** is implemented
> ([`bridge/`](bridge)): live session list, incremental transcripts, message
> delivery and an SSE event stream, with bearer auth and zero dependencies.
> The Android app is next.

---

## Why this exists

The Code tab in Claude Desktop runs Claude Code sessions locally. Anthropic's
official Remote Control requires a paid claude.ai plan and routes through
Anthropic's servers.

ClaudeRemote is an open-source alternative for people who want to:

- watch what their Code sessions are doing from a phone,
- send prompts to a running session,
- get notified when a session finishes or needs permission,
- and keep everything on their own machine.

## How it works

```
┌──────────────┐   LAN / WSS (E2E-encrypted)   ┌────────────────────────────┐
│ Android app  │ ────────────────────────────► │  Bridge (Windows / macOS)  │
│ Kotlin/Compose│                              │  Node service              │
└──────────────┘                               └────────────┬───────────────┘
                                                            │
                              ┌─────────────────────────────┼──────────────────────────┐
                              ▼                             ▼                          ▼
                    ~/.claude/sessions/<pid>.json   inbox named pipe          transcript tail
                    (session list + busy/idle)      (send a message)          (live conversation)
```

Every live Code session publishes:

- a **session record** — id, name, cwd, `busy` / `idle` status;
- an **inbox socket** — a named pipe on Windows that accepts newline-delimited
  JSON after a one-line auth handshake;
- a **transcript** — an append-only `.jsonl` file.

The bridge reads the first and third, and writes to the second. All of it is
local to your user account. Nothing is patched, nothing is injected into a
running process, and no Claude configuration is modified.

## What is verified today

| Item | Status |
|---|---|
| Inbox auth handshake + message delivery | ✅ verified end-to-end (2.1.330 / Win 11) |
| Where the correct token lives | ✅ per-session `peerToken` in `~/.claude/sessions/<pid>.<hash>.key` |
| Injection appears as a real user turn | ✅ (`isMeta:true`, “Another Claude session sent a message: …”) |
| Live session list + busy/idle | ✅ from session records |
| Reference scripts | ✅ [`scripts/`](scripts) |

Try it (read-only handshake against the session that owns your shell):

```bash
node scripts/probe-inbox.mjs
```

Deliver one message to a session by pid:

```bash
node scripts/spike-deliver.mjs --pid <pid> --text "hello"
```

> **Do not** point these at sessions you care about while testing. Use a
> disposable session. Injected messages count toward your usage.

## Roadmap

| Milestone | Deliverable |
|---|---|
| **M0 — protocol spike** ✅ | auth + delivery proven, wire format documented |
| **M1 — bridge** ✅ | session list, incremental transcript, send, SSE events, bearer auth (`bridge/`) |
| **M2 — Android app** | Kotlin + Jetpack Compose, Material 3, beautiful dark/light UI, foreground service |
| **M3 — remote** | Cloudflare Tunnel + Access, QR pairing, X25519 + XChaCha20-Poly1305 E2E |
| **M4 — hardening** | APK, autostart, docs, security review |

## Security model

- **No inbound ports.** The bridge dials out; nothing listens on a public address.
- **Pairing by QR**, then long-lived per-device tokens; revocable individually.
- **End-to-end encryption** so a tunnel edge only ever sees ciphertext.
- **Read-only by default.** Sending a message requires an explicit target.
- **Never** `bypassPermissions`; permission prompts are answered by a human.
- The bridge never writes to Claude configuration or starts/stops sessions.

See [`docs/protocol.md`](docs/protocol.md) for the protocol and the rules any
implementation should follow.

## Requirements

- Claude Desktop with a Code tab session (Claude Code ≥ 2.1.234 on Windows).
- Node.js 20+ for the bridge and scripts.
- Android 10+ for the app (APK sideload).

## Independence

This is an independent project, not affiliated with or endorsed by Anthropic.
It relies on local, undocumented behavior that may change in future Claude Code
releases. Pin versions and expect breakage; the protocol is documented here so
it can be repaired quickly.

## License

[MIT](LICENSE)

---

## فارسی

**ClaudeRemote** — کنترل تب **Code** نرم‌افزار Claude Desktop از روی گوشی.

یک بریج کوچک روی کامپیوتر + یک اپ اندروید بومی. در خانه روی وای‌فای **بدون
اینترنت** کار می‌کند، و برای حالت ریموت از یک تونل خروجی‌محور استفاده می‌کند؛
بدون سرور و بدون حساب ابری.

**وضعیت:** فاز صفر تمام شد — پروتکل سوکت سشن‌ها تأیید و مستند شد
([`docs/protocol.md`](docs/protocol.md)). قدم بعدی: بریج و اپ اندروید.

**امنیت:** هیچ پورت ورودی باز نمی‌شود، جفت‌سازی با QR، رمزنگاری سرتاسری،
پیش‌فرض فقط-خواندنی، و هیچ‌وقت مجوزها به‌صورت خودکار تأیید نمی‌شوند.
