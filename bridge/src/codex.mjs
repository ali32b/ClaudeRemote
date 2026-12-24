import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import {
  CODEX_MISSING_MESSAGE,
  createCodexBinaryResolver,
  isSpawnUnavailable,
} from './codex-bin.mjs';
import { createCodexQueueClient } from './codex-app-server.mjs';

/**
 * Codex Desktop support for the bridge.
 *
 * Codex (the ChatGPT desktop app's Codex panel, and the `codex` CLI) keeps
 * every thread as an append-only JSONL "rollout" under
 * <codex>/sessions/YYYY/MM/DD/rollout-<time>-<threadId>.jsonl. A forked
 * thread gets a second file that shares the thread id and starts at the
 * fork's first record, so one thread can span several files; records carry a
 * thread-wide `ordinal`, which is what stitches them back together.
 *
 * The bridge reads those files the way it reads Claude's transcripts: tails
 * them incrementally, maps the records to the app's transcript shape, and
 * forwards a typed prompt to the Codex app's own engine: `codex queue` for a
 * busy or app-loaded thread, and `codex exec resume` for an idle thread that
 * is not open in the desktop. Nothing here writes to Codex's own files, and a
 * missing ~/.codex simply means no Codex sessions are reported.
 */

const MAX_TEXT = 6000;
const MAX_TOOL_TEXT = 4000;
const MAX_SESSIONS = 15;
// The session list is live work, not an archive: the newest threads are
// plenty beside the Code tab's sessions.
const SCAN_MS = 2000;
const MAX_STATES = 40;
// Large rollouts are summarized from their head and tail when building the
// session list; the full transcript is only parsed when a chat opens. Small
// rollouts keep the synchronous full parse.
const SUMMARY_THRESHOLD_BYTES = 2 * 1024 * 1024;
const SUMMARY_HEAD_BYTES = 2 * 1024 * 1024;
const SUMMARY_TAIL_CHUNK_BYTES = 256 * 1024;
const SUMMARY_COMPACT_WINDOW_BYTES = 2 * 1024 * 1024;
const SUMMARY_READ_CHUNK_BYTES = 4 * 1024 * 1024;
const FULL_PARSE_CHUNK_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 8_000_000;
const EDIT_LINE_CHARS = 200;
const EDIT_MAX_LINES = 160;
// A task that was started and never finished (the app was closed mid-run)
// must not read as "working" forever. Records are written while a turn runs,
// so a rollout that has been quiet this long is not working.
const BUSY_STALE_MS = 30 * 60 * 1000;
// An idle resume prints its first JSON event only after it has acquired the
// thread writer lock. The desktop app holds that lock for open threads and
// reports the conflict after a few seconds, so wait long enough to notice it
// and fall back to `codex queue` instead of reporting a lost message.
const RESUME_START_TIMEOUT_MS = 8000;
const QUEUE_START_WAIT_MS = 3000;
const QUEUE_START_POLL_MS = 150;
const LOCK_CONFLICT = /lock|in use|already|writer/i;
const IMAGE_DATA_URI = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const ROLLOUT_NAME =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl$/i;

// Codex's tool names, written the way the app's own rows know them. The
// command, the file and the search query stay the tool's own words.
const TOOL_ALIASES = {
  exec_command: 'Bash',
  read: 'Read',
  view_image: 'ViewImage',
  web_search: 'WebSearch',
  js: 'Execute',
};

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function itemTypeKey(value) {
  return String(value ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function positiveMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsedMs(value) {
  const n = Date.parse(value ?? '');
  return Number.isFinite(n) ? n : null;
}

function isContextCompaction(item) {
  return itemTypeKey(item?.type) === 'contextcompaction';
}

function mimeOf(raw) {
  const mime = String(raw ?? '').toLowerCase();
  return mime === 'image/jpg' ? 'image/jpeg' : mime;
}

function argsOf(payload) {
  const raw = payload?.arguments;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function firstLine(value, max = 300) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text.split('\n')[0].slice(0, max);
}

/** Plain text of a queued submission's input list, for the phone's bubble. */
function queuedText(input) {
  const parts = Array.isArray(input) ? input : [];
  return parts
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      if (part.type === 'text') return typeof part.text === 'string' ? part.text : '';
      if (part.type === 'localImage' || part.type === 'image') {
        const file =
          typeof part.path === 'string' ? part.path.split(/[\\/]/).pop() : '';
        return file ? `[image: ${file}]` : '[image]';
      }
      if (part.type === 'mention' || part.type === 'skill') {
        const name = part.name || part.path || '';
        return name ? `[${part.type}: ${name}]` : `[${part.type}]`;
      }
      return `[${String(part.type || 'attachment')}]`;
    })
    .filter(Boolean)
    .join('\n')
    .trim()
    .slice(0, MAX_TEXT);
}

function queuedMessage(raw) {
  const id = typeof raw?.id === 'string' ? raw.id : '';
  return { id, text: queuedText(raw?.input), canEdit: Boolean(id) };
}

/**
 * A path as the transcript shows it: relative to the thread's directory, the
 * way the desktop draws file rows. Paths outside it keep their full form.
 */
function relPath(full, cwd) {
  const shown = String(full ?? '').replace(/\\/g, '/');
  if (!shown || typeof cwd !== 'string' || !cwd) return shown;
  const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!base) return shown;
  if (shown.length >= base.length && shown.slice(0, base.length).toLowerCase() === base.toLowerCase()) {
    const rest = shown.slice(base.length);
    if (rest === '') return '.';
    if (rest.startsWith('/')) return rest.replace(/^\/+/, '') || '.';
  }
  return shown;
}

/** What a tool step's row carries: the command, the file, the query. */
function toolLabel(name, input) {
  if (!input || typeof input !== 'object') return '';
  const str = (key) => (typeof input[key] === 'string' ? input[key] : '');
  switch (name) {
    case 'exec_command':
      return str('cmd').slice(0, MAX_TOOL_TEXT) || str('command');
    case 'read':
    case 'view_image':
      return str('path').slice(0, 400);
    case 'js':
      return firstLine(str('title'), 200) || firstLine(str('code'), 300);
    case 'imagegen':
      return firstLine(str('prompt'), 300);
    case 'write_stdin': {
      const id = str('session_id');
      const chars = str('chars');
      return id ? `session ${id}${chars ? ` · ${chars.length} chars` : ''}` : chars.slice(0, 200);
    }
    case 'create_thread':
      return firstLine(str('title'), 120) || firstLine(str('prompt'), 300);
    case 'send_message_to_thread': {
      const id = str('threadId');
      const prompt = firstLine(str('prompt'), 200);
      return [id, prompt].filter(Boolean).join(' · ');
    }
    case 'wait_threads':
      return Array.isArray(input.targets) ? `${input.targets.length} thread${input.targets.length === 1 ? '' : 's'}` : '';
    case 'memory_search':
      return firstLine(str('query'), 300);
    case 'memory_save':
      return str('id').slice(0, 120);
    default: {
      for (const key of ['cmd', 'command', 'path', 'query', 'prompt', 'description', 'url', 'text', 'code']) {
        const value = str(key);
        if (value) return firstLine(value, 300);
      }
      return '';
    }
  }
}

/**
 * Codex's tool output carries the harness's own header ("Chunk ID … Wall
 * time … Output:"). The phone's output pane should show the command's
 * output, not that preamble; the exit code still decides whether the row is
 * drawn red.
 */
function cleanResult(raw) {
  let text = String(raw ?? '');
  let error = false;
  const head =
    /^(?:Chunk ID:.*\n)?Wall time:[^\n]*\n(?:Process exited with code (-?\d+)\n)?(?:Original token count:[^\n]*\n)?Output:\n/.exec(
      text,
    );
  if (head) {
    text = text.slice(head[0].length);
    if (head[1] != null && head[1] !== '0') error = true;
  }
  if (/^(?:Error|error:|failed to |unsupported call)/i.test(text.trim())) error = true;
  return { text: text.slice(0, MAX_TEXT), error };
}

function planOf(input) {
  if (!input || !Array.isArray(input.plan)) return null;
  const items = input.plan
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      content: String(item.step ?? item.content ?? '').trim().slice(0, 300),
      status: ['pending', 'in_progress', 'completed'].includes(item.status)
        ? item.status
        : 'pending',
    }))
    .filter((item) => item.content)
    .slice(0, 40);
  return items.length ? { items, scope: null } : null;
}

/**
 * `apply_patch` writes every file it touches into one patch. Each file
 * becomes its own edit card, the way the desktop draws a multi-file patch;
 * they all share the call id, so the call's own result text is dropped.
 */
function patchEdits(input, cwd) {
  const text = String(input ?? '');
  const files = [];
  let cur = null;
  const push = (kind, line) => {
    if (!cur) return;
    if (cur.lines.length >= EDIT_MAX_LINES) {
      cur.truncated = true;
      return;
    }
    cur.lines.push({ t: kind, text: line.slice(0, EDIT_LINE_CHARS) });
    if (kind === '+') cur.added += 1;
    else if (kind === '-') cur.removed += 1;
  };
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    if (raw.startsWith('*** Begin Patch') || raw.startsWith('*** End Patch')) continue;
    const head = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(raw);
    if (head) {
      cur = {
        kind: head[1],
        full: head[2].trim(),
        lines: [],
        added: 0,
        removed: 0,
        truncated: false,
      };
      files.push(cur);
      if (head[1] === 'Delete') push('-', '(file deleted)');
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith('*** Move to: ')) {
      cur.full = raw.slice('*** Move to: '.length).trim();
      continue;
    }
    if (raw.startsWith('@@') || raw.startsWith('\\ No newline')) continue;
    if (raw.startsWith('+')) push('+', raw.slice(1));
    else if (raw.startsWith('-')) push('-', raw.slice(1));
    else if (raw.startsWith(' ')) push(' ', raw.slice(1));
    else if (raw === '') push(' ', '');
    else push(' ', raw);
  }
  return files
    .filter((file) => file.lines.length && file.full)
    .map((file) => {
      const shown = relPath(file.full, cwd);
      return {
        path: shown.slice(0, 400),
        file: shown.split('/').pop() || shown,
        added: file.added,
        removed: file.removed,
        lines: file.lines,
        truncated: file.truncated,
        ...(file.kind === 'Add' ? { created: true } : {}),
      };
    });
}

/** Flat text of a block list, kept in sync as results are attached. */
function flatten(blocks) {
  return blocks
    .map((block) =>
      block.type === 'text'
        ? block.text
        : block.type === 'tool_use'
          ? `[tool: ${block.name}]`
          : '',
    )
    .filter(Boolean)
    .join('\n')
    .slice(0, MAX_TEXT);
}

/** One rollout file, tailed from the last complete line. */
function emptyFile(file) {
  return {
    path: file,
    size: 0,
    offset: 0,
    carry: Buffer.alloc(0),
    items: [],
    loc: new Map(),
    meta: null,
    lastOrd: -1,
    lastTs: null,
    turnId: null,
    mtime: 0,
  };
}

