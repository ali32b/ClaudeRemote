# Promo kit

Every image here is generated from the HTML/CSS sources in [`src/`](src) —
no design tools, no external assets at render time (the fonts are bundled).

| File | Size | Use |
|---|---|---|
| [`hero.png`](hero.png) | 2560×1280 (2×; GitHub shows 1280×640) | README hero and the repository's social preview |
| [`showcase.png`](showcase.png) | 2700×1620 (1.5×) | sessions, OpenCode chat and push settings side by side |
| [`features.png`](features.png) | 2400×1500 (1.5×) | feature overview |
| [`windows-dashboard.png`](windows-dashboard.png) | 1260×672 | the Windows tray dashboard — rendered from HTML with demo values |
| [`screens/`](screens) | 1080×2400 | individual app screens (chat, sessions, opencode, settings, connect) |
| [`brochure.pdf`](brochure.pdf) | 2 × A4 | printable brochure |

Everything on screen is **demo data** — fictional sessions (`api-gateway`,
`landing-page`, `refactor-auth`), a fictional Firebase project (`demo-push`),
never a real session name, path, chat message or account detail. The
dashboard's machine name, LAN and tunnel addresses, repo path, pairing link and
QR are demo values.

## Regenerate

Requires Node 20+ and a Chromium-family browser (Edge or Chrome). The script
looks in the default install locations; set `EDGE` or `CHROME` to a path if
yours is elsewhere.

```powershell
node docs/promo/src/render.mjs          # all artwork
node docs/promo/src/render.mjs social   # hero + showcase + features
node docs/promo/src/render.mjs screens  # the phone screens
node docs/promo/src/render.mjs dashboard # the Windows dashboard
node docs/promo/src/render.mjs brochure # the PDF
```

## GitHub social preview

GitHub → the repository → **Settings** → **General** → **Social preview** →
upload [`hero.png`](hero.png). It cannot be set through the API, so it is a
one-time manual step.

## Fonts

Roboto (Apache 2.0) and Roboto Mono (SIL OFL 1.1) are bundled in
[`fonts/`](fonts) with their license files; display headlines use the system
Bahnschrift / Segoe UI Variable with graceful fallbacks.
