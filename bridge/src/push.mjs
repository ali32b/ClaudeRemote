import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveKeys, seal } from './secure.mjs';
import { FcmClient } from './fcm.mjs';

/**
 * Push notifications for session finishes.
 *
 * The phone registers its FCM token once through a signed request. From then
 * on the bridge's existing one-second session watcher notices busy → idle and
 * sends one small data message; the phone does no background polling at all —
 * Google Play Services wakes the app only when there is something to say.
 *
 * The message is data-only and sealed with the pairing token, so the session
 * name never leaves either machine in the clear, not even to Google.
 *
 * Without a Firebase service account the bridge runs exactly as before; the
 * app's foreground watcher remains as the fallback.
 */

const PAYLOAD_AAD = 'push-v1';
const DEVICES_FILE = 'push-devices.json';
const CLIENT_FILE = 'google-services.json';
const MAX_DEVICES = 10;
const MIN_TOKEN = 16;
const MAX_TOKEN = 4096;

/**
 * Sessions that were working on the previous look and have now stopped.
 * `null` means "no baseline yet": the first look after a bridge start must
 * never announce a finish the user did not just watch happen.
 */
export function finishedSince(previous, sessions) {
  if (!previous) return [];
  const done = [];
  for (const session of sessions) {
    const status = session.status ?? 'idle';
    // A tab that releases or closes its engine while working comes back as
    // the synthesized "paused" row; that is a finish for the phone too.
    if (previous.get(session.sessionId) === 'busy' && status !== 'busy') done.push(session);
  }
  return done;
}

function stateOf(sessions) {
  return new Map(sessions.map((s) => [s.sessionId, s.status ?? 'idle']));
}

function loadDevices(file, log) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (d) =>
          d &&
          typeof d.token === 'string' &&
          d.token.length >= MIN_TOKEN &&
          d.token.length <= MAX_TOKEN,
      )
      .slice(0, MAX_DEVICES)
      .map((d) => ({ token: d.token, addedAt: typeof d.addedAt === 'number' ? d.addedAt : 0 }));
  } catch {
    return [];
  }
}

function isGone(err) {
  return err?.fcmCode === 'UNREGISTERED' || err?.status === 404;
}

/** The Firebase app config (google-services.json); absent means not attached. */
function loadClientConfig(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function createPush(config, log = console, deps = {}) {
  // Callers that build a config by hand (tests, embedders) may omit stateDir.
  const stateDir = config.stateDir || path.join(os.homedir(), '.claude-remote');
  const file = path.join(stateDir, DEVICES_FILE);
  // Not a secret: the app config ships inside every APK. The service-account
  // key stays on this computer and is never served.
  const appConfig = loadClientConfig(config.googleServices || path.join(stateDir, CLIENT_FILE));
  const encKey = deriveKeys(config.token).encKey;
  const devices = loadDevices(file, log);

  let send = deps.sender ?? null;
  if (!send && !config.pushDisabled && config.fcmServiceAccount) {
    try {
      const serviceAccount = JSON.parse(fs.readFileSync(config.fcmServiceAccount, 'utf8'));
      const client = new FcmClient({ serviceAccount, proxy: config.fcmProxy, log });
      send = (message) => client.send(message);
    } catch (err) {
      log.error(`[push] could not use ${config.fcmServiceAccount}: ${err.message}`);
    }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, `${JSON.stringify(devices, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      log.error(`[push] could not save devices: ${err.message}`);
    }
  }

  function register(fcmToken) {
    const token = String(fcmToken ?? '').trim();
    if (token.length < MIN_TOKEN || token.length > MAX_TOKEN) return false;
    const existing = devices.find((d) => d.token === token);
    if (existing) {
      existing.addedAt = Date.now();
      save();
      return true;
    }
    devices.unshift({ token, addedAt: Date.now() });
    if (devices.length > MAX_DEVICES) devices.length = MAX_DEVICES;
    save();
    return true;
  }

  function unregister(fcmToken) {
    const token = String(fcmToken ?? '').trim();
    const at = devices.findIndex((d) => d.token === token);
    if (at < 0) return false;
    devices.splice(at, 1);
    save();
    return true;
  }

  function status() {
    return {
      ready: Boolean(send),
      devices: devices.length,
      projectId: appConfig?.project_info?.project_id ?? null,
    };
  }

  /**
   * The Firebase app config a paired phone needs to initialize Firebase by
   * itself. Null until the tray attached a google-services.json.
   */
  function clientConfig() {
    return appConfig;
  }

  let previous = null;

  /**
   * Called once a second by the bridge's session watcher. Sending is awaited
   * so a test can observe it; the caller fires and forgets, so a slow Google
   * endpoint never delays the watcher.
   */
  async function onSessions(sessions) {
    const finished = finishedSince(previous, sessions);
    previous = stateOf(sessions);
    if (!finished.length || !send || !devices.length) return;

    for (const session of finished) {
      const payload = seal(
        encKey,
        PAYLOAD_AAD,
        JSON.stringify({
          v: 1,
          type: 'finished',
          sessionId: session.sessionId,
          name: session.name ?? 'Claude session',
          at: Date.now(),
        }),
      );
      for (const device of [...devices]) {
        try {
          await send({ token: device.token, data: { p: payload } });
          log.log(`[push] notified finished session=${session.sessionId} devices=${devices.length}`);
        } catch (err) {
          if (isGone(err)) {
            unregister(device.token);
            log.log(`[push] removed a dead device token (${err.fcmCode ?? err.status})`);
          } else {
            log.error(`[push] send failed: ${err.message}`);
          }
        }
      }
    }
  }

  return { register, unregister, status, onSessions, clientConfig };
}
