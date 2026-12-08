import fs from 'node:fs';
import path from 'node:path';

const LOCK_FILE = 'instance.lock';

/**
 * True when a process with this pid exists. EPERM means it exists but belongs
 * to another user, which still counts as a live owner.
 */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * One bridge per state directory. The token, DuckDNS publisher and push
 * notifier all belong to the machine, so a second copy alongside the first
 * would only fight it. The lock file records the owning pid; a file left by a
 * crash is taken over once that pid is gone, so a hard stop never needs a
 * manual cleanup.
 *
 * Returns an idempotent release function, or null when a live bridge already
 * owns the directory. Release only removes a lock this process wrote.
 */
export function acquireInstanceLock(stateDir) {
  const file = path.join(stateDir, LOCK_FILE);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Publish the pid atomically: written aside, then linked into place,
      // so a concurrent start never sees the empty file that a plain open
      // leaves between creation and the pid write.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${process.pid}\n`, { mode: 0o600 });
      try {
        fs.linkSync(tmp, file);
      } finally {
        fs.unlinkSync(tmp);
      }
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Somebody else owns the file, or a crash left it behind.
      let owner = NaN;
      try {
        owner = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
      } catch {
        // Unreadable or already gone: treat it as stale.
      }
      if (alive(owner)) return null;
      try {
        fs.unlinkSync(file);
      } catch {
        // It vanished or is still being written; the next attempt decides.
      }
      continue;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) {
          fs.unlinkSync(file);
        }
      } catch {
        // Already gone, or replaced by a newer owner: leave it alone.
      }
    };
  }
  return null;
}
