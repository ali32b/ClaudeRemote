# ClaudeRemote

**Drive Claude Desktop's _Code_ tab, Codex and OpenCode from your phone.**

A small bridge on your PC + a native Android app. Works on your home Wi-Fi with
**zero internet**, or remotely through an outbound-only tunnel — no server, no
account, no cloud in the middle.

![ClaudeRemote — your Code sessions, in your pocket](docs/promo/hero.png)

<p align="center">
  <a href="https://github.com/ali32b/ClaudeRemote/releases/latest/download/ClaudeRemote.apk"><img height="34" alt="Download the Android APK" src="https://img.shields.io/badge/%E2%AC%87%20Download-Android%20APK-34D399?style=for-the-badge&labelColor=0B1222&logo=android&logoColor=white"></a>
  &nbsp;
  <a href="https://github.com/ali32b/ClaudeRemote/releases/latest/download/ClaudeRemoteTray.exe"><img height="34" alt="Download the Windows tray" src="https://img.shields.io/badge/%E2%AC%87%20Download-Windows%20EXE-7C9CFF?style=for-the-badge&labelColor=0B1222&logo=windows&logoColor=white"></a>
</p>

> **Status:** M1–M4 complete, verified live on a Galaxy A73. The inbox
> protocol is verified end-to-end ([`docs/protocol.md`](docs/protocol.md)); the
> **bridge** ([`bridge/`](bridge)) serves live Code sessions, Codex Desktop
> threads and OpenCode sessions, incremental transcripts, message delivery and
> SSE; the **Android
> app** ([`android/`](android)) connects over LAN or a public tunnel. Remote
> access works through a Cloudflare quick tunnel over WARP with an
> end-to-end-encrypted transport and two discovery channels — DuckDNS and
> ntfy.sh — that hide the changing URL
> ([`docs/remote-access.md`](docs/remote-access.md)). Pairing is one-time:
> scan the QR the bridge prints (or enter the token) and the app finds the
> bridge by itself, preferring your LAN and falling back to the tunnel — no URL
> or connection mode to choose. The chat renders like the Code tab (live task
> list, collapsible tool activity, file-edit diffs, live compaction markers, a
> **Stop** control for running turns), and
> Codex Desktop threads join as their own section: the bridge tails their local
> rollout files read-only and uses the engine bundled with the Codex Windows app
> (no separate CLI install needed), queuing behind a running turn exactly like
> typing in the desktop. A **New session** sheet starts Claude, Codex or
> OpenCode from the phone — pick the agent, choose a recent folder or browse
> the computer, and give Codex its first message.
> OpenCode sessions get the OpenCode TUI's own look — thoughts, `tool [param=…]`
> lines, output line counts and created-file cards. A
> foreground watcher raises a notification when a session finishes, even with
> the app closed; a home-screen widget and a Quick Settings tile list live
> sessions; photos attach from the phone and model-sent images open on tap; on
> Windows a tray app wraps the bridge and opens a dashboard with live status, a
> pairing QR (Same Wi-Fi or Anywhere) and the settings that matter; and the
> bridge can start at login. Sending is policy-aware: the bridge reads
> Claude Code's cross-session delivery gate, and the app offers its official
> one-key opt-in when a prompt would otherwise be held. **The signed APK is on
> the [Releases](https://github.com/ali32b/ClaudeRemote/releases) page.**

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

## Screens

Sessions at a glance, both chat styles, and instant push set up from the tray:

![Session list, OpenCode chat and push settings](docs/promo/showcase.png)

![What you get — the whole Code tab in your pocket](docs/promo/features.png)

On the PC the bridge lives in the tray; click it for live status, the pairing
QR and the settings:

![The Windows dashboard — status, push, pairing and settings](docs/promo/windows-dashboard.png)

The printable two-page brochure is at
[`docs/promo/brochure.pdf`](docs/promo/brochure.pdf); the promo images are
rendered from the HTML sources in [`docs/promo/src`](docs/promo/src) with
bundled fonts, and the dashboard shot is a real screenshot with demo values.
Everything on screen is demo data.

## Download

The signed release APK is on the
[Releases](https://github.com/ali32b/ClaudeRemote/releases) page. Sideload it
on Android 10+ (the phone asks once to allow installs from the browser or file
manager), open the app, and pair it with the bridge: scan the QR the bridge
prints on first run, or paste the pairing token from `~/.claude-remote/token`.
Later releases are signed with the same key and update in place. Android will
warn that the install comes from outside Play — expected for a sideloaded app.

## How it works

```
┌──────────────┐   LAN / HTTPS + E2E crypto   ┌────────────────────────────┐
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
local to your user account. Nothing is patched and nothing is injected into a
running process; no Claude configuration is modified unless you confirm the
app's one-key cross-session delivery opt-in.

## What is verified today

| Item | Status |
|---|---|
| Inbox auth handshake + message delivery | ✅ verified end-to-end (2.1.330 / Win 11) |
| Where the correct token lives | ✅ per-session `peerToken` in `~/.claude/sessions/<pid>.<hash>.key` |
| Injection appears as a real user turn | ✅ when the session accepts peer messages — `crossSessionInbound: "accept"`, or approving the held card; otherwise Claude Code parks it |
| Live session list + busy/idle | ✅ from session records |
| Android app: connect, sessions, live chat | ✅ on a Galaxy A73 over LAN |
| Cross-session send gate + one-key opt-in | ✅ bridge detects managed/repo/user policy; in-app **Delivery held** banner and confirmed opt-in on a Galaxy A73 |
| Remote access through a filtered network | ✅ Cloudflare quick tunnel over WARP, signed + AES-256-GCM (Galaxy A73) |
| Automatic URL discovery through ntfy.sh | ✅ live: the app resolved the tunnel via ntfy and listed sessions (Galaxy A73) |
| Automatic URL discovery through DuckDNS | ✅ live: DoH TXT → decrypt → connect (Galaxy A73, Cloudflare DoH fallback) |
| One-time pairing, automatic LAN/remote | ✅ live: launch with only the saved token; recovered from a new tunnel URL and returned to LAN by itself (Galaxy A73) |
| Windows tray + dashboard | ✅ live on this PC: state icon, crash recovery, status card, LAN/tunnel QR, settings |
| Remote pairing ticket (`--pair-remote`) | ✅ tunnel page renders and the ticket copies; tunneled pairing is refused without the flag and rate-limited with it |
| Code-tab-style chat: task list + grouped tool activity | ✅ live on a real session (Galaxy A73) |
| Nested activity, question cards, history paging, plan auto-hide | ✅ verified on this session's own transcript (Galaxy A73) |
| File-edit cards with diff, reply box on question cards, follow-at-bottom scroll | ✅ verified live (Galaxy A73) |
| Background notification when a session finishes | ✅ foreground watcher + OS notification (Galaxy A73) |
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
| **M2 — Android app** ✅ | Kotlin + Jetpack Compose app in `android/` (connect, sessions, chat, send); verified on a Galaxy A73 over LAN and remote |
| **M3 — remote** ✅ | Cloudflare quick tunnel over WARP, signed + AES-256-GCM transport, DuckDNS + ntfy.sh discovery, one-time pairing (QR or token) with automatic LAN/remote reconnection |
| **M4 — experience** ✅ | Code-tab-style chat (live task list, collapsible + nested tool groups, question cards, backwards history paging), background notifications, start at login, home-screen widget + Quick Settings tile, photo attachments, OpenCode and Codex sessions beside Claude's, signed release APK, security review |
| **M5 — Windows app** ✅ | tray state icon with crash recovery, dashboard (status, pairing QR on Same Wi-Fi / Anywhere, settings), opt-in remote pairing ticket (`windows/tray`, `--pair-remote`) |

## Security model

- **No inbound ports.** The bridge dials out; nothing listens on a public address.
- **One-time pairing without an account.** Scan the QR the bridge prints or
  enter the 256-bit token once; the app remembers it and finds the bridge by
  itself from then on. The token itself never travels: it derives an HMAC key
  and an AES-256-GCM key, and the app signs and seals every authenticated
  request on the LAN as well as through the tunnel.
- **Bodies are sealed, not just signed.** The signature covers the method and
  URL; every authenticated request that carries a body must also arrive as an
  AES-256-GCM envelope, so a captured signature cannot be replayed with
  different contents by the tunnel edge or anything else on the path.
- **End-to-end encryption** so a tunnel edge only ever sees ciphertext. Push
  messages are sealed with the pairing token too, and the Firebase
  service-account key stays in `~/.claude-remote/`, outside the repository.
- **Read-only by default.** Sending a message requires an explicit target.
- **Never** `bypassPermissions`; permission prompts are answered by a human.
- **No silent configuration changes.** The bridge starts and stops nothing. The
  only write is the app's confirmed one-tap opt-in: it adds
  `crossSessionInbound: "accept"` to `~/.claude/settings.json`, preserving every
  other key, and removing that key undoes it. A managed or repository policy
  that holds messages is reported, never overridden.

See [`docs/protocol.md`](docs/protocol.md) for the protocol and the rules any
implementation should follow.

## Android app

[`android/`](android) is a Kotlin + Jetpack Compose app (Material 3, dark
"midnight" theme): a connect screen, a live session list and a chat view that
polls new transcript entries and sends messages through the bridge. The chat
mirrors the Code tab: a pinned **task list** with the same circles (done,
running spinner, pending) that disappears once every item is checked off; each
run of tool calls folded into one collapsible row with a label and duration
("Editing README.md · 2m 10s") that expands to the individual steps, and each
step expands again to the tool's output (two levels, like the Code tab); a
file edit drawn as its own card — "Edited README.md +11 −4" — whose diff opens
with removed lines red and added lines green; and the questions the session
raises: a wrap-up card with its answer buttons ("کامیت و پوش" / "فعلاً نه"),
`AskUserQuestion` multiple-choice cards with tappable options, and, because a
question is not always shaped like either, a reply box on every unanswered
card for a free-form answer. A long session opens at the live end and pages
older history in as you scroll up; the list stops following the live tail as
soon as you scroll away, offers a **Latest** pill to jump back in one tap, and
resumes following once you tap it or scroll back to the bottom. A home-screen
widget and a Quick Settings tile list the live sessions at a glance. A photo
picked from the phone is attached to a prompt, and a model-sent image opens
full-size on tap while a long-press shares it. OpenCode sessions (the Rune
desktop app, or `opencode serve`) appear in the same list, marked as OpenCode,
and take prompts the same way.
Codex Desktop threads have their own section too: the bridge reads their local
rollout files and talks to the engine bundled with the Codex desktop app over
its official app-server protocol, so there is no separate CLI to install.
When the bridge starts a thread's turn itself (an idle thread, resumed with
`thread/resume` + `turn/start` using `turnTrigger: exec`), follow-up prompts
are **steered** into that running turn with `turn/steer` — the phone says
"Steered into the running turn." — and the **Stop** pill in the chat header
interrupts it with `turn/interrupt`. A steer that is refused falls back to
Codex's own queue, while an uncertain steer is reported instead of retried
blindly; a thread the desktop app has locked still queues behind its writer.
A busy turn owned by the Codex Desktop app itself stays in the queue, because
steering or stopping a turn owned by another process is not an official
interface — Stop explains why it refused instead of touching the desktop. A
second prompt sent while a headless `codex exec` turn is still running is
refused instead of being parked in a queue nothing is draining. Waiting prompts
appear above the composer with their count; each one can be edited or deleted
through Codex's official app-server queue protocol (older builds without those
controls keep queue-only delivery).

Context compaction is shown live rather than only after it finishes: while
Codex is compacting a bridge-owned thread, the session list chip reads
"compacting", the chat header reads "compacting…", and an amber "Compacting
conversation…" divider sits at the live end of the transcript. When the
summary completes it turns into "Conversation compacted" with its token counts.
OpenCode sessions can also be stopped from the chat header through the
service's documented session interrupt endpoint. Stopping Claude Code sessions
is not offered by the bridge's official interface and returns a clear refusal.

A **New session** sheet starts any of the three from the phone: pick the agent,
reuse a recent folder or browse the computer's folders, set an optional title,
and give Codex the first message it needs to open a thread. Folders are listed
only while the sheet is open.

A foreground watcher service keeps the connection while the app is closed and
raises a notification when a session stops working; tapping it opens that
session. On Android 13+ the app asks once for the notification permission, and
the bell in the session list turns the watcher off and on.

Battery is part of the design. With **instant push** enabled the app does no
background work at all between notifications — Google wakes it, it shows the
notification, and it sleeps again. Push is opt-in and needs a free Firebase
project (see below). Without it, the fallback watcher takes over: the screen
and the watcher never poll at the same time — while any screen is visible the
watcher does no network work — an idle list backs off to one small request
every 45 seconds, a working session keeps an 8-second cap so "finished" still
arrives promptly, and failed lookups double their delay up to a minute instead
of hammering discovery. Every part of the app shares one HTTP connection pool,
so a poll reuses a warm connection rather than handshaking again.

While a screen is open, the app keeps one server-sent event stream alive and
the bridge pushes session and transcript changes on it; the poll loops shrink
to a liveness check (30 seconds for the list, 60 seconds for the open chat) and
the transcript is fetched only when the stream says it changed. Leaving the app
cancels the stream and both loops at once, so a phone in a pocket never keeps
the radio awake for a screen nobody is looking at. Requests are grouped — one
stream connection instead of a burst of polls — because on cellular each wakeup
starts a radio tail that outlasts the request itself.

### Instant push (optional)

With a free Firebase project the bridge pushes one sealed "finished" message
and the app never polls while it is closed. The bridge notices `busy → idle`
itself (a one-second local check), so the phone does nothing between
notifications; tapping one opens that session.

1. Create a free Firebase project (Spark plan, Analytics off) and add an
   Android app with package `com.clauderemote.app`. Download its
   `google-services.json`.
2. Project settings → Service accounts → **Generate new private key**.
3. Open the tray's dashboard and attach both files in **Instant push** — the
   app config and the service key. The key is a secret and never leaves this
   computer; the app config is not (it ships inside every APK). The dashboard
   restarts the bridge, and every paired phone pulls the config on its next
   connect: Firebase configures itself, the phone registers its token, and
   the persistent watcher notification disappears because no watcher runs
   anymore.

There is nothing to paste in the app and no second place to keep in step:
push is configured once, on the computer that sends it. The phone's Settings
screen shows what the bridge reports (project, registered phones) and a
**Check now** button that re-pulls the config.

The phone needs internet for FCM (on networks where Google is blocked the
phone's VPN carries it). The bridge normally reaches Google directly; if
Google is blocked on its network too, start it with
`--fcm-proxy 127.0.0.1:3066` — only FCM traffic goes through that proxy.
Without this setup the foreground watcher remains the fallback exactly as
before; `--no-push` (or the dashboard's switch) disables sending while keeping
both files. The message is data-only and sealed with the pairing token, so
Google only relays ciphertext.

The files live in `~/.claude-remote/` (`--state-dir` moves that folder):
`google-services.json` and `fcm-service-account.json`. A build from source
may instead bundle the app config at
`android/app/src/main/assets/google-services.json` (gitignored); a config
pulled from the computer wins over the bundled copy.

When a session would hold a message sent from the app — Claude Code's
cross-session gate — the chat shows a **Delivery held** banner with the reason
and, unless a managed or repository policy forbids it, an **Enable
auto-delivery** button. It asks for confirmation and explains the one-key write
before anything changes. Each send reports whether it was delivered or held, so
a prompt never silently disappears.

Build a debug APK (Gradle 8.7+, JDK 17, Android SDK 34):

```powershell
cd android
gradle assembleDebug
```

The APK lands in `android/app/build/outputs/apk/debug/app-debug.apk`.
`local.properties` points at the SDK (`sdk.dir=C:/Android/Sdk`), or set
`ANDROID_HOME`.

For a signed release build, point `android/keystore.properties` (gitignored,
same format as `local.properties`) at your keystore — `storeFile`,
`storePassword`, `keyAlias`, `keyPassword` — then `gradle assembleRelease`;
the signed APK lands in `android/app/build/outputs/apk/release/`. Without
that file the release build comes out unsigned and a fresh clone still builds.

On networks where Google Maven is unreachable (e.g. Iran), `settings.gradle.kts`
falls back to the Aliyun mirror of the same repositories. If you have an HTTP
proxy that reaches Google directly, pass it to Gradle instead (or as well):

```powershell
gradle assembleDebug -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=3066
```

Start the bridge with `--lan` and pair the app once: enter only the pairing
token (printed on first run, stored in `~/.claude-remote/token`). From then on
the app finds the bridge by itself — the last working LAN address first, then
the addresses the bridge publishes — and reconnects automatically after a
restart or days offline. No URL or connection mode is ever entered.

On Windows, `start-bridge.cmd` (or `start-bridge.ps1`) starts the bridge with
exactly one instance: a second copy sees the named mutex already held and exits
instead of starting a duplicate. With no arguments it reads saved flags from
`bridge/run.args` (git-ignored, one per machine), so your usual options can
live there once:

```powershell
.\start-bridge.ps1 --lan --tunnel --warp --ntfy --duckdns <name>
```

### Windows tray (optional)

The Windows build here runs the bridge under a tray app ([`windows/tray`](windows/tray)):
the icon shows the state (mint = online, amber = starting, rose = down, gray =
stopped), a crashed bridge comes back by itself, and a down bridge is announced
once per outage. Left-click the icon for the dashboard: the LAN and tunnel
addresses, a pairing card with **Same Wi-Fi** / **Anywhere** tabs (QR and copy
link), and switches for start with Windows and pairing from another network.
It needs no SDK — `build.cmd` uses the .NET Framework compiler that ships with
Windows:

```powershell
cd windows\tray
.\build.cmd
```

The tray finds the checkout at `%USERPROFILE%\Documents\ClaudeRemote`; save the
real path in `%LOCALAPPDATA%\ClaudeRemote\repo.txt` if it lives elsewhere. It
reads `bridge/run.args` like the scripts do and keeps its log in
`%LOCALAPPDATA%\ClaudeRemote\`.

## Remote access

```powershell
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel
```

By default this starts a **tunnl.gg SSH tunnel** (free, no account, no VPN, no
extra software — just Windows' built-in OpenSSH client). The bridge prints a
`https://<random>.tunnl.gg` URL, but you never need to type it: pair once with
the token and the app resolves the current URL itself. If tunnl.gg cannot be
reached, the bridge falls back to a **Cloudflare quick tunnel** (optionally
through the open-source [Aether](https://github.com/CluvexStudio/Aether) WARP
sidecar with `--warp`, for networks where direct tunnel-edge connections are
dropped). Force one provider with `--tunnel-provider tunnl|cloudflare`.

Because the free tunnl.gg URL changes when the tunnel reconnects (2 h idle /
24 h max per connection, 5 GB/day), the app uses discovery. There are two
channels; enable one, or both (recommended):

```powershell
# no account; private topic derived from the pairing token
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --ntfy

# stable DuckDNS record; free account
node bridge/bin/claude-remote-bridge.mjs --lan --tunnel --duckdns <name>
```

A free tunnl.gg account with a registered SSH key gives a stable URL:
`--tunnel-identity <private-key>` connects as `stable@proxy.tunnl.gg`.

For DuckDNS, create the subdomain at [duckdns.org](https://www.duckdns.org),
set its IPv4 address to `192.0.2.1` (only TXT is used; this keeps a real address
out of public DNS), and save the account token in
`~/.claude-remote/duckdns-token` (or `DUCKDNS_TOKEN`). For ntfy.sh, nothing
else is needed.

Both channels carry only a small record — the current tunnel URL plus the
bridge's LAN addresses — **encrypted with the pairing token**. Neither service
sees it, and only the app can open it. No chat traffic goes through either.
The app tries its last working LAN address first and only resolves the record
when it stops answering, so at home it never touches the internet.

Pairing from another network is opt-in. By default the pairing routes refuse
tunneled requests; `--pair-remote` adds a ticket on the live tunnel URL (the
bridge prints it, and the tray's **Anywhere** tab shows it as a QR or copyable
link). The ticket is still a random one-time code — 30 minutes, 5 phones,
failed attempts rate-limited — and the tray endpoints that read it
(`/pair/link`, `/pair/qr.png`) stay loopback-only. One honest caveat: during a
remote pairing the tunnel edge necessarily relays the ticket and the token it
redeems into; everywhere else it only ever sees ciphertext.

Plain bearer auth is accepted only from the machine itself (loopback); any
client on the LAN or through the tunnel must use the signed transport:
requests are HMAC-signed and bodies are AES-256-GCM envelopes, so a token
sniffed on the network is useless to another host and the tunnel edge only sees
ciphertext. The app uses that signed transport on every path, including the LAN
URL, which is why a single setup works LAN-first and remotely. Details and
troubleshooting: [`docs/remote-access.md`](docs/remote-access.md).

## Requirements

- Claude Desktop with a Code tab session (Claude Code ≥ 2.1.234 on Windows).
- Optional: Codex Desktop, and/or an OpenCode service, for their sessions in
  the same list.
- Node.js 20+ for the bridge and scripts.
- Android 10+ for the app (APK sideload).
- Remote only: `cloudflared` and an HTTP CONNECT proxy or the Aether sidecar
  (AliVPN Desktop bundles one; otherwise download it from its repository).

## Independence

This is an independent project, not affiliated with or endorsed by Anthropic.
It relies on local, undocumented behavior that may change in future Claude Code
releases. Pin versions and expect breakage; the protocol is documented here so
it can be repaired quickly.

## Author

Built by [Ali](https://github.com/ali32b) — [smartali.ir](https://smartali.ir).

## License

[MIT](LICENSE)

---

## فارسی

**ClaudeRemote** — کنترل تب **Code** نرم‌افزار Claude Desktop و Codex از روی گوشی.

یک بریج کوچک روی کامپیوتر + یک اپ اندروید بومی. در خانه روی وای‌فای **بدون
اینترنت** کار می‌کند، و برای حالت ریموت از یک تونل خروجی‌محور استفاده می‌کند؛
بدون سرور و بدون حساب ابری.

**وضعیت:** بریج و اپ اندروید کامل شده‌اند و روی گوشی آزمایش شده‌اند. جفت‌سازی
یک‌باره است — با اسکن QR یا وارد کردن توکن — و اپ خودش بریج را پیدا می‌کند
— اول آدرس لن، بعد تونل — و بعد از خاموش‌شدن یا جابه‌جایی بریج هم خودکار وصل
می‌شود. URL متغیر تونل از طریق DuckDNS و ntfy.sh به‌صورت خودکار خوانده
می‌شود ([`docs/remote-access.md`](docs/remote-access.md)). چت مثل خود تب
Code نمایش داده می‌شود (لیست کارهای زنده، گروه‌های تاشوی ابزارها)؛ سشن‌های
Codex Desktop هم در بخش جدا کنار Claude می‌آیند؛ بریج فایل‌های rollout محلی
را فقط می‌خواند و از طریق پروتکل رسمی app-server با موتور داخل خود اپ Codex
حرف می‌زند؛ نیازی به نصب CLI جدا نیست. اگر بریج خودش turn را شروع کرده باشد
(سشن idle را با resume و startTurn جلو می‌برد)، پیام‌های بعدی با steer داخل
همان turn می‌روند و دکمهٔ **Stop** در هدر چت آن را با interrupt متوقف می‌کند؛
اگر steer رد شود پیام در صف Codex می‌ماند. turnهایی که خود اپ دسکتاپ اجرا
کرده از بیرون قابل steer یا stop نیستند و در صف می‌مانند. هنگام compact شدن،
چیپ سشن «compacting»، هدر چت «compacting…» و یک جداکنندهٔ کهربایی
«Compacting conversation…» در انتهای زندهٔ چت نمایش داده می‌شود که بعد از
پایان به «Conversation compacted» با شمار توکن‌ها تبدیل می‌شود. سشن OpenCode
هم با دکمهٔ Stop از طریق endpoint رسمی interrupt متوقف می‌شود؛ توقف سشن
Claude از طریق رابط رسمی بریج پشتیبانی نمی‌شود و خطای واضح برمی‌گرداند. سشن‌های OpenCode هم
با ظاهر خودشان نمایش داده می‌شوند — Thought، خط‌های `tool [param=…]`، شمارش
خطوط خروجی و کارت فایل ساخته‌شده. با دکمهٔ New session هم می‌شود از گوشی سشن
تازه ساخت — ایجنت (Claude، Codex یا OpenCode)، پوشه از اخیرها یا مرورگر
پوشه‌ها، و برای Codex پیام اول. پوش فوری هم از تنظیمات خود اپ با پروژهٔ Firebase
رایگانت تنظیم می‌شود. ویجت صفحهٔ اصلی و کاشی Quick Settings سشن‌های زنده
را نشان می‌دهند، عکس از گوشی به پیام ضمیمه می‌شود، و اگر اپ بسته باشد هم
سرویس watcher پایان کار هر سشن را نوتیفیکیشن می‌دهد. روی ویندوز بریج داخل یک
اپ تری اجرا می‌شود؛ با کلیک روی آیکونش داشبورد باز می‌شود: وضعیت زنده، QR
جفت‌سازی با دو تب «هم‌شبکه» و «هر جا»، و تنظیم شروع با ویندوز. جفت‌سازی از
شبکهٔ دیگر با `--pair-remote` روشن می‌شود. APK امضاشده در صفحهٔ
[Releases](https://github.com/ali32b/ClaudeRemote/releases) است.

**امنیت:** هیچ پورت ورودی باز نمی‌شود؛ در حالت تونل درخواست‌ها امضا و
بدنه‌ها با AES-256-GCM رمز می‌شوند، پیش‌فرض فقط-خواندنی است، و هیچ‌وقت
مجوزها به‌صورت خودکار تأیید نمی‌شوند. تیکت جفت‌سازی تصادفی است و ۳۰ دقیقه
یا ۵ گوشی اعتبار دارد؛ فقط در جفت‌سازی از راه دور، تونل همان یک‌بار تیکت و
توکن را می‌بیند و بقیهٔ ترافیک همیشه فقط رمزشده است.

ساخته‌ی علی — [smartali.ir](https://smartali.ir)
