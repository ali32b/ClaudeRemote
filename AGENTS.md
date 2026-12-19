# Agent Rules

- Use only documented, official interfaces (CLI commands, public APIs, and supported app-server protocols) for every write, control action, and integration with Claude Code, Codex, OpenCode, and their desktop apps.
- Never write to or mutate an app's internal databases, IPC channels, sockets, tokens, or processes. Read-only inspection for diagnostics is allowed only when it does not alter app state.
- Never kill, restart, inject into, or send test messages to active agent or desktop sessions unless the user explicitly requests that exact action and it is known to be safe.
- If an official interface for a feature does not exist, do not build an unsafe workaround. Report the limitation or keep state in bridge-owned files that cannot corrupt the external app.
- Preserve user data and active work. Verify changes with isolated fixtures or official test interfaces before touching the live bridge or phone.
