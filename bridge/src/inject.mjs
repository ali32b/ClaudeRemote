import net from 'node:net';

/**
 * Deliver one message into a live session's inbox socket.
 *
 * Wire format (verified, see docs/protocol.md):
 *   {"type":"auth","token":"<target peerToken>"}\n
 *   {"type":"user","message":{"role":"user","content":"<text>"}}\n
 *
 * The receiver keeps the connection open when the token is accepted and closes
 * it within ~30ms when it is not, so an early close after writing means the
 * message was rejected.
 */
export function deliverMessage({ socketPath, token, text, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let settled = false;
    let wroteAt = 0;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve({ ok: true });
    };

    const timer = setTimeout(() => finish(new Error('timed out talking to the session inbox')), timeoutMs);

    sock.on('error', (err) => finish(err));
    sock.on('close', () => {
      if (settled) return;
      if (wroteAt && Date.now() - wroteAt < 300) {
        finish(new Error('the session closed the connection — message rejected (stale or wrong peerToken)'));
      } else {
        finish();
      }
    });

    sock.on('connect', () => {
      const auth = JSON.stringify({ type: 'auth', token });
      const msg = JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
      sock.write(`${auth}\n${msg}\n`);
      wroteAt = Date.now();
      setTimeout(() => finish(), 700);
    });
  });
}
