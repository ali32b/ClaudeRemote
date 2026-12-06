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

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && block.text) parts.push(block.text);
    else if (block.type === 'tool_use') parts.push(`[tool: ${block.name ?? 'unknown'}]`);
    else if (block.type === 'tool_result') {
      const c = block.content;
      const s = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : '';
      parts.push(`[result] ${s.slice(0, 400)}`);
    } else if (block.type === 'image') parts.push('[image]');
  }
  return parts.join('\n');
}

function compact(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.type !== 'user' && o.type !== 'assistant' && o.type !== 'system') return null;
  if (o.isMeta && o.type === 'system') return null;
  const text = textOf(o.message?.content).slice(0, MAX_TEXT);
  if (!text) return null;
  return {
    uuid: o.uuid ?? null,
    type: o.type,
    role: o.type === 'assistant' ? 'assistant' : o.type === 'user' ? 'user' : 'system',
    text,
    ts: o.timestamp ?? null,
    isMeta: Boolean(o.isMeta),
  };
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
