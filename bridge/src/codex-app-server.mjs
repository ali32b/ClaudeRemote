import { randomUUID } from 'node:crypto';
import { isSpawnUnavailable } from './codex-bin.mjs';

/**
 * Minimal client for Codex's official app-server JSONL protocol.
 *
 * The bridge uses `thread/queue/*` for queue controls and, for turns it owns,
 * the official turn lifecycle methods (`thread/resume`, `turn/start`,
 * `turn/steer`, `turn/interrupt`, `thread/unsubscribe`). It never attaches to
 * threads already loaded by Codex Desktop.
 */
export class CodexQueueError extends Error {
  constructor(kind, message, options = {}) {
    super(message);
    this.name = 'CodexQueueError';
    this.queueKind = kind;
    this.rpcCode = options.rpcCode ?? null;
    this.cause = options.cause ?? null;
  }
}

export function createCodexQueueClient({
  codexBinary,
  root = null,
  spawn,
  log = console,
  requestTimeoutMs = 10_000,
  initTimeoutMs = 20_000,
  interruptTimeoutMs = 30_000,
  clientInfo = {
    name: 'claude-remote-bridge',
    title: 'Claude Remote Bridge',
    version: '0.3.0',
  },
  onQueueChanged = null,
} = {}) {
  if (!codexBinary || typeof codexBinary.resolve !== 'function') {
    throw new Error('codexBinary resolver is required');
  }
  if (typeof spawn !== 'function') throw new Error('spawn is required');

  let child = null;
  let ready = false;
  let starting = null;
  let closed = false;
  let nextId = 1;
  let buffer = '';
  let stderrTail = '';
  let generation = 0;
  const pending = new Map();
  let listeners = {};

  function notifyNotification(message) {
    try {
      listeners.onNotification?.(message);
    } catch {
      /* a listener failure must not kill the protocol reader */
    }
  }

  function notifyDisconnect() {
    try {
      listeners.onDisconnect?.();
    } catch {
      /* a listener failure must not mask the disconnect */
    }
  }

  function reset(reason, kind = 'failed') {
    const oldChild = child;
    const hadConnection = Boolean(oldChild || ready);
    child = null;
    ready = false;
    starting = null;
    buffer = '';
    generation += 1;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new CodexQueueError(kind, reason));
    }
    if (oldChild) {
      try {
        oldChild.kill?.();
      } catch {
        /* already gone */
      }
    }
    if (hadConnection) notifyDisconnect();
  }

  function writeLine(payload) {
    const proc = child;
    if (!proc || !proc.stdin) {
      throw new CodexQueueError('unavailable', 'Codex app-server is not running');
    }
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function handleLine(line) {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    // A server-initiated request (not a response). This client implements no
    // server requests, so decline with the documented JSON-RPC error instead
    // of leaving the server waiting.
    if (message.id != null && typeof message.method === 'string') {
      try {
        writeLine({
          id: message.id,
          error: { code: -32601, message: 'client does not handle server requests' },
        });
      } catch {
        /* the process is going away */
      }
      return;
    }

    if (message.id == null) {
      if (typeof message.method === 'string') notifyNotification(message);
      if (message.method === 'thread/queue/changed') {
        const threadId = message.params?.threadId;
        if (typeof threadId === 'string' && onQueueChanged) {
          try {
            onQueueChanged(threadId);
          } catch {
            /* a listener failure must not kill the protocol reader */
          }
        }
      }
      return;
    }

    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      const code = Number(message.error.code);
      const detail = String(message.error.message ?? 'Codex app-server error');
      if (code === -32601) {
        entry.reject(new CodexQueueError('unsupported', detail, { rpcCode: code }));
      } else {
        entry.reject(new CodexQueueError('failed', detail, { rpcCode: code }));
      }
      return;
    }
    entry.resolve(message.result);
  }

  function request(method, params, { timeoutMs = requestTimeoutMs, timeoutKind = 'failed' } = {}) {
    return new Promise((resolve, reject) => {
      if (!child || !ready) {
        reject(new CodexQueueError('unavailable', 'Codex app-server is not ready'));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(
          new CodexQueueError(timeoutKind, `Codex app-server did not answer ${method} in time`),
        );
        reset('Codex app-server timed out', 'failed');
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        writeLine({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(
          err instanceof CodexQueueError
            ? err
            : new CodexQueueError('unavailable', err?.message ?? String(err), { cause: err }),
        );
      }
    });
  }

  function startOnce(binary) {
    const gen = ++generation;
    const proc = spawn(binary, ['app-server', '--listen', 'stdio://'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...(root ? { CODEX_HOME: root } : {}) },
    });
    child = proc;
    ready = false;
    buffer = '';
    stderrTail = '';

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const fail = (err) => {
        if (generation !== gen) return;
        const kind = isSpawnUnavailable(err) ? 'unavailable' : 'failed';
        const wrapped = new CodexQueueError(
          kind,
          err?.message ?? String(err),
          { cause: err },
        );
        if (child === proc) {
          child = null;
          ready = false;
          generation += 1;
        }
        for (const [id, entry] of pending) {
          clearTimeout(entry.timer);
          pending.delete(id);
          entry.reject(wrapped);
        }
        if (child === null) notifyDisconnect();
        finish(wrapped);
      };

      proc.stdout?.on?.('data', (chunk) => {
        if (generation !== gen) return;
        buffer += chunk.toString('utf8');
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          handleLine(line);
        }
      });
      proc.stderr?.on?.('data', (chunk) => {
        if (generation !== gen) return;
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
      });
      proc.on?.('error', fail);
      proc.on?.('exit', (code, signal) => {
        if (generation !== gen) return;
        const detail = `Codex app-server exited (${code ?? signal ?? 'unknown'})`;
        const tail = stderrTail.replace(/\s+/g, ' ').trim();
        fail(new Error(tail ? `${detail}: ${tail.slice(0, 240)}` : detail));
      });
      proc.stdin?.on?.('error', (err) => {
        if (generation === gen) fail(err);
      });

      if (child !== proc) {
        finish(new CodexQueueError('unavailable', 'Codex app-server was replaced'));
        return;
      }

      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        const err = new CodexQueueError(
          'unavailable',
          'Codex app-server did not initialize in time',
        );
        reset(err.message, 'unavailable');
        finish(err);
      }, initTimeoutMs);
      pending.set(id, {
        resolve: () => {
          clearTimeout(timer);
          if (generation !== gen) {
            finish(new CodexQueueError('unavailable', 'Codex app-server was replaced'));
            return;
          }
          ready = true;
          try {
            proc.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
          } catch (err) {
            fail(err);
            return;
          }
          log?.log?.('[bridge] codex app-server connected');
          finish(null);
        },
        reject: (err) => {
          clearTimeout(timer);
          if (child === proc) {
            child = null;
            ready = false;
            generation += 1;
            try {
              proc.kill?.();
            } catch {
              /* already gone */
            }
          }
          finish(err);
        },
        timer,
      });
      try {
        proc.stdin.write(
          `${JSON.stringify({
            id,
            method: 'initialize',
            params: {
              clientInfo,
              capabilities: { experimentalApi: true, requestAttestation: false },
            },
          })}\n`,
        );
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        fail(err);
      }
    });
  }

  async function ensureStarted() {
    if (closed) throw new CodexQueueError('unavailable', 'Codex queue client is closed');
    if (child && ready) return;
    if (starting) return starting;
    starting = (async () => {
      const tried = new Set();
      let binary = codexBinary.resolve();
      let lastError = null;
      while (binary) {
        tried.add(binary);
        try {
          await startOnce(binary);
          codexBinary.remember?.(binary);
          return;
        } catch (err) {
          lastError = err;
          const unavailable =
            err?.queueKind === 'unavailable' || isSpawnUnavailable(err?.cause);
          if (!unavailable) throw err;
          binary = typeof codexBinary.next === 'function' ? codexBinary.next(tried) : null;
        }
      }
      throw new CodexQueueError(
        'unavailable',
        lastError?.message || 'the Codex app was not found on this computer',
      );
    })();
    try {
      await starting;
    } finally {
      starting = null;
    }
  }

  async function call(method, params, options = {}) {
    await ensureStarted();
    return request(method, params, options);
  }

  async function list(threadId, { cursor = null, limit = 100 } = {}) {
    const params = { threadId };
    if (cursor) params.cursor = cursor;
    if (limit != null) params.limit = limit;
    return call('thread/queue/list', params);
  }

  async function add(threadId, text) {
    return call(
      'thread/queue/add',
      {
        threadId,
        clientUserMessageId: randomUUID(),
        input: [{ type: 'text', text, text_elements: [] }],
      },
      { timeoutKind: 'uncertain' },
    );
  }

  async function update(threadId, queuedSubmissionId, input) {
    return call('thread/queue/update', {
      threadId,
      queuedSubmissionId,
      input,
    });
  }

  async function remove(threadId, queuedSubmissionId) {
    return call('thread/queue/delete', { threadId, queuedSubmissionId });
  }

  async function resumeThread(threadId, { excludeTurns = true } = {}) {
    return call('thread/resume', { threadId, excludeTurns }, { timeoutMs: 15_000 });
  }

  async function startTurn(threadId, text, { clientUserMessageId = randomUUID() } = {}) {
    return call(
      'turn/start',
      {
        threadId,
        turnTrigger: 'exec',
        clientUserMessageId,
        input: [{ type: 'text', text, text_elements: [] }],
      },
      { timeoutKind: 'uncertain' },
    );
  }

  async function steerTurn(
    threadId,
    expectedTurnId,
    text,
    { clientUserMessageId = randomUUID() } = {},
  ) {
    return call(
      'turn/steer',
      {
        threadId,
        expectedTurnId,
        clientUserMessageId,
        input: [{ type: 'text', text, text_elements: [] }],
      },
      { timeoutKind: 'uncertain' },
    );
  }

  async function interruptTurn(threadId, turnId) {
    return call(
      'turn/interrupt',
      { threadId, turnId },
      { timeoutMs: interruptTimeoutMs, timeoutKind: 'uncertain' },
    );
  }

  async function unsubscribeThread(threadId) {
    return call('thread/unsubscribe', { threadId });
  }

  function setListeners(next = {}) {
    listeners = next && typeof next === 'object' ? next : {};
  }

  function close() {
    if (closed) return;
    closed = true;
    reset('Codex queue client closed', 'unavailable');
  }

  return {
    list,
    add,
    update,
    delete: remove,
    resumeThread,
    startTurn,
    steerTurn,
    interruptTurn,
    unsubscribeThread,
    setListeners,
    close,
  };
}
