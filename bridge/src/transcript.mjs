import fs from 'node:fs';
import path from 'node:path';

const MAX_TEXT = 6000;

/**
 * Claude stores transcripts under
 *   <claude>/projects/<cwd-slug>/<sessionId>.jsonl
 * where the slug replaces every non-alphanumeric character of cwd with '-'
 * (e.g. C:\Users\me\proj -> C--Users-me-proj). If that misses (slug rules are
 * internal), fall back to scanning for the session's file.
 */
export function transcriptPathFor(claudeDir, session) {
  const projects = path.join(claudeDir, 'projects');
  const slug = String(session.cwd ?? '').replace(/[^A-Za-z0-9]/g, '-');
  const direct = path.join(projects, slug, `${session.sessionId}.jsonl`);
  if (slug && fs.existsSync(direct)) return direct;
  try {
    for (const d of fs.readdirSync(projects)) {
      const candidate = path.join(projects, d, `${session.sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    /* no projects dir */
  }
  return null;
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('');
}

function toolSummary(input) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt']) {
    const value = input[key];
    if (typeof value === 'string' && value) return value.slice(0, 300);
  }
  try {
    return JSON.stringify(input).slice(0, 300);
  } catch {
    return '';
  }
}

/** Turn a message's content into typed blocks the app can render like the Code tab. */
function blocksOf(content) {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', name: null, text: content.slice(0, MAX_TEXT) }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && block.text) {
      blocks.push({ type: 'text', name: null, text: block.text.slice(0, MAX_TEXT) });
    } else if (block.type === 'tool_use') {
      blocks.push({
        type: 'tool_use',
        name: block.name ?? 'tool',
        text: toolSummary(block.input),
      });
    } else if (block.type === 'tool_result') {
      blocks.push({ type: 'tool_result', name: null, text: resultText(block.content).slice(0, MAX_TEXT) });
    } else if (block.type === 'image') {
      blocks.push({ type: 'text', name: null, text: '[image]' });
    }
  }
  return blocks;
}

function compact(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.type !== 'user' && o.type !== 'assistant' && o.type !== 'system') return null;
  if (o.isMeta && o.type === 'system') return null;
  const blocks = blocksOf(o.message?.content);
  const text = blocks
    .map((b) => (b.type === 'text' ? b.text : b.type === 'tool_use' ? `[tool: ${b.name}]` : `[result] ${b.text}`))
    .join('\n')
    .slice(0, MAX_TEXT);
  if (!text) return null;
  return {
    uuid: o.uuid ?? null,
    type: o.type,
    role: o.type === 'assistant' ? 'assistant' : o.type === 'user' ? 'user' : 'system',
    text,
    blocks,
    ts: o.timestamp ?? null,
    isMeta: Boolean(o.isMeta),
  };
}

/**
 * Read the newest `limit` entries by scanning backwards from the end of the
 * file. `nextOffset` is the file size, so the next call can use readFrom() to
 * pick up only what was appended since. Used when a client opens a long
 * transcript and wants the current conversation, not its first page.
 */
export function readTail(file, limit = 200, maxBytes = 8 * 1024 * 1024) {
  const stat = fs.statSync(file);
  const size = stat.size;
  if (size <= 0) return { entries: [], nextOffset: 0, size };

  const chunk = 256 * 1024;
  let start = Math.max(0, size - chunk);
  let buf = null;
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const len = size - start;
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      const newlines = buf.toString('utf8').split('\n').length - 1;
      if (start === 0 || newlines > limit || size - start >= maxBytes) break;
      start = Math.max(0, start - chunk * 2);
    }
  } finally {
    fs.closeSync(fd);
  }

  let text = buf.toString('utf8');
  if (start > 0) {
    const firstNl = text.indexOf('\n');
    text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
  }
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const entries = [];
  for (const line of lines.slice(-limit)) {
    if (!line.trim()) continue;
    try {
      const e = compact(JSON.parse(line));
      if (e) entries.push(e);
    } catch {
      /* skip malformed line */
    }
  }
  return { entries, nextOffset: size, size };
}

/**
 * Incremental read. Returns entries from `offset` and `nextOffset` pointing at
 * the first byte of the next unread line (a trailing partial line is left for
 * the next call). `size` lets clients detect truncation/reset.
 */
export function readFrom(file, offset = 0) {
  const stat = fs.statSync(file);
  let start = offset;
  if (start < 0 || start > stat.size) start = 0;
  const len = stat.size - start;
  if (len <= 0) return { entries: [], nextOffset: start, size: stat.size };

  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = buf.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return { entries: [], nextOffset: start, size: stat.size };

  const complete = text.slice(0, lastNl);
  const consumed = Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');

  const entries = [];
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = compact(JSON.parse(line));
      if (e) entries.push(e);
    } catch {
      /* skip malformed line */
    }
  }
  return { entries, nextOffset: start + consumed, size: stat.size };
}
