# Project rules

## Battery first

The Android app's battery use must stay as low as possible. This is a
requirement for every UI change, not a nice-to-have:

- No continuous animation on any screen. Busy/idle state is static color and
  text: never `rememberInfiniteTransition`, repeating tweens, blinking dots,
  marquees or auto-scrolling. A looping `CircularProgressIndicator` is fine
  only while something is genuinely loading and nothing static can say it.
- An idle screen (sessions list, chat with nothing streaming) must cost ~0%
  CPU. Before calling a UI change done, check it on the phone with
  `top -b -n 2 -d 5 -p <pid>` or per-thread `/proc/<pid>/task/*/stat` deltas;
  the sessions list with working sessions on screen should stay in the low
  single digits.
- Prefer server push and event streams to tight polling, and stop all polling
  and streams when the screen is not visible.
- On the bridge, only broadcast what actually changed; no per-tick snapshots.
- In the background, wake the app through push (FCM), never timers.