function readLineAt(file, offset) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const chunks = [];
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = offset;
    let total = 0;
    while (pos < size && total < 32 * 1024 * 1024) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const view = buf.subarray(0, n);
      const nl = view.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(view.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(view));
      pos += n;
      total += n;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The newest record time in a rollout, found by walking back from the end.
 * File mtime is not trustworthy for Codex's open, append-only rollouts: on
 * Windows it can stay at the creation time for hours. This is only called
 * when a rollout's size or mtime changed, and reads at most a couple of MB.
 */
function lastTimestampAt(file, size) {
  if (!size) return 0;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    let pos = size;
    let back = 64 * 1024;
    let text = '';
    while (pos > 0 && text.length < 2 * 1024 * 1024) {
      const start = Math.max(0, pos - back);
      const length = pos - start;
      const buffer = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, buffer, 0, length, start);
      text = buffer.subarray(0, read).toString('utf8') + text;
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const record = JSON.parse(line);
          const at = typeof record?.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
          if (Number.isFinite(at)) return at;
        } catch {
          // The tail began in the middle of a record, or the writer is still
          // appending it. A previous complete line is just as good.
        }
      }
      pos = start;
      back = Math.min(back * 2, 2 * 1024 * 1024);
    }
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return 0;
}

function lineTimestamp(line) {
  const match = /"timestamp"\s*:\s*"([^"]+)"/.exec(line);
  return match ? match[1] : null;
}

function isSummaryCandidate(line) {
  return (
    line.includes('"provenance"') ||
    line.includes('"task_started"') ||
    line.includes('"task_complete"') ||
    line.includes('"turn_aborted"') ||
    line.includes('"ContextCompaction"') ||
    line.includes('"type":"compacted"')
  );
}

/**
 * The handful of rollout records a session list needs, without building
 * transcript items or parsing tool output. Used for large rollouts whose full
 * transcript would take seconds to map.
 */
function summaryEventOf(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object') return null;
  const ts = typeof record.timestamp === 'string' ? record.timestamp : null;
  const ord = Number.isFinite(record.ordinal) ? record.ordinal : null;
  if (record.type === 'compacted') return { kind: 'compact-outer', ts, ord };
  const payload = record.payload;
  if (!payload || typeof payload !== 'object') return null;
  if (record.type === 'event_msg') {
    const kind = payload.type;
    if (kind === 'task_started' || kind === 'task_complete' || kind === 'turn_aborted') {
      const turnId =
        typeof payload.turn_id === 'string'
          ? payload.turn_id
          : typeof payload.turn_attribution?.turn_id === 'string'
            ? payload.turn_attribution.turn_id
            : null;
      return {
        kind: 'task',
        task: kind === 'task_started' ? 'started' : kind === 'task_complete' ? 'complete' : 'aborted',
        ts,
        ord,
        turnId,
      };
    }
    if (
      (kind === 'item_started' || kind === 'item_completed') &&
      isContextCompaction(payload.item)
    ) {
      return {
        kind: kind === 'item_started' ? 'compact-start' : 'compact-end',
        id: typeof payload.item?.id === 'string' && payload.item.id ? payload.item.id : null,
        ts,
        ord,
      };
    }
    return null;
  }
  if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    const provenance = Array.isArray(payload.internal_chat_message_metadata_passthrough?.content_item_metadata)
      ? payload.internal_chat_message_metadata_passthrough.content_item_metadata
      : [];
    if (!provenance.some((item) => item?.provenance?.type === 'user')) return null;
    const content = Array.isArray(payload.content) ? payload.content : [];
    const text = content
      .filter((part) => part?.type === 'input_text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
      .trim();
    if (!text) return null;
    return { kind: 'user', ts, ord, text: text.slice(0, MAX_TEXT) };
  }
  return null;
}

/** Summary state for one large rollout file: head metadata plus tail events. */
function initSummaryFile(filePath, stat) {
  const file = {
    path: filePath,
    summary: true,
    meta: null,
    lastTs: null,
    lastTask: null,
    lastUserTs: null,
    firstUser: null,
    firstUserTs: null,
    openCompacts: new Set(),
    anonCompacts: 0,
    size: stat.size,
    mtime: stat.mtimeMs,
    carry: Buffer.alloc(0),
  };
  if (!stat.size) return file;

  // Head: session_meta (cwd, startedAt) and the first real user message (the
  // fallback title). Both live near the start of a rollout.
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const take = Math.min(stat.size, SUMMARY_HEAD_BYTES);
      const buffer = Buffer.allocUnsafe(take);
      const read = fs.readSync(fd, buffer, 0, take, 0);
      let text = buffer.subarray(0, read).toString('utf8');
      const complete = take >= stat.size;
      const lines = text.split('\n');
      if (!complete) lines.pop();
      const first = lines[0] ?? '';
      if (first.includes('"session_meta"')) {
        try {
          const record = JSON.parse(first);
          const payload = record?.payload;
          if (payload && typeof payload === 'object') {
            file.meta = {
              cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
              timestamp:
                typeof payload.timestamp === 'string'
                  ? payload.timestamp
                  : typeof record?.timestamp === 'string'
                    ? record.timestamp
                    : null,
            };
          }
        } catch {
          /* malformed meta; still list the thread */
        }
      }
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes('"provenance"') || !line.includes('"user"')) continue;
        const event = summaryEventOf(line);
        if (event?.kind === 'user' && event.text) {
          file.firstUser = event.text;
          file.firstUserTs = event.ts;
          break;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* unreadable head; leave defaults */
  }

  // Tail: the newest task state, user prompt time and compaction state. Walk
  // backward line by line until those are known; almost every finished
  // rollout resolves in the first chunk.
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const flags = {
      foundTask: false,
      foundUser: false,
      foundLastTs: false,
      foundCompact: false,
    };
    const done = () =>
      flags.foundTask && flags.foundUser && flags.foundLastTs && flags.foundCompact;
    let pos = stat.size;
    let carry = Buffer.alloc(0);
    let firstChunk = true;
    const compactUntil = Math.max(0, stat.size - SUMMARY_COMPACT_WINDOW_BYTES);
    while (pos > 0 && !done()) {
      const start = Math.max(0, pos - SUMMARY_TAIL_CHUNK_BYTES);
      const chunk = Buffer.allocUnsafe(pos - start);
      const read = fs.readSync(fd, chunk, 0, chunk.length, start);
      pos = start;
      const fresh = chunk.subarray(0, read);
      let data = carry.length ? Buffer.concat([fresh, carry]) : fresh;
      if (firstChunk) {
        firstChunk = false;
        if (data.length && data[data.length - 1] !== 0x0a) {
          const lastNl = data.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            file.carry = Buffer.from(data.subarray(lastNl + 1));
            data = data.subarray(0, lastNl + 1);
          } else {
            file.carry = Buffer.from(data);
            data = Buffer.alloc(0);
          }
        }
      }
      let end = data.length;
      if (end > 0 && data[end - 1] === 0x0a) end -= 1;
      let carryBytes = null;
      while (end > 0 && !done()) {
        const nl = data.lastIndexOf(0x0a, end - 1);
        if (nl < 0) {
          if (pos > 0) {
            carryBytes = data.subarray(0, end);
          } else {
            processSummaryLine(file, data.subarray(0, end).toString('utf8'), flags);
          }
          break;
        }
        if (end > nl + 1) {
          processSummaryLine(file, data.subarray(nl + 1, end).toString('utf8'), flags);
        }
        end = nl;
      }
      carry = carryBytes ? Buffer.from(carryBytes) : Buffer.alloc(0);
      if (pos <= compactUntil) flags.foundCompact = true;
    }
  } catch {
    /* keep head fields */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return file;
}

/**
 * Applies one summary record line. `flags` is set only while walking a
 * rollout backward, where the first event seen for each field is the newest
 * and later older lines must not overwrite it.
 */
function processSummaryLine(file, rawLine, flags = null) {
  const line = rawLine.trim();
  if (!line) return;
  const backward = flags !== null;
  if (!backward || !flags.foundLastTs) {
    const ts = lineTimestamp(line);
    if (ts && (!file.lastTs || ts > file.lastTs)) file.lastTs = ts;
    if (backward && ts) flags.foundLastTs = true;
  }
  if (!isSummaryCandidate(line)) return;
  const event = summaryEventOf(line);
  if (!event) return;
  if (event.kind === 'user') {
    if (backward) {
      if (flags.foundUser) return;
      flags.foundUser = true;
      file.lastUserTs = event.ts;
      if (!file.firstUser && event.text) {
        file.firstUser = event.text;
        file.firstUserTs = event.ts;
      }
      return;
    }
    if (event.ts && (!file.lastUserTs || event.ts > file.lastUserTs)) file.lastUserTs = event.ts;
    if (!file.firstUser && event.text) {
      file.firstUser = event.text;
      file.firstUserTs = event.ts;
    }
    return;
  }
  if (event.kind === 'task') {
    if (backward) {
      if (flags.foundTask) return;
      flags.foundTask = true;
      file.lastTask = { task: event.task, ts: event.ts, ord: event.ord };
      return;
    }
    const current = file.lastTask;
    const newer =
      !current ||
      !event.ts ||
      !current.ts ||
      event.ts > current.ts ||
      (event.ts === current.ts && (event.ord ?? -1) >= (current.ord ?? -1));
    if (newer) file.lastTask = { task: event.task, ts: event.ts, ord: event.ord };
    return;
  }
  if (event.kind === 'compact-start') {
    if (backward) {
      if (flags.foundCompact) return;
      flags.foundCompact = true;
      file.openCompacts.add(event.id ?? `anon:${file.anonCompacts++}`);
      return;
    }
    file.openCompacts.add(event.id ?? `anon:${file.anonCompacts++}`);
    return;
  }
  if (event.kind === 'compact-end' || event.kind === 'compact-outer') {
    if (backward) {
      if (flags.foundCompact) return;
      flags.foundCompact = true;
      // A completed compaction at the tail: nothing is open.
      return;
    }
    if (event.kind === 'compact-end' && event.id && file.openCompacts.has(event.id)) {
      file.openCompacts.delete(event.id);
    } else {
      const keys = [...file.openCompacts];
      if (keys.length) file.openCompacts.delete(keys[keys.length - 1]);
    }
  }
}

/** Reads bytes appended to a large rollout since its summary was built. */
function readSummaryDelta(file) {
  let stat;
  try {
    stat = fs.statSync(file.path);
  } catch {
    return false;
  }
  if (stat.size === file.size) {
    file.mtime = stat.mtimeMs;
    return false;
  }
  if (stat.size < file.size) {
    Object.assign(file, initSummaryFile(file.path, stat));
    return true;
  }
  let fd;
  try {
    fd = fs.openSync(file.path, 'r');
    let pos = file.size;
    let carry = file.carry;
    while (pos < stat.size) {
      const want = Math.min(SUMMARY_READ_CHUNK_BYTES, stat.size - pos);
      const buffer = Buffer.allocUnsafe(want);
      const read = fs.readSync(fd, buffer, 0, want, pos);
      if (read <= 0) break;
      pos += read;
      const fresh = buffer.subarray(0, read);
      const data = carry.length ? Buffer.concat([carry, fresh]) : fresh;
      let lineStart = 0;
      while (true) {
        const nl = data.indexOf(0x0a, lineStart);
        if (nl < 0) break;
        processSummaryLine(file, data.subarray(lineStart, nl).toString('utf8'));
        lineStart = nl + 1;
      }
      carry = Buffer.from(data.subarray(lineStart));
      file.size = pos;
    }
    file.carry = carry;
    file.mtime = stat.mtimeMs;
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function createCodex(config = {}, log = console, deps = {}) {
  const run = deps.execFile ?? execFile;
  const spawnCodex = deps.spawn ?? spawn;
  const codexBinary = createCodexBinaryResolver(config, deps);
  const root = typeof config.codexDir === 'string' ? config.codexDir : null;
  const sessionsRoot = root ? path.join(root, 'sessions') : null;
  const indexPath = root ? path.join(root, 'session_index.jsonl') : null;
  const summaryThreshold =
    Number.isFinite(deps.summaryThresholdBytes) && deps.summaryThresholdBytes >= 0
      ? deps.summaryThresholdBytes
      : SUMMARY_THRESHOLD_BYTES;
  // A thread opened for chat (transcript/image) stays fully parsed so
  // sending and stopping can read it synchronously. The watcher only ever
  // calls listSessions, which may evict down to the list.
  const pinned = new Set();

  function pin(uuid) {
    pinned.delete(uuid);
    pinned.add(uuid);
    while (pinned.size > MAX_SESSIONS) pinned.delete(pinned.values().next().value);
  }
  const running = new Map();
  const queueStartWaitMs =
    Number.isFinite(deps.queueStartWaitMs) && deps.queueStartWaitMs >= 0
      ? deps.queueStartWaitMs
      : QUEUE_START_WAIT_MS;
  const queueClient =
    deps.queueClient ??
    createCodexQueueClient({
      codexBinary,
      root,
      spawn: deps.spawnAppServer ?? spawn,
      log,
    });
  const ownedTurns = new Map();
  const liveCompacts = new Map();
  let liveKeySeq = 0;
  if (typeof queueClient.setListeners === 'function') {
    queueClient.setListeners({
      onNotification: handleAppNotification,
      onDisconnect: handleAppDisconnect,
    });
  }

  const states = new Map();
  const pendingChats = new Set();
  const stamps = new Map();
  let index = new Map();
  let scannedAt = 0;
  let titles = new Map();
  let titlesMark = '';

  function scan() {
    if (!sessionsRoot || Date.now() - scannedAt < SCAN_MS) return index;
    const found = [];
    const walk = (dir, depth) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < 4) walk(full, depth + 1);
        } else if (entry.isFile() && ROLLOUT_NAME.test(entry.name)) {
          found.push(full);
        }
      }
    };
    walk(sessionsRoot, 0);
    const next = new Map();
    for (const file of found) {
      const match = ROLLOUT_NAME.exec(path.basename(file));
      if (!match) continue;
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const uuid = match[1].toLowerCase();
      let row = next.get(uuid);
      if (!row) {
        row = { uuid, files: [] };
        next.set(uuid, row);
      }
      const known = stamps.get(file);
      let stamp;
      if (known && known.size === stat.size && known.mtime === stat.mtimeMs) {
        stamp = known.at;
      } else {
        stamp = lastTimestampAt(file, stat.size);
        stamps.set(file, { size: stat.size, mtime: stat.mtimeMs, at: stamp });
      }
      row.files.push({ path: file, updatedAt: Math.max(stat.mtimeMs, stamp) });
    }
    for (const row of next.values()) {
      row.files.sort((a, b) => a.path.localeCompare(b.path));
      row.updatedAt = row.files.reduce((max, file) => Math.max(max, file.updatedAt), 0);
    }
    const present = new Set(found);
    for (const file of stamps.keys()) if (!present.has(file)) stamps.delete(file);
    index = next;
    scannedAt = Date.now();
    return index;
  }

  /** thread_name from session_index.jsonl, re-read only when it grew. */
  function loadTitles() {
    if (!indexPath) return titles;
    let stat;
    try {
      stat = fs.statSync(indexPath);
    } catch {
      return titles;
    }
    const mark = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    if (mark === titlesMark) return titles;
    const map = new Map();
    try {
      for (const line of fs.readFileSync(indexPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        const id = typeof row?.id === 'string' ? row.id.toLowerCase() : '';
        const name = typeof row?.thread_name === 'string' ? row.thread_name.trim() : '';
        if (id && name) map.set(id, name.slice(0, 120));
      }
    } catch {
      return titles;
    }
    titles = map;
    titlesMark = mark;
    return titles;
  }

  function stateOf(uuid) {
    let state = states.get(uuid);
    if (!state) {
      state = {
        uuid,
        files: new Map(),
        entries: [],
        plan: null,
        busy: false,
        name: 'Codex session',
        cwd: null,
        startedAt: null,
        lastTs: null,
        lastUserTs: null,
        lastTask: null,
        mark: undefined,
        built: false,
        // 'full' keeps parsed transcript items, 'summary' only carries the
        // few list fields read from the head and tail of a large rollout.
        mode: null,
        summaryCompacting: false,
        totalSize: 0,
        loadingFull: null,
      };
      states.set(uuid, state);
    }
    return state;
  }

  function parseLine(file, line, offset, cwd) {
    if (!line.trim()) return false;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return false;
    }
    if (!record || typeof record !== 'object') return false;
    const ord = Number.isFinite(record.ordinal) ? record.ordinal : file.lastOrd + 1;
    file.lastOrd = ord;
    const ts = typeof record.timestamp === 'string' ? record.timestamp : null;
    if (ts && (!file.lastTs || ts > file.lastTs)) file.lastTs = ts;
    const payload = record.payload;
    if (!payload || typeof payload !== 'object') return false;

    if (record.type === 'session_meta') {
      if (!file.meta) {
        file.meta = {
          cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
          timestamp: typeof payload.timestamp === 'string' ? payload.timestamp : ts,
        };
      }
      return false;
    }

    if (record.type === 'compacted') {
      file.items.push({
        ord,
        ts,
        kind: 'compact',
        event: 'rollout',
        itemId: null,
        startedAtMs: null,
        completedAtMs: parsedMs(ts),
      });
      return true;
    }

    if (record.type === 'event_msg') {
      const kind = payload.type;
      if (
        (kind === 'item_started' || kind === 'item_completed') &&
        isContextCompaction(payload.item)
      ) {
        const item = payload.item;
        file.items.push({
          ord,
          ts,
          kind: 'compact',
          event: kind === 'item_started' ? 'started' : 'completed',
          itemId: typeof item?.id === 'string' && item.id ? item.id : null,
          startedAtMs: positiveMs(
            payload.started_at_ms ?? payload.startedAtMs ?? item?.startedAtMs,
          ),
          completedAtMs: positiveMs(
            payload.completed_at_ms ?? payload.completedAtMs ?? item?.completedAtMs,
          ),
        });
        return true;
      }
      if (kind === 'task_started' || kind === 'task_complete' || kind === 'turn_aborted') {
        const turnId =
          typeof payload.turn_id === 'string'
            ? payload.turn_id
            : typeof payload.turn_attribution?.turn_id === 'string'
              ? payload.turn_attribution.turn_id
              : null;
        if (turnId) file.turnId = turnId;
        file.items.push({
          ord,
          ts,
          kind: 'task',
          task: kind === 'task_started' ? 'started' : kind === 'task_complete' ? 'complete' : 'aborted',
          turnId,
        });
        return true;
      }
      return false;
    }

    if (record.type !== 'response_item') return false;

    const type = payload.type;
    if (type === 'message' && payload.role === 'user') {
      // The harness writes its own turns (environment context, AGENTS.md,
      // browser tabs) as role "user". Only what the person typed is theirs;
      // the metadata says so, and a fork copies it along.
      const provenance = Array.isArray(payload.internal_chat_message_metadata_passthrough?.content_item_metadata)
        ? payload.internal_chat_message_metadata_passthrough.content_item_metadata
        : [];
      if (!provenance.some((item) => item?.provenance?.type === 'user')) return false;
      const content = Array.isArray(payload.content) ? payload.content : [];
      const texts = [];
      const images = [];
      content.forEach((part, ci) => {
        if (part?.type === 'input_text' && typeof part.text === 'string') {
          texts.push(part.text);
        } else if (part?.type === 'input_image' && typeof part.image_url === 'string') {
          const match = IMAGE_DATA_URI.exec(part.image_url);
          if (!match) return;
          const ref = `${ord}.${ci}`;
          file.loc.set(ref, { offset, src: 'content' });
          images.push({ type: 'image', name: null, text: '[image]', ref, mime: mimeOf(match[1]) });
        }
      });
      const text = texts.join('\n').trim();
      if (!text && !images.length) return false;
      const blocks = [];
      if (text) blocks.push({ type: 'text', name: null, text: text.slice(0, MAX_TEXT) });
      blocks.push(...images);
      file.items.push({ ord, ts, kind: 'user', text: text.slice(0, MAX_TEXT), blocks });
      return true;
    }

    if (type === 'message' && payload.role === 'assistant') {
      const content = Array.isArray(payload.content) ? payload.content : [];
      const text = content
        .filter((part) => part && (part.type === 'output_text' || part.type === 'text'))
        .map((part) => (typeof part.text === 'string' ? part.text : ''))
        .join('');
      if (text.trim()) {
        file.items.push({ ord, ts, kind: 'assistant', text: text.slice(0, MAX_TEXT) });
        return true;
      }
      return false;
    }

    if (type === 'reasoning') {
      const summary = Array.isArray(payload.summary)
        ? payload.summary
            .map((part) => (typeof part?.text === 'string' ? part.text : ''))
            .filter(Boolean)
            .join('\n\n')
        : '';
      if (summary.trim()) {
        file.items.push({ ord, ts, kind: 'thinking', text: summary.slice(0, MAX_TEXT) });
        return true;
      }
      return false;
    }

    if (type === 'function_call') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
      const rawName = typeof payload.name === 'string' ? payload.name : 'tool';
      const input = argsOf(payload);
      if (rawName === 'update_plan') {
        const plan = planOf(input);
        if (!plan || !callId) return false;
        file.items.push({ ord, ts, kind: 'plan', callId, plan, turnId: file.turnId });
        return true;
      }
      const name = TOOL_ALIASES[rawName] ?? rawName;
      file.items.push({
        ord,
        ts,
        kind: 'call',
        callId,
        name,
        label: toolLabel(rawName, input),
      });
      return true;
    }

    if (type === 'function_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
      if (!callId) return false;
      const output = payload.output;
      let text = '';
      let error = false;
      const images = [];
      if (typeof output === 'string') {
        const clean = cleanResult(output);
        text = clean.text;
        error = clean.error;
      } else if (Array.isArray(output)) {
        const texts = [];
        output.forEach((part, ci) => {
          if (part?.type === 'input_text' && typeof part.text === 'string') {
            texts.push(part.text);
          } else if (part?.type === 'input_image' && typeof part.image_url === 'string') {
            const match = IMAGE_DATA_URI.exec(part.image_url);
            if (!match) return;
            const ref = `${ord}.${ci}`;
            file.loc.set(ref, { offset, src: 'output' });
            images.push({ type: 'image', name: null, text: '[image]', ref, mime: mimeOf(match[1]) });
          }
        });
        const clean = cleanResult(texts.join(''));
        text = clean.text;
        error = clean.error;
      }
      if (!text && !images.length) return false;
      file.items.push({ ord, ts, kind: 'result', callId, text, error, images });
      return true;
    }

    if (type === 'custom_tool_call' && payload.name === 'apply_patch') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
      const edits = patchEdits(payload.input, cwd);
      if (!edits.length) return false;
      file.items.push({ ord, ts, kind: 'edit', callId, edits });
      return true;
    }

    if (type === 'web_search_call') {
      const action = payload.action && typeof payload.action === 'object' ? payload.action : {};
      const query =
        typeof action.query === 'string'
          ? action.query
          : Array.isArray(action.queries)
            ? action.queries.filter((q) => typeof q === 'string').join(', ')
            : '';
      file.items.push({
        ord,
        ts,
        kind: 'call',
        callId: typeof payload.call_id === 'string' ? payload.call_id : null,
        name: 'WebSearch',
        label: query.slice(0, 300),
      });
      return true;
    }

    return false;
  }

  /** Reads whatever the file gained since the last look. */
  function readTail(file) {
    let stat;
    try {
      stat = fs.statSync(file.path);
    } catch {
      return false;
    }
    if (stat.size === file.size) return false;
    let changed = false;
    if (stat.size < file.size) {
      // Rewritten or truncated: start over instead of serving a mix.
      file.offset = 0;
      file.carry = Buffer.alloc(0);
      file.size = 0;
      file.items = [];
      file.loc.clear();
      file.meta = null;
      file.lastOrd = -1;
      file.turnId = null;
      changed = true;
    }
    file.mtime = stat.mtimeMs;
    const base = file.offset;
    const length = stat.size - file.size;
    if (length > 0) {
      const buffer = Buffer.allocUnsafe(length);
      let fd;
      let read = 0;
      try {
        fd = fs.openSync(file.path, 'r');
        read = fs.readSync(fd, buffer, 0, length, file.size);
      } catch {
        // The rollout was replaced or removed between stat and open. Keep the
        // last good state; the next look (or the file's return) will settle it.
        return changed;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      const fresh = buffer.subarray(0, read);
      const data = file.carry.length ? Buffer.concat([file.carry, fresh]) : fresh;
      let pos = 0;
      let consumed = 0;
      while (true) {
        const nl = data.indexOf(0x0a, pos);
        if (nl < 0) break;
        if (parseLine(file, data.subarray(pos, nl).toString('utf8'), base + pos, file.meta?.cwd ?? null)) {
          changed = true;
        }
        pos = nl + 1;
        consumed = pos;
      }
      file.carry = data.subarray(pos);
      file.offset = base + consumed;
      file.size += read;
    }
    if (file.size < stat.size && length <= 0) file.size = stat.size;
    return changed;
  }

  function rebuild(state) {
    const sourceOrder = new Map();
    let sourceRank = 0;
    for (const source of [...state.files.keys()].sort((a, b) => String(a).localeCompare(String(b)))) {
      sourceOrder.set(source, sourceRank++);
    }
    const items = [];
    for (const file of state.files.values()) {
      let seq = 0;
      const rank = sourceOrder.get(file.path) ?? 0;
      for (const item of file.items) {
        items.push({
          ...item,
          _source: file.path,
          _sourceRank: rank,
          _seq: seq++,
          _ts: parsedMs(item.ts) ?? Number.POSITIVE_INFINITY,
        });
      }
    }
    // A fork file copies history under the same ordinals while newer records
    // can carry lower ordinals than the parent's last turn. Timestamp order is
    // the thread's real chronology; ordinal, file and file position only break
    // ties. Never merge distinct records just because their ordinals collide.
    items.sort((a, b) => {
      if (a._ts !== b._ts) return a._ts < b._ts ? -1 : 1;
      if (a.ord !== b.ord) return a.ord - b.ord;
      if (a._sourceRank !== b._sourceRank) return a._sourceRank - b._sourceRank;
      return a._seq - b._seq;
    });
    const signatures = new Map();
    const ordered = [];
    const plainOf = (item) => {
      const { _source, _sourceRank, _seq, _ts, ...plain } = item;
      return plain;
    };
    for (const item of items) {
      const base = `${item.ts ?? ''}|${item.ord}|${item.kind}`;
      const bucket = signatures.get(base);
      if (!bucket) {
        // Most records never collide; build the JSON signature lazily only
        // when a fork actually copied an item under the same ordinal.
        signatures.set(base, { first: item, seen: null });
        ordered.push(item);
        continue;
      }
      if (!bucket.seen) bucket.seen = new Set([JSON.stringify(plainOf(bucket.first))]);
      const signature = JSON.stringify(plainOf(item));
      if (bucket.seen.has(signature)) continue;
      bucket.seen.add(signature);
      ordered.push(item);
    }

    const entries = [];
    const calls = new Map();
    const hidden = new Set();
    const compactOpen = new Map();
    let pendingOuter = null;
    const rolloutCompactIds = new Set();
    const liveCompactMap = liveCompacts.get(state.uuid) ?? null;
    // The Codex desktop runtime rejects tools it does not offer with
    // "unsupported call: <name>" (update_plan is one of them today). A call
    // that never ran never showed the user a checklist, so its arguments must
    // not freeze a phantom task list on the phone either.
    const failed = new Set();
    for (const item of ordered) {
      if (item.kind === 'result' && item.callId && item.error) failed.add(item.callId);
    }
    let plan = null;
    let planTurnId = null;
    let currentTurnId = null;
    let lastTask = null;
    let firstUser = '';
    let lastTs = null;
    // When the person last wrote in this thread. The session list is ordered
    // by it so a working turn (tool calls and results landing every few
    // seconds) cannot keep swapping two active threads' places and making the
    // bridge rebroadcast the whole list to the phone.
    let lastUserTs = null;
    let cwd = null;
    let startedAt = null;

    function compactBlock({
      compacting,
      startedAtMs = null,
      completedAtMs = null,
      itemId = null,
    }) {
      return {
        type: 'compact',
        name: null,
        text: compacting ? 'Compacting conversation…' : 'Conversation compacted',
        compact: {
          trigger: 'auto',
          preTokens: null,
          postTokens: null,
          compacting,
          startedAtMs,
          completedAtMs,
          itemId,
        },
      };
    }

    function addCompactEntry(item, options, fixedUuid = null) {
      const block = compactBlock(options);
      const entry = {
        uuid: fixedUuid ?? `c${item.ord}`,
        role: 'system',
        text: block.text,
        blocks: [block],
        ts: item.ts,
        isMeta: false,
      };
      entries.push(entry);
      return { entry, block };
    }

    function matchingLiveOuter(tsMs) {
      if (!liveCompactMap) return false;
      for (const compact of liveCompactMap.values()) {
        const anchor = compact.completedAtMs ?? compact.startedAtMs;
        if (!tsMs || !anchor || Math.abs(anchor - tsMs) <= 60_000) {
          if (compact.completedAtMs == null) compact.completedAtMs = tsMs ?? Date.now();
          return true;
        }
      }
      return false;
    }

    for (const file of state.files.values()) {
      if (file.meta) {
        if (!cwd && file.meta.cwd) cwd = file.meta.cwd;
        const started = file.meta.timestamp ? Date.parse(file.meta.timestamp) : NaN;
        if (Number.isFinite(started) && (startedAt == null || started < startedAt)) startedAt = started;
      }
      if (file.lastTs && (!lastTs || file.lastTs > lastTs)) lastTs = file.lastTs;
    }

    for (const item of ordered) {
      if (item.ts && (!lastTs || item.ts > lastTs)) lastTs = item.ts;
      if (item.kind === 'task') {
        lastTask = item;
        if (item.turnId) currentTurnId = item.turnId;
        continue;
      }
      if (item.kind === 'plan') {
        hidden.add(item.callId);
        if (failed.has(item.callId)) continue;
        plan = item.plan;
        planTurnId = item.turnId ?? null;
        entries.push({
          uuid: `c${item.ord}`,
          role: 'assistant',
          text: '',
          blocks: [
            {
              type: 'tool_use',
              id: item.callId,
              name: 'update_plan',
              text: '',
              plan: item.plan,
            },
          ],
          ts: item.ts,
          isMeta: false,
        });
        continue;
      }
      if (item.kind === 'edit') {
        if (item.callId) hidden.add(item.callId);
        entries.push({
          uuid: `c${item.ord}`,
          role: 'assistant',
          text: '',
          blocks: item.edits.map((edit) => ({
            type: 'tool_use',
            id: item.callId,
            name: 'apply_patch',
            text: '',
            edit,
          })),
          ts: item.ts,
          isMeta: false,
        });
        continue;
      }
      if (item.kind === 'call') {
        const entry = {
          uuid: `c${item.ord}`,
          role: 'assistant',
          text: '',
          blocks: [
            {
              type: 'tool_use',
              id: item.callId,
              name: item.name,
              text: item.label,
            },
          ],
          ts: item.ts,
          isMeta: false,
        };
        if (item.callId) calls.set(item.callId, entry);
        entries.push(entry);
        continue;
      }
      if (item.kind === 'result') {
        if (item.callId && hidden.has(item.callId)) continue;
        const call = item.callId ? calls.get(item.callId) : null;
        if (call) {
          call.blocks.push({
            type: 'tool_result',
            id: item.callId,
            name: null,
            text: item.text,
            ...(item.error ? { error: true } : {}),
          });
          call.blocks.push(...item.images);
          call.text = flatten(call.blocks);
        } else {
          const blocks = [];
          if (item.text) {
            blocks.push({
              type: 'tool_result',
              id: item.callId,
              name: null,
              text: item.text,
              ...(item.error ? { error: true } : {}),
            });
          }
          blocks.push(...item.images);
          if (blocks.length) {
            entries.push({
              uuid: `c${item.ord}`,
              role: 'assistant',
              text: flatten(blocks),
              blocks,
              ts: item.ts,
              isMeta: false,
            });
          }
        }
        continue;
      }
      if (item.kind === 'user') {
        if (!firstUser && item.text) firstUser = item.text;
        if (item.ts && (!lastUserTs || item.ts > lastUserTs)) lastUserTs = item.ts;
        entries.push({
          uuid: `c${item.ord}`,
          role: 'user',
          text: item.text,
          blocks: item.blocks,
          ts: item.ts,
          isMeta: false,
        });
        continue;
      }
      if (item.kind === 'assistant') {
        entries.push({
          uuid: `c${item.ord}`,
          role: 'assistant',
          text: item.text,
          blocks: [{ type: 'text', name: null, text: item.text }],
          ts: item.ts,
          isMeta: false,
        });
        continue;
      }
      if (item.kind === 'thinking') {
        entries.push({
          uuid: `c${item.ord}`,
          role: 'assistant',
          text: '',
          blocks: [{ type: 'thinking', name: null, text: item.text }],
          ts: item.ts,
          isMeta: false,
        });
        continue;
      }
      if (item.kind === 'compact') {
        const itemId = item.itemId ?? null;
        if (itemId) rolloutCompactIds.add(itemId);
        const startedAt = item.startedAtMs ?? null;
        const completedAt = item.completedAtMs ?? parsedMs(item.ts) ?? startedAt;
        const fixedUuid = itemId ? `compact:${itemId}` : null;
        if (item.event === 'started') {
          const pair = addCompactEntry(
            item,
            {
              compacting: true,
              startedAtMs: startedAt,
              completedAtMs: null,
              itemId,
            },
            fixedUuid,
          );
          if (itemId) compactOpen.set(itemId, pair);
          continue;
        }
        if (item.event === 'completed') {
          let pair = itemId ? compactOpen.get(itemId) : null;
          if (
            !pair &&
            pendingOuter &&
            (!pendingOuter.tsMs || !completedAt || Math.abs(completedAt - pendingOuter.tsMs) <= 10_000)
          ) {
            pair = pendingOuter.pair;
            pendingOuter = null;
          }
          if (pair) {
            const previous = pair.block.compact;
            pair.block.compact = {
              ...previous,
              compacting: false,
              startedAtMs: startedAt ?? previous.startedAtMs ?? null,
              completedAtMs: completedAt ?? previous.completedAtMs ?? null,
              itemId: itemId ?? previous.itemId ?? null,
            };
            pair.block.text = 'Conversation compacted';
            pair.entry.text = 'Conversation compacted';
            if (!previous.itemId && itemId) pair.entry.uuid = `compact:${itemId}`;
          } else {
            addCompactEntry(
              item,
              {
                compacting: false,
                startedAtMs: startedAt,
                completedAtMs: completedAt,
                itemId,
              },
              fixedUuid,
            );
          }
          if (itemId) compactOpen.delete(itemId);
          continue;
        }

        const outerMs = parsedMs(item.ts);
        if (matchingLiveOuter(outerMs)) continue;
        if (compactOpen.size) {
          const keys = [...compactOpen.keys()];
          const id = keys[keys.length - 1];
          const pair = compactOpen.get(id);
          compactOpen.delete(id);
          pair.block.compact = {
            ...pair.block.compact,
            compacting: false,
            completedAtMs: completedAt ?? pair.block.compact.completedAtMs ?? null,
          };
          pair.block.text = 'Conversation compacted';
          pair.entry.text = 'Conversation compacted';
          pendingOuter = { pair, tsMs: outerMs };
        } else {
          const pair = addCompactEntry(item, {
            compacting: false,
            startedAtMs: null,
            completedAtMs: completedAt,
            itemId: null,
          });
          pendingOuter = { pair, tsMs: outerMs };
        }
        continue;
      }
    }

    if (liveCompactMap) {
      const matched = [];
      for (const [key, compact] of liveCompactMap) {
        if (compact.itemId && rolloutCompactIds.has(compact.itemId)) {
          matched.push(key);
          continue;
        }
        const completedAtMs = compact.completedAtMs ?? null;
        const compacting = completedAtMs == null;
        const block = compactBlock({
          compacting,
          startedAtMs: compact.startedAtMs ?? null,
          completedAtMs,
          itemId: compact.itemId ?? null,
        });
        entries.push({
          uuid: compact.itemId ? `compact:${compact.itemId}` : `live-compact:${key}`,
          role: 'system',
          text: block.text,
          blocks: [block],
          ts: new Date(completedAtMs ?? compact.startedAtMs ?? Date.now()).toISOString(),
          isMeta: false,
        });
      }
      for (const key of matched) liveCompactMap.delete(key);
      if (liveCompactMap.size === 0) liveCompacts.delete(state.uuid);
    }

    const entryUuids = new Map();
    for (const entry of entries) {
      if (typeof entry.uuid !== 'string' || !/^c\d+$/.test(entry.uuid)) continue;
      const used = (entryUuids.get(entry.uuid) ?? 0) + 1;
      entryUuids.set(entry.uuid, used);
      if (used > 1) entry.uuid = `${entry.uuid}-${used}`;
    }

    const title = loadTitles().get(state.uuid);
    state.entries = entries;
    // Codex treats the checklist as per-turn state (`turn/plan/updated`
    // carries a turnId). A plan left behind by an earlier turn — or by a
    // turn that has already ended — is stale, so the phone must not keep
    // showing it as if work were still on those steps.
    const planTurnMatches = !planTurnId || !currentTurnId || planTurnId === currentTurnId;
    state.plan = plan && lastTask?.task === 'started' && planTurnMatches ? plan : null;
    state.cwd = cwd;
    state.startedAt = startedAt;
    state.lastTs = lastTs;
    state.lastUserTs = lastUserTs;
    state.lastTask = lastTask?.task ?? null;
    const liveRunning = Boolean(
      liveCompacts.get(state.uuid) &&
        [...liveCompacts.get(state.uuid).values()].some((compact) => compact.completedAtMs == null),
    );
    state.compacting = Boolean(
      liveRunning ||
        (state.lastTask === 'started' &&
          entries.some((entry) =>
            entry.blocks?.some((block) => block.type === 'compact' && block.compact?.compacting),
          )),
    );
    state.name =
      title || firstLine(firstUser, 120) || (entries.length ? 'Codex session' : 'Codex session');
    state.built = true;
    return state;
  }

  /**
   * Busy is decided from the newest record, not the file's mtime: Windows can
   * keep an open rollout's last-write time at its creation time while records
   * are still being appended. A turn that has written nothing for half an hour
   * is treated as abandoned.
   */
  function refreshState(state) {
    let newest = 0;
    for (const file of state.files.values()) {
      newest = Math.max(newest, file.mtime || 0);
      if (file.lastTs) {
        const ms = Date.parse(file.lastTs);
        if (Number.isFinite(ms)) newest = Math.max(newest, ms);
      }
    }
    state.busy =
      state.lastTask === 'started' && newest > 0 && Date.now() - newest < BUSY_STALE_MS;
    if (state.mode === 'summary') {
      const map = liveCompacts.get(state.uuid);
      const liveRunning = Boolean(
        map && [...map.values()].some((compact) => compact.completedAtMs == null),
      );
      state.compacting = Boolean(
        liveRunning || (state.lastTask === 'started' && state.summaryCompacting),
      );
    }
  }

  function normalizeThreadId(value) {
    return typeof value === 'string' ? value.toLowerCase() : '';
  }

  function ownedIsActive(entry) {
    return Boolean(entry && (entry.starting || entry.turnId));
  }

  function threadIsBusy(state) {
    return Boolean(
      state && (state.busy || state.compacting || ownedIsActive(ownedTurns.get(state.uuid))),
    );
  }

  function refreshThread(threadId, { rebuildState = false } = {}) {
    const state = states.get(threadId);
    if (state) {
      if (rebuildState && state.mode === 'full') rebuild(state);
      refreshState(state);
    }
    pendingChats.add(`codex:${threadId}`);
  }

  async function unsubscribeOwned(threadId) {
    if (typeof queueClient.unsubscribeThread !== 'function') return false;
    try {
      await queueClient.unsubscribeThread(threadId);
      return true;
    } catch {
      return false;
    }
  }

  function settleOwnedThread(threadId) {
    const entry = ownedTurns.get(threadId);
    if (!entry || !entry.completed || entry.pending > 0) return;
    entry.settleToken = (entry.settleToken ?? 0) + 1;
    const token = entry.settleToken;
    void (async () => {
      let items;
      try {
        items = await rawQueue(threadId);
      } catch (err) {
        if (err?.queueKind === 'unsupported') {
          items = [];
        } else {
          const timer = setTimeout(() => {
            const current = ownedTurns.get(threadId);
            if (current === entry && current.completed) settleOwnedThread(threadId);
          }, 2000);
          timer.unref?.();
          return;
        }
      }
      const current = ownedTurns.get(threadId);
      if (
        current !== entry ||
        entry.settleToken !== token ||
        !entry.completed ||
        entry.starting ||
        entry.turnId ||
        entry.pending > 0
      ) {
        return;
      }
      if (items.length) {
        entry.waitingQueue = true;
        return;
      }
      ownedTurns.delete(threadId);
      await unsubscribeOwned(threadId);
    })();
  }

  function handleAppNotification(message) {
    const method = typeof message?.method === 'string' ? message.method : '';
    const params =
      message?.params && typeof message.params === 'object' ? message.params : {};
    const threadId = normalizeThreadId(params.threadId ?? params.thread_id);
    if (!threadId) return;

    if (method === 'turn/started') {
      const turn = params.turn && typeof params.turn === 'object' ? params.turn : null;
      const turnId =
        (typeof turn?.id === 'string' && turn.id) ||
        (typeof params.turnId === 'string' && params.turnId) ||
        null;
      const entry = ownedTurns.get(threadId);
      if (entry) {
        if (turnId) entry.turnId = turnId;
        entry.starting = false;
        entry.completed = false;
        entry.waitingQueue = false;
        entry.settleToken = (entry.settleToken ?? 0) + 1;
      }
      refreshThread(threadId);
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn && typeof params.turn === 'object' ? params.turn : null;
      const turnId =
        (typeof turn?.id === 'string' && turn.id) ||
        (typeof params.turnId === 'string' && params.turnId) ||
        null;
      let ours = false;
      const entry = ownedTurns.get(threadId);
      if (entry && (!turnId || !entry.turnId || entry.turnId === turnId)) {
        ours = true;
        entry.turnId = null;
        entry.starting = false;
        entry.completed = true;
        entry.waitingQueue = true;
        entry.settleToken = (entry.settleToken ?? 0) + 1;
      }
      const map = liveCompacts.get(threadId);
      if (map) {
        for (const [key, compact] of map) {
          if (compact.completedAtMs != null) continue;
          if (turnId && compact.turnId && compact.turnId !== turnId) continue;
          map.delete(key);
        }
        if (map.size === 0) liveCompacts.delete(threadId);
      }
      if (states.has(threadId)) refreshThread(threadId, { rebuildState: true });
      else pendingChats.add(`codex:${threadId}`);
      if (ours) settleOwnedThread(threadId);
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item;
      if (!isContextCompaction(item)) return;
      const turnId =
        (typeof params.turnId === 'string' && params.turnId) ||
        (typeof item?.turnId === 'string' && item.turnId) ||
        null;
      const itemId = typeof item?.id === 'string' && item.id ? item.id : null;
      const startedAtMs = positiveMs(
        params.startedAtMs ?? params.started_at_ms ?? item?.startedAtMs ?? item?.started_at_ms,
      );
      const completedAtMs = positiveMs(
        params.completedAtMs ?? params.completed_at_ms ?? item?.completedAtMs ?? item?.completed_at_ms,
      );
      let map = liveCompacts.get(threadId);
      if (!map) {
        map = new Map();
        liveCompacts.set(threadId, map);
      }
      let key = itemId;
      if (!key && method === 'item/completed') {
        const matches = [...map.entries()].filter(
          ([, compact]) =>
            compact.itemId == null &&
            compact.completedAtMs == null &&
            (!turnId || !compact.turnId || compact.turnId === turnId),
        );
        if (matches.length) key = matches[matches.length - 1][0];
      }
      if (!key) {
        key = itemId ?? `item:${turnId ?? 'turn'}:${startedAtMs ?? Date.now()}:${liveKeySeq++}`;
      }
      let compact = map.get(key);
      if (!compact) {
        compact = {
          itemId,
          turnId: turnId ?? null,
          startedAtMs,
          completedAtMs: null,
        };
        map.set(key, compact);
      }
      if (turnId) compact.turnId = turnId;
      if (startedAtMs && !compact.startedAtMs) compact.startedAtMs = startedAtMs;
      if (method === 'item/completed') {
        compact.completedAtMs = completedAtMs ?? Date.now();
      }
      refreshThread(threadId, { rebuildState: true });
      return;
    }

    if (method === 'thread/closed') {
      ownedTurns.delete(threadId);
      liveCompacts.delete(threadId);
      if (states.has(threadId)) refreshThread(threadId, { rebuildState: true });
      else pendingChats.add(`codex:${threadId}`);
      return;
    }

    if (method === 'thread/queue/changed') {
      const entry = ownedTurns.get(threadId);
      if (entry?.completed) settleOwnedThread(threadId);
    }
  }

  function handleAppDisconnect() {
    ownedTurns.clear();
    liveCompacts.clear();
    for (const state of states.values()) {
      if (state.mode === 'full' && state.built) rebuild(state);
      refreshState(state);
      pendingChats.add(`codex:${state.uuid}`);
    }
  }

  function markOf(state) {
    const busy = threadIsBusy(state) ? 1 : 0;
    if (state.mode === 'summary') {
      if (!state.built) return '';
      const lastTask = state.lastTask ?? '';
      const lastTs = state.lastTs ?? '';
      const lastUserTs = state.lastUserTs ?? '';
      const compacting = state.summaryCompacting ? 1 : 0;
      return `s:${lastTask}:${lastTs}:${lastUserTs}:${state.firstUser?.length ?? 0}:${busy}:${compacting}`;
    }
    return state.entries.length
      ? `${state.entries.length}:${state.lastTs ?? ''}:${busy}:${state.compacting ? 1 : 0}`
      : '';
  }

  /** Applies a large rollout's summary fields to its thread state. */
  function applySummary(state) {
    let startedAt = null;
    let lastTs = state.lastTs ?? null;
    let lastUserTs = state.lastUserTs ?? null;
    let lastTask = state.lastTask ?? null;
    let firstUser = state.firstUser ?? null;
    let cwd = null;
    let openCompacts = false;
    for (const file of state.files.values()) {
      if (file.meta) {
        if (!cwd && file.meta.cwd) cwd = file.meta.cwd;
        const started = file.meta.timestamp ? Date.parse(file.meta.timestamp) : NaN;
        if (Number.isFinite(started) && (startedAt == null || started < startedAt)) startedAt = started;
      }
      if (file.lastTs && (!lastTs || file.lastTs > lastTs)) lastTs = file.lastTs;
      if (file.lastUserTs && (!lastUserTs || file.lastUserTs > lastUserTs)) lastUserTs = file.lastUserTs;
      if (!firstUser && file.firstUser) firstUser = file.firstUser;
      if (file.openCompacts?.size) openCompacts = true;
      const task = file.lastTask;
      if (
        task &&
        (!lastTask ||
          !task.ts ||
          !lastTask.ts ||
          task.ts > lastTask.ts ||
          (task.ts === lastTask.ts && (task.ord ?? -1) >= (lastTask.ord ?? -1)))
      ) {
        lastTask = task;
      }
    }
    const title = loadTitles().get(state.uuid);
    state.cwd = state.cwd ?? cwd;
    state.startedAt = state.startedAt ?? startedAt;
    state.lastTs = lastTs;
    state.lastUserTs = lastUserTs;
    state.lastTask = lastTask?.task ?? null;
    state.name = title || firstLine(firstUser ?? '', 120) || 'Codex session';
    state.summaryCompacting = openCompacts;
    state.built = true;
    refreshState(state);
  }

  /**
   * Summary-only look at a thread's rollouts: reads the head for metadata and
   * the tail for task/user/compaction state, never parsing the whole file.
   * Large rollouts are listed this way so the session list stays responsive.
   */
  function ensureSummary(uuid) {
    const row = scan().get(uuid);
    if (!row) return null;
    const state = stateOf(uuid);
    if (state.mode === 'full') return ensure(uuid);
    if (state.loadingFull) return state;
    state.mode = 'summary';
    let changed = !state.built;
    for (const known of [...state.files.keys()]) {
      if (!row.files.some((file) => file.path === known)) {
        state.files.delete(known);
        changed = true;
      }
    }
    for (const file of row.files) {
      let summary = state.files.get(file.path);
      if (!summary || !summary.summary) {
        try {
          const stat = fs.statSync(file.path);
          summary = initSummaryFile(file.path, stat);
        } catch {
          continue;
        }
        state.files.set(file.path, summary);
        changed = true;
      } else if (readSummaryDelta(summary)) {
        changed = true;
      }
    }
    if (changed) applySummary(state);
    return state;
  }

  /** Brings one thread's files up to date, fully parsing its rollouts. */
  function ensure(uuid) {
    const row = scan().get(uuid);
    if (!row) return null;
    const state = stateOf(uuid);
    const wasSummary = state.mode === 'summary';
    state.mode = 'full';
    let changed = !state.built || wasSummary;
    if (wasSummary) {
      // Summary files carry no transcript items: start the full read fresh.
      state.files = new Map();
    }
    for (const known of [...state.files.keys()]) {
      if (!row.files.some((file) => file.path === known)) {
        state.files.delete(known);
        changed = true;
      }
    }
    for (const file of row.files) {
      let tail = state.files.get(file.path);
      if (!tail) {
        tail = emptyFile(file.path);
        state.files.set(file.path, tail);
        changed = true;
      }
      if (readTail(tail)) changed = true;
    }
    if (changed) {
      rebuild(state);
      refreshState(state);
    }
    return state;
  }

  async function readFullFileAsync(file) {
    const fd = await fs.promises.open(file.path, 'r');
    try {
      const stat = await fd.stat();
      file.size = 0;
      file.offset = 0;
      file.carry = Buffer.alloc(0);
      file.mtime = stat.mtimeMs;
      let pos = 0;
      let carry = Buffer.alloc(0);
      while (pos < stat.size) {
        const want = Math.min(FULL_PARSE_CHUNK_BYTES, stat.size - pos);
        const buffer = Buffer.allocUnsafe(want);
        const { bytesRead } = await fd.read(buffer, 0, want, pos);
        if (!bytesRead) break;
        const baseOffset = pos - carry.length;
        const fresh = buffer.subarray(0, bytesRead);
        const data = carry.length ? Buffer.concat([carry, fresh]) : fresh;
        let start = 0;
        while (true) {
          const nl = data.indexOf(0x0a, start);
          if (nl < 0) break;
          parseLine(
            file,
            data.subarray(start, nl).toString('utf8'),
            baseOffset + start,
            file.meta?.cwd ?? null,
          );
          start = nl + 1;
        }
        carry = Buffer.from(data.subarray(start));
        pos += bytesRead;
        file.offset = pos;
        file.size = pos;
        // Yield between chunks so health checks, the session list and chat
        // streams stay answerable while a long transcript is first parsed.
        // setImmediate is cheap (unlike setTimeout(0), which costs a Windows
        // timer tick per chunk) and still lets sockets and due timers run.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (carry.length) {
        parseLine(file, carry.toString('utf8'), pos - carry.length, file.meta?.cwd ?? null);
      }
      file.size = stat.size;
      file.offset = stat.size;
      file.carry = Buffer.alloc(0);
    } finally {
      await fd.close();
    }
  }

  /**
   * Full parse of one thread's rollouts, chunked and yielding to the event
   * loop. Opening a large chat or loading one of its images goes through here
   * so it cannot freeze the watcher or the phone's health checks.
   */
  function ensureFullAsync(uuid) {
    const row = scan().get(uuid);
    if (!row) return Promise.resolve(null);
    const state = stateOf(uuid);
    if (state.mode === 'full') return Promise.resolve(ensure(uuid));
    if (state.loadingFull) return state.loadingFull;
    state.loadingFull = (async () => {
      try {
        const files = new Map();
        for (const file of row.files) {
          const tail = emptyFile(file.path);
          await readFullFileAsync(tail);
          files.set(file.path, tail);
        }
        // Only now replace the summary view with the full parse: while chunks
        // are being read the list keeps using the summary untouched.
        state.files = files;
        state.mode = 'full';
        state.loadingFull = null;
        rebuild(state);
        refreshState(state);
        return state;
      } finally {
        state.loadingFull = null;
      }
    })();
    return state.loadingFull;
  }

  function publicSession(state) {
    return {
      sessionId: `codex:${state.uuid}`,
      pid: null,
      name: state.name,
      cwd: state.cwd,
      status: threadIsBusy(state) ? 'busy' : 'idle',
      kind: 'codex',
      entrypoint: 'codex',
      startedAt: state.startedAt,
      hostSessionId: null,
      hasInbox: false,
      inbound: null,
      compacting: Boolean(state.compacting),
    };
  }

  async function listSessions() {
    if (!sessionsRoot) return [];
    const found = scan();
    if (!found.size) return [];
    const recent = [...found.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SESSIONS);
    const list = [];
    for (const row of recent) {
      const state = sessionStateFor(row.uuid);
      if (!state) continue;
      // The watcher reads this list every second; a thread whose rollout
      // grew is what the phone's chat event is for. The first look only
      // seeds the mark.
      const mark = markOf(state);
      if (state.mark !== undefined && state.mark !== mark) pendingChats.add(`codex:${state.uuid}`);
      state.mark = mark;
      list.push(publicSession(state));
    }
    list.sort((a, b) => {
      const left = states.get(a.sessionId.slice('codex:'.length));
      const right = states.get(b.sessionId.slice('codex:'.length));
      const rightKey = right?.lastUserTs ?? right?.lastTs ?? '';
      const leftKey = left?.lastUserTs ?? left?.lastTs ?? '';
      return String(rightKey).localeCompare(String(leftKey));
    });
    // Threads end; their parsed state would otherwise live for the life of
    // the process.
    if (states.size > MAX_STATES) {
      const keep = new Set([
        ...list.map((session) => session.sessionId.slice('codex:'.length)),
        ...pinned,
      ]);
      const drop = (wantMode) => {
        for (const [uuid, state] of states) {
          if (states.size <= MAX_STATES) return;
          if (keep.has(uuid) || state.mode !== wantMode) continue;
          states.delete(uuid);
        }
      };
      // Cheap summary entries go first; full parses are only dropped when
      // there are more of them than the session list can even show.
      drop('summary');
      const fullCount = [...states.values()].filter((state) => state.mode === 'full').length;
      if (fullCount > MAX_SESSIONS) drop('full');
    }
    return list;
  }

  /**
   * The list path's state for a thread: full parse for small rollouts (the
   * established behavior) and a summary for large ones, so a thread with
   * hundreds of megabytes of history cannot block the event loop.
   */
  function sessionStateFor(uuid) {
    const row = scan().get(uuid);
    if (!row) return null;
    const state = stateOf(uuid);
    if (state.mode === 'full') return ensure(uuid);
    if (state.loadingFull) {
      // A full parse is already being read chunked on a request path; the
      // list keeps the summary it already has.
      if (state.built) return state;
      return ensureSummary(uuid);
    }
    let large = false;
    for (const file of row.files) {
      try {
        if (fs.statSync(file.path).size >= summaryThreshold) {
          large = true;
          break;
        }
      } catch {
        /* missing file is handled by scan on the next look */
      }
    }
    return large ? ensureSummary(uuid) : ensure(uuid);
  }

  function drainChats() {
    const out = [...pendingChats];
    pendingChats.clear();
    return out;
  }

  function getSession(uuid) {
    if (!sessionsRoot) return null;
    const state = sessionStateFor(String(uuid ?? '').toLowerCase());
    return state ? publicSession(state) : null;
  }

  /**
   * Public session for a request that is about to read the transcript or an
   * image. A thread the list summarized is fully parsed (chunked, yielding to
   * the event loop) so its transcript entries exist.
   */
  async function loadSession(uuid) {
    if (!sessionsRoot) return null;
    const id = String(uuid ?? '').toLowerCase();
    pin(id);
    let state = sessionStateFor(id);
    if (!state) return null;
    if (state.mode === 'summary') state = await ensureFullAsync(id);
    return state ? publicSession(state) : null;
  }

  async function transcript(uuid, { offset = 0, limit = 300, before = 0 } = {}) {
    const id = String(uuid ?? '').toLowerCase();
    pin(id);
    let state = sessionStateFor(id);
    if (!state) throw httpError(404, 'no such Codex thread');
    if (state.mode === 'summary') state = await ensureFullAsync(id);
    if (!state) throw httpError(404, 'no such Codex thread');
    const entries = state.entries;
    const total = entries.length;
    const cap = Math.max(1, Math.min(Number(limit) || 300, 1000));
    if (Number.isFinite(before) && before > 0) {
      const end = Math.min(Math.trunc(before), total);
      const start = Math.max(0, end - cap);
      return {
        entries: entries.slice(start, end),
        nextOffset: total,
        beforeOffset: start,
        size: total,
        plan: state.plan,
        inbound: null,
      };
    }
    if (Number.isFinite(offset) && offset < 0) {
      const start = Math.max(0, total - cap);
      return {
        entries: entries.slice(start),
        nextOffset: total,
        beforeOffset: start > 0 ? start : 0,
        size: total,
        more: false,
        plan: state.plan,
        inbound: null,
      };
    }
    const from = Math.max(0, Math.min(Math.trunc(offset) || 0, total));
    const page = entries.slice(from, from + cap);
    const nextOffset = from + page.length;
    if (nextOffset >= total) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.blocks?.some((block) => block.type === 'compact')) {
          if (!page.includes(entry)) page.push(entry);
          break;
        }
      }
    }
    return {
      entries: page,
      nextOffset,
      beforeOffset: -1,
      size: total,
      more: nextOffset < total,
      plan: state.plan,
      inbound: null,
    };
  }

  /** One inline image, by the ref a transcript block carried. */
  async function image(uuid, ref) {
    const match = /^(\d+)\.(\d+)$/.exec(String(ref ?? ''));
    if (!match) throw httpError(400, 'invalid image ref');
    const id = String(uuid ?? '').toLowerCase();
    pin(id);
    let state = sessionStateFor(id);
    if (!state) throw httpError(404, 'no such Codex thread');
    if (state.mode === 'summary') state = await ensureFullAsync(id);
    if (!state) throw httpError(404, 'no such Codex thread');
    for (const file of state.files.values()) {
      const location = file.loc.get(ref);
      if (!location) continue;
      let record;
      try {
        record = JSON.parse(readLineAt(file.path, location.offset));
      } catch {
        continue;
      }
      if (String(record?.ordinal) !== match[1]) continue;
      const content = location.src === 'output' ? record.payload?.output : record.payload?.content;
      const part = Array.isArray(content) ? content[Number(match[2])] : null;
      const dataUri = typeof part?.image_url === 'string' ? part.image_url : '';
      const found = IMAGE_DATA_URI.exec(dataUri);
      if (!found) throw httpError(415, 'this image cannot be shown');
      const data = found[2].replace(/\s+/g, '');
      if (Math.ceil((data.length * 3) / 4) > MAX_IMAGE_BYTES + 16) {
        throw httpError(413, 'image is larger than 8 MB');
      }
      return { mime: mimeOf(found[1]), data };
    }
    throw httpError(404, 'image not found');
  }

  function queueHttpError(err, action) {
    const kind = err?.queueKind;
    if (kind === 'unsupported') {
      return httpError(501, 'This Codex version does not support queue controls');
    }
    if (kind === 'unavailable') return httpError(503, CODEX_MISSING_MESSAGE);
    if (kind === 'uncertain') {
      return httpError(
        502,
        'Codex did not answer in time — the message may already be queued; check the chat before sending it again',
      );
    }
    const detail = String(err?.message ?? err ?? 'unknown error')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    return httpError(502, `Codex could not ${action}: ${detail || 'unknown error'}`);
  }

  async function rawQueue(uuid) {
    const data = [];
    let cursor = null;
    for (let page = 0; page < 10; page += 1) {
      const result = await queueClient.list(uuid, { cursor, limit: 100 });
      const chunk = Array.isArray(result?.data) ? result.data : [];
      data.push(...chunk);
      const next =
        typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (!next || chunk.length === 0) break;
      cursor = next;
    }
    return data;
  }

  async function queueSnapshot(uuid) {
    const raw = await rawQueue(uuid);
    return raw.map(queuedMessage).filter((item) => item.id);
  }

  async function listQueue(uuid) {
    const state = ensure(String(uuid ?? '').toLowerCase());
    if (!state) throw httpError(404, 'no such Codex thread');
    try {
      return { supported: true, items: await queueSnapshot(state.uuid) };
    } catch (err) {
      if (err?.queueKind === 'unsupported') return { supported: false, items: [] };
      throw queueHttpError(err, 'list the queue');
    }
  }

  async function updateQueued(uuid, queuedSubmissionId, text) {
    const message = String(text ?? '').trim();
    if (!message) throw httpError(400, 'text is required');
    const id = String(queuedSubmissionId ?? '').trim();
    if (!id) throw httpError(400, 'queuedSubmissionId is required');
    const state = ensure(String(uuid ?? '').toLowerCase());
    if (!state) throw httpError(404, 'no such Codex thread');
    try {
      const raw = await rawQueue(state.uuid);
      const existing = raw.find((item) => item?.id === id);
      if (!existing) throw httpError(404, 'this queued message is no longer waiting');
      // Replace only the text input; attached images and other input parts
      // survive an edit exactly as they were queued.
      const extras = Array.isArray(existing.input)
        ? existing.input.filter(
            (part) => part && typeof part === 'object' && part.type !== 'text',
          )
        : [];
      const input = [{ type: 'text', text: message, text_elements: [] }, ...extras];
      await queueClient.update(state.uuid, id, input);
      return { supported: true, items: await queueSnapshot(state.uuid) };
    } catch (err) {
      if (err?.statusCode) throw err;
      throw queueHttpError(err, 'update the queued message');
    }
  }

  async function deleteQueued(uuid, queuedSubmissionId) {
    const id = String(queuedSubmissionId ?? '').trim();
    if (!id) throw httpError(400, 'queuedSubmissionId is required');
    const state = ensure(String(uuid ?? '').toLowerCase());
    if (!state) throw httpError(404, 'no such Codex thread');
    try {
      const result = await queueClient.delete(state.uuid, id);
      if (result && result.deleted === false) {
        throw httpError(404, 'this queued message is no longer waiting');
      }
      return { supported: true, items: await queueSnapshot(state.uuid) };
    } catch (err) {
      if (err?.statusCode) throw err;
      throw queueHttpError(err, 'delete the queued message');
    }
  }

  async function addQueued(state, message, { waitForStart = false } = {}) {
    try {
      const response = await queueClient.add(state.uuid, message);
      const added = queuedMessage(response?.queuedSubmission);
      let items = null;
      try {
        items = await queueSnapshot(state.uuid);
      } catch {
        items = null;
      }
      if (!items) {
        return {
          delivery: 'queued',
          queue: added.id ? [added] : [],
          queueSupported: true,
        };
      }
      let waiting = !added.id || items.some((item) => item.id === added.id);
      if (!waiting) {
        return {
          delivery: 'direct',
          resumed: false,
          queue: items,
          queueSupported: true,
        };
      }
      // The desktop app drains an idle thread's queue almost immediately.
      // Wait briefly so an idle send that started right away is reported as
      // delivered instead of flashing a stale "Queued" bubble.
      if (waitForStart && added.id) {
        const deadline = Date.now() + queueStartWaitMs;
        while (waiting && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, QUEUE_START_POLL_MS));
          try {
            items = await queueSnapshot(state.uuid);
          } catch {
            break;
          }
          waiting = items.some((item) => item.id === added.id);
        }
      }
      return {
        delivery: waiting ? 'queued' : 'direct',
        ...(waiting ? {} : { resumed: false }),
        queue: items,
        queueSupported: true,
      };
    } catch (err) {
      const kind = err?.queueKind;
      if (kind === 'unsupported' || kind === 'unavailable') {
        await queueMessage(state, message);
        let listed = null;
        if (kind === 'unsupported') {
          try {
            listed = await listQueue(state.uuid);
          } catch {
            listed = null;
          }
        }
        return {
          delivery: 'queued',
          queue: listed?.items ?? null,
          queueSupported: listed?.supported ?? false,
        };
      }
      if (kind === 'uncertain') {
        throw queueHttpError(err, 'accept the message');
      }
      throw queueHttpError(err, 'accept the message');
    }
  }

  /**
   * Hands a prompt to a thread that is already loaded in Codex. `codex queue`
   * resolves the thread's own model and sandbox settings, so nothing here has
   * to guess them.
   */
  function queueWith(binary, state, message) {
    return new Promise((resolve, reject) => {
      try {
        run(
          binary,
          ['queue', '--thread', state.uuid, '--message', message],
          {
            windowsHide: true,
            timeout: 15_000,
            env: { ...process.env, ...(root ? { CODEX_HOME: root } : {}) },
          },
          (err, stdout, stderr) => {
            if (!err) {
              resolve('ok');
              return;
            }
            if (isSpawnUnavailable(err)) {
              resolve('missing');
              return;
            }
            const detail = String(stderr || err.message || '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 240);
            if (err.killed) {
              // Killing the CLI after the timeout does not prove the queue
              // submission was rejected: it may have landed and the process
              // simply kept a pipe open. Never retry on our own — a duplicate
              // queued prompt is worse than an uncertain error.
              reject(
                httpError(
                  502,
                  'Codex did not answer in time — the message may already be queued; check the chat before sending it again',
                ),
              );
              return;
            }
            reject(httpError(502, `codex did not accept the message: ${detail || 'unknown error'}`));
          },
        );
      } catch (err) {
        if (isSpawnUnavailable(err)) {
          resolve('missing');
          return;
        }
        reject(httpError(502, `codex did not accept the message: ${err?.message ?? err}`));
      }
    });
  }

  async function queueMessage(state, message) {
    const tried = new Set();
    let binary = codexBinary.resolve();
    while (binary) {
      tried.add(binary);
      const outcome = await queueWith(binary, state, message);
      if (outcome === 'ok') {
        codexBinary.remember(binary);
        return;
      }
      binary = codexBinary.next(tried);
    }
    throw httpError(503, CODEX_MISSING_MESSAGE);
  }

  /**
   * Resumes an idle thread headlessly. `codex exec resume` persists the same
   * rollout the desktop reads, so a thread started from the phone keeps
   * working even when no Codex window has it open.
   */
  async function resumeWith(binary, state, message) {
    let child;
    try {
      child = spawnCodex(
        binary,
        ['exec', 'resume', state.uuid, '--skip-git-repo-check', '--json', '-'],
        {
          cwd: typeof state.cwd === 'string' && state.cwd ? state.cwd : undefined,
          env: { ...process.env, ...(root ? { CODEX_HOME: root } : {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: true,
        },
      );
    } catch (err) {
      if (isSpawnUnavailable(err)) return 'missing';
      throw httpError(502, `codex did not resume the thread: ${err?.message ?? err}`);
    }

    let stderr = '';
    let stdout = '';
    let started = false;
    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let spawnError = null;
    let wake = null;
    running.set(state.uuid, child);

    const wakeEarly = (value) => {
      if (!wake) return;
      const finish = wake;
      wake = null;
      finish(value);
    };

    child.stderr?.on?.('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-2048);
    });
    child.stdout?.on?.('data', (chunk) => {
      stdout = (stdout + chunk.toString()).slice(-4096);
      if (!started && stdout.trim()) {
        started = true;
        wakeEarly({ started: true });
      }
    });
    child.on?.('error', (err) => {
      spawnError = err;
      if (running.get(state.uuid) === child) running.delete(state.uuid);
      wakeEarly({ error: err });
    });
    child.on?.('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (running.get(state.uuid) === child) running.delete(state.uuid);
      wakeEarly({ code, signal });
    });
    child.stdin?.on?.('error', () => {
      // An immediate exit is reported through the exit/error race below.
    });
    child.stdin?.end?.(`${message}\n`);
    child.unref?.();

    const early = await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      wake = finish;
      timer = setTimeout(() => finish(null), RESUME_START_TIMEOUT_MS);
      if (spawnError) finish({ error: spawnError });
      else if (exited) finish({ code: exitCode, signal: exitSignal });
      else if (started) finish({ started: true });
    });

    if (isSpawnUnavailable(early?.error)) return 'missing';
    if (early?.error) {
      throw httpError(502, `codex did not resume the thread: ${early.error.message ?? early.error}`);
    }
    if (early?.started) {
      return { delivery: 'direct', resumed: true };
    }
    if (early && early.code !== 0) {
      const detail = stderr.replace(/\s+/g, ' ').trim();
      if (LOCK_CONFLICT.test(detail)) {
        const queued = await addQueued(state, message, { waitForStart: true });
        return { ...queued, resumed: false };
      }
      throw httpError(
        502,
        `codex did not resume the thread: ${detail || 'unknown error'}`,
      );
    }
    if (early) {
      return { delivery: 'direct', resumed: true };
    }

    // No first event yet: the turn is still starting. If it later turns out
    // to be blocked by the desktop app's writer lock, queue the prompt after
    // the fact rather than losing it.
    if (!exited) {
      child.once?.('exit', (code) => {
        if (started || code === 0) return;
        const detail = stderr.replace(/\s+/g, ' ').trim();
        if (!LOCK_CONFLICT.test(detail)) return;
        addQueued(state, message, { waitForStart: true })
          .then(() => {
            state.mark = 'sent';
          })
          .catch((err) => {
            log.error?.(`[bridge] codex queue fallback failed: ${err?.message ?? err}`);
          });
      });
    }
    return { delivery: 'direct', resumed: true };
  }

  async function resumeMessage(state, message) {
    if (running.has(state.uuid)) {
      throw httpError(409, 'Codex is still working on the previous message');
    }
    const tried = new Set();
    let binary = codexBinary.resolve();
    while (binary) {
      tried.add(binary);
      const outcome = await resumeWith(binary, state, message);
      if (outcome !== 'missing') {
        if (outcome && typeof outcome === 'object') codexBinary.remember(binary);
        return outcome;
      }
      binary = codexBinary.next(tried);
    }
    throw httpError(503, CODEX_MISSING_MESSAGE);
  }

  async function startOwnedTurn(state, message) {
    if (
      typeof queueClient.resumeThread !== 'function' ||
      typeof queueClient.startTurn !== 'function'
    ) {
      return null;
    }
    try {
      await queueClient.resumeThread(state.uuid, { excludeTurns: true });
    } catch (err) {
      const kind = err?.queueKind;
      if (kind === 'unsupported' || kind === 'unavailable') return null;
      const detail = String(err?.message ?? err ?? '');
      if (LOCK_CONFLICT.test(detail)) {
        const queued = await addQueued(state, message, { waitForStart: true });
        return { ...queued, resumed: false };
      }
      throw queueHttpError(err, 'resume the thread');
    }
    const owned = {
      turnId: null,
      starting: true,
      completed: false,
      waitingQueue: false,
      pending: 0,
      settleToken: 0,
    };
    ownedTurns.set(state.uuid, owned);
    try {
      const response = await queueClient.startTurn(state.uuid, message);
      const turnId = response?.turn?.id ?? response?.turnId ?? response?.id ?? null;
      if (ownedTurns.get(state.uuid) === owned && owned.starting) {
        if (typeof turnId === 'string' && turnId) owned.turnId = turnId;
        owned.starting = false;
      }
      refreshThread(state.uuid);
      return { delivery: 'direct', resumed: true };
    } catch (err) {
      const kind = err?.queueKind;
      if (ownedTurns.get(state.uuid) === owned) ownedTurns.delete(state.uuid);
      await unsubscribeOwned(state.uuid);
      if (kind === 'unsupported' || kind === 'unavailable') return null;
      if (kind === 'uncertain') {
        throw httpError(
          502,
          'Codex did not confirm the turn start — the turn may already be running; check the chat before sending it again',
        );
      }
      throw queueHttpError(err, 'start the turn');
    }
  }

  async function steerOwned(state, message) {
    const owned = ownedTurns.get(state.uuid);
    if (!owned || !owned.turnId || typeof queueClient.steerTurn !== 'function') return null;
    try {
      await queueClient.steerTurn(state.uuid, owned.turnId, message);
      refreshThread(state.uuid);
      return { delivery: 'steered' };
    } catch (err) {
      if (err?.queueKind === 'uncertain') {
        throw httpError(
          502,
          'Codex did not confirm the steer — the message may already be in the running turn; check the chat before sending it again',
        );
      }
      return null;
    }
  }

  async function send(uuid, text) {
    const message = String(text ?? '').trim();
    if (!message) throw httpError(400, 'text is required');
    const state = ensure(String(uuid ?? '').toLowerCase());
    if (!state) throw httpError(404, 'no such Codex thread');
    // A headless `codex exec resume` started here has no app-server watching
    // the queue, so a follow-up parked behind it would sit until some other
    // process loads the thread. Refuse the second prompt instead of losing it
    // to a queue nothing is draining.
    if (running.has(state.uuid)) {
      throw httpError(409, 'Codex is still working on the previous message');
    }
    let result = await steerOwned(state, message);
    if (!result) {
      const owned = ownedTurns.get(state.uuid);
      if (state.busy || owned) {
        if (owned) owned.pending = (owned.pending ?? 0) + 1;
        try {
          result = await addQueued(state, message);
        } finally {
          if (owned) {
            owned.pending = Math.max(0, (owned.pending ?? 1) - 1);
            if (ownedTurns.get(state.uuid) === owned && owned.completed) {
              settleOwnedThread(state.uuid);
            }
          }
        }
      } else {
        const started = await startOwnedTurn(state, message);
        result = started ?? (await resumeMessage(state, message));
      }
    }
    if (result && result.delivery === 'queued' && !Array.isArray(result.queue)) {
      try {
        const listed = await listQueue(state.uuid);
        result = { ...result, queue: listed.items, queueSupported: listed.supported };
      } catch {
        /* queue controls are optional; the delivery outcome still stands */
      }
    }
    // The queued message lands in the rollout a moment later; this makes the
    // watcher announce the chat on its next look even if it is still busy.
    state.mark = 'sent';
    return result;
  }

  async function stop(uuid) {
    const state = ensure(String(uuid ?? '').toLowerCase());
    if (!state) throw httpError(404, 'no such Codex thread');
    const owned = ownedTurns.get(state.uuid);
    if (owned?.turnId) {
      if (typeof queueClient.interruptTurn !== 'function') {
        throw httpError(
          501,
          'This Codex version cannot stop bridge-owned turns through the app server',
        );
      }
      try {
        await queueClient.interruptTurn(state.uuid, owned.turnId);
      } catch (err) {
        if (err?.queueKind === 'unsupported') {
          throw httpError(
            501,
            'This Codex version cannot stop bridge-owned turns through the app server',
          );
        }
        if (err?.queueKind === 'uncertain') {
          throw httpError(
            502,
            'Codex did not confirm the stop — the turn may still be running; check the chat before trying again',
          );
        }
        throw queueHttpError(err, 'stop the turn');
      }
      if (ownedTurns.get(state.uuid) === owned) ownedTurns.delete(state.uuid);
      const map = liveCompacts.get(state.uuid);
      if (map) {
        for (const [key, compact] of map) {
          if (compact.completedAtMs == null) map.delete(key);
        }
        if (map.size === 0) liveCompacts.delete(state.uuid);
      }
      refreshThread(state.uuid, { rebuildState: true });
      void unsubscribeOwned(state.uuid);
      return { ok: true, interrupted: true };
    }
    if (owned?.starting) {
      throw httpError(409, 'The Codex turn is still starting; try stopping again in a moment');
    }
    if (running.has(state.uuid)) {
      throw httpError(
        409,
        'This Codex turn was started by codex exec resume; the bridge cannot stop it through the official app-server interface',
      );
    }
    if (state.busy) {
      throw httpError(
        409,
        owned
          ? 'Codex is between turns; there is no running bridge-owned turn to stop'
          : 'This Codex turn is owned by Codex Desktop; stop it from the desktop app',
      );
    }
    return { ok: true, interrupted: false };
  }

  async function ping() {
    return Boolean(sessionsRoot && fs.existsSync(sessionsRoot));
  }

  function close() {
    queueClient.close?.();
  }

  return {
    listSessions,
    getSession,
    loadSession,
    drainChats,
    transcript,
    image,
    listQueue,
    updateQueued,
    deleteQueued,
    send,
    stop,
    ping,
    close,
  };
}
