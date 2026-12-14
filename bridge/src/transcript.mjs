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
  return content
    .map((x) =>
      typeof x === 'string'
        ? x
        : x && x.type === 'image'
          // A screenshot result has no text; say so instead of showing a
          // silently empty step on the phone.
          ? '[image]'
          : (x?.text ?? ''),
    )
    .join('');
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

/**
 * What a step row says, the way the Code tab words it: a search shows its
 * pattern, a read its line range, a fetch its host. The app turns this into
 * "Searched X · 9 matches in 2 files" and similar once the result is in.
 */
function toolLabel(name, input) {
  if (!input || typeof input !== 'object') return toolSummary(input);
  const str = (key) => (typeof input[key] === 'string' ? input[key] : '');
  if (name === 'Grep' || name === 'Glob') {
    const pattern = str('pattern') || str('query');
    if (pattern) return pattern.slice(0, 120);
  }
  if (name === 'Read') {
    const file = str('file_path') || str('path');
    const from = Number(input.offset);
    const limit = Number(input.limit);
    if (file && from > 0 && limit > 0) {
      return `${file} (${from}–${from + limit - 1})`.slice(0, 200);
    }
    if (file) return file.slice(0, 200);
  }
  if (name === 'WebFetch' || name === 'WebSearch') {
    const url = str('url');
    if (url) {
      try {
        return new URL(url).host.slice(0, 120);
      } catch {
        return url.slice(0, 120);
      }
    }
    const query = str('query');
    if (query) return query.slice(0, 120);
  }
  return toolSummary(input);
}

const PLAN_STATUS = new Set(['pending', 'in_progress', 'completed']);

/**
 * The Code tab shows a live task list. The engine records it as a tool call —
 * mcp__ccd_turn__update_plan (the Code tab's plan) or TodoWrite (Claude Code's
 * todos) — so lift the items out of the input and let the app render them as a
 * checklist instead of an opaque tool card.
 */
export function planOf(name, input) {
  if (!input || typeof input !== 'object') return null;
  let raw = null;
  if (name === 'mcp__ccd_turn__update_plan' && Array.isArray(input.items)) {
    raw = input.items;
  } else if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    raw = input.todos;
  }
  if (!raw) return null;
  const items = raw
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      content: String(item.content ?? item.activeForm ?? '').trim().slice(0, 300),
      status: PLAN_STATUS.has(item.status) ? item.status : 'pending',
    }))
    .filter((item) => item.content)
    .slice(0, 40);
  if (!items.length) return null;
  return {
    items,
    scope: typeof input.scope === 'string' ? input.scope.slice(0, 40) : null,
  };
}

/**
 * update_plan can also carry only an adjustment — { advance: true } or
 * { done: [2], start: 4 } — instead of the whole list. The Code tab applies
 * it to the checklist it already shows; lift it the same way so the bridge
 * can do that too.
 */
export function planDeltaOf(name, input) {
  if (name !== 'mcp__ccd_turn__update_plan' || !input || typeof input !== 'object') return null;
  if (Array.isArray(input.items)) return null;
  if (input.advance === true) return { advance: true, done: [], start: null };
  const done = Array.isArray(input.done)
    ? input.done.filter((n) => Number.isInteger(n) && n > 0).slice(0, 40)
    : [];
  const start = Number.isInteger(input.start) && input.start > 0 ? input.start : null;
  if (!done.length && start == null) return null;
  return { advance: false, done, start };
}

/**
 * Apply one adjustment to a cached checklist. index numbers in the tool call
 * are 1-based; advance checks off the running item and starts the next one.
 */
export function applyPlanDelta(plan, delta) {
  if (!plan || !Array.isArray(plan.items) || !delta) return null;
  const items = plan.items.map((item) => ({ ...item }));
  if (delta.advance) {
    const active = items.find((i) => i.status === 'in_progress');
    if (active) active.status = 'completed';
    const next = items.find((i) => i.status === 'pending');
    if (next) next.status = 'in_progress';
  } else {
    for (const n of delta.done ?? []) {
      const item = items[n - 1];
      if (item) item.status = 'completed';
    }
    const started = delta.start ? items[delta.start - 1] : null;
    if (started) started.status = 'in_progress';
  }
  return { ...plan, items };
}

const MAX_DIFF_LINES = 240;
const MAX_DIFF_LINE = 300;

function splitLines(value) {
  if (typeof value !== 'string' || !value) return [];
  const lines = value.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * A hunk for one old/new pair: trim the common head and tail, keep two lines of
 * context on each side. Edits are usually local, so this reads like the Code
 * tab's +N/-M preview without a real diff algorithm.
 */
function hunk(before, after, into) {
  const a = splitLines(before);
  const b = splitLines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tailA = a.length;
  let tailB = b.length;
  while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
    tailA--;
    tailB--;
  }
  const removed = tailA - head;
  const added = tailB - head;
  for (const line of a.slice(Math.max(0, head - 2), head)) {
    into.lines.push({ t: ' ', text: line.slice(0, MAX_DIFF_LINE) });
  }
  for (let i = head; i < tailA; i++) {
    if (into.lines.length >= MAX_DIFF_LINES) {
      into.truncated = true;
      break;
    }
    into.lines.push({ t: '-', text: a[i].slice(0, MAX_DIFF_LINE) });
  }
  for (let i = head; i < tailB; i++) {
    if (into.lines.length >= MAX_DIFF_LINES) {
      into.truncated = true;
      break;
    }
    into.lines.push({ t: '+', text: b[i].slice(0, MAX_DIFF_LINE) });
  }
  if (into.lines.length < MAX_DIFF_LINES) {
    for (const line of a.slice(tailA, tailA + 2)) {
      into.lines.push({ t: ' ', text: line.slice(0, MAX_DIFF_LINE) });
    }
  }
  into.added += added;
  into.removed += removed;
}

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * File edits are the Code tab's richest card: "Edited README.md +11 -4" with
 * the removed lines red and the added ones green. Lift the change out of the
 * tool input so the app can draw it instead of a one-line tool row.
 */
export function editOf(name, input) {
  if (!EDIT_TOOLS.has(name) || !input || typeof input !== 'object') return null;
  const full = typeof input.file_path === 'string'
    ? input.file_path
    : typeof input.notebook_path === 'string'
      ? input.notebook_path
      : '';
  if (!full) return null;
  const out = { path: full.slice(0, 400), added: 0, removed: 0, lines: [], truncated: false };
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    for (const edit of input.edits.slice(0, 20)) {
      if (!edit || typeof edit !== 'object') continue;
      hunk(edit.old_string, edit.new_string, out);
    }
  } else if (name === 'Write') {
    // The previous contents are unknown here, so a write reads as pure
    // addition, which is what the Code tab shows for a new file.
    hunk('', input.content, out);
  } else if (name === 'NotebookEdit') {
    hunk('', input.new_source, out);
  } else {
    hunk(input.old_string, input.new_string, out);
  }
  if (!out.lines.length) return null;
  out.file = full.replace(/\\/g, '/').split('/').pop() || full;
  return out;
}

const TURN_ACTION_LABEL = {
  commit: 'Commit changes',
  create_pr: 'Create PR',
  merge: 'Merge',
  fix_ci: 'Fix CI',
  address_comments: 'Address comments',
  resolve_conflicts: 'Resolve conflicts',
  verify: 'Verify',
  archive: 'Archive',
  new_session: 'New session',
};

/**
 * The Code tab can interrupt a turn with a question and, while working, draws
 * the turn-wrap-up question box (ask + action buttons). Lift both into
 * structured data so the app can render a question card instead of a tool card.
 */
export function askOf(name, input) {
  if (name !== 'AskUserQuestion' || !input || !Array.isArray(input.questions)) return null;
  const questions = input.questions
    .filter((q) => q && typeof q === 'object')
    .slice(0, 4)
    .map((q) => ({
      question: String(q.question ?? '').trim().slice(0, 400),
      header: typeof q.header === 'string' ? q.header.slice(0, 40) : null,
      multiSelect: Boolean(q.multiSelect),
      options: (Array.isArray(q.options) ? q.options : [])
        .filter((o) => o && typeof o === 'object')
        .slice(0, 8)
        .map((o) => ({
          label: String(o.label ?? '').trim().slice(0, 120),
          description: typeof o.description === 'string' ? o.description.slice(0, 300) : null,
        }))
        .filter((o) => o.label),
    }))
    .filter((q) => q.question || q.options.length);
  return questions.length ? { questions } : null;
}

export function turnOf(name, input) {
  if (name !== 'mcp__ccd_turn__wrap_up' || !input || typeof input !== 'object') return null;
  const ask = typeof input.ask === 'string' ? input.ask.trim().slice(0, 400) : '';
  if (!ask) return null;
  const actions = (Array.isArray(input.actions) ? input.actions : [])
    .filter((a) => a && typeof a === 'object')
    .slice(0, 3)
    .map((a) => ({
      label: String(a.label ?? TURN_ACTION_LABEL[a.action] ?? '').trim().slice(0, 60),
      action: typeof a.action === 'string' ? a.action.slice(0, 40) : null,
    }))
    .filter((a) => a.label);
  return { ask, actions, blocked: Boolean(input.blocked) };
}

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// A ref names the transcript line and the block inside it:
//   <uuid>:<contentIndex>            a top-level image
//   <uuid>:<contentIndex>:<partIndex> an image inside a tool_result
const IMAGE_REF = /^([A-Za-z0-9-]{1,64}):(\d{1,4})(?::(\d{1,4}))?$/;
const MAX_LINE_BYTES = 32 * 1024 * 1024;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

/** The image a content block carries, if the bridge can serve it locally. */
function imageOf(block, ref) {
  if (!block || typeof block !== 'object' || block.type !== 'image') return null;
  const source = block.source;
  if (!source || typeof source !== 'object' || source.type !== 'base64') return null;
  const mime = typeof source.media_type === 'string' ? source.media_type.toLowerCase() : '';
  if (!IMAGE_MIMES.has(mime)) return null;
  if (typeof source.data !== 'string' || !source.data) return null;
  return { type: 'image', name: null, text: '[image]', ref, mime };
}

/**
 * Serve one image out of a transcript, by the ref a block carried. The phone
 * asks for it only when the reader taps the placeholder, so the bytes of a
 * screenshot never ride along with the transcript itself.
 */
export function imageByRef(file, ref, maxBytes = 8_000_000) {
  const match = IMAGE_REF.exec(String(ref ?? ''));
  if (!match) throw httpError(400, 'invalid image ref');
  const [, uuid, blockIndex, partIndex] = match;
  const needle = Buffer.from(`"uuid":"${uuid}"`);
  let line = null;
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = 512 * 1024;
    let carry = Buffer.alloc(0);
    for (;;) {
      const buf = Buffer.alloc(chunk);
      const read = fs.readSync(fd, buf, 0, chunk, null);
      if (read <= 0) break;
      carry = carry.length
        ? Buffer.concat([carry, buf.subarray(0, read)])
        : Buffer.from(buf.subarray(0, read));
      let nl;
      while ((nl = carry.indexOf(10)) >= 0) {
        const candidate = carry.subarray(0, nl);
        carry = carry.subarray(nl + 1);
        if (candidate.includes(needle)) {
          line = candidate.toString('utf8');
          break;
        }
      }
      if (line) break;
      // An image line can be megabytes, but not unbounded.
      if (carry.length > MAX_LINE_BYTES) break;
    }
    if (!line && carry.length && carry.includes(needle)) line = carry.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  if (!line) throw httpError(404, 'image not found');
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    throw httpError(404, 'image not found');
  }
  const content = Array.isArray(record?.message?.content) ? record.message.content : [];
  const block = content[Number(blockIndex)];
  const target = partIndex === undefined
    ? block
    : (Array.isArray(block?.content) ? block.content[Number(partIndex)] : null);
  const image = imageOf(target, ref);
  if (!image) throw httpError(415, 'this image cannot be shown');
  const data = target.source.data;
  if (data.length > Math.ceil(maxBytes * 4 / 3) + 16) {
    throw httpError(413, 'image is larger than 8 MB');
  }
  return { mime: image.mime, data };
}

/** Turn a message's content into typed blocks the app can render like the Code tab. */
export function blocksOf(content, refBase = null) {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', name: null, text: content.slice(0, MAX_TEXT) }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && block.text) {
      blocks.push({ type: 'text', name: null, text: block.text.slice(0, MAX_TEXT) });
    } else if (block.type === 'tool_use') {
      const plan = planOf(block.name, block.input);
      const planDelta = planDeltaOf(block.name, block.input);
      const ask = askOf(block.name, block.input);
      const turn = turnOf(block.name, block.input);
      const edit = editOf(block.name, block.input);
      const desc =
        block.input && typeof block.input === 'object' && typeof block.input.description === 'string'
          ? block.input.description.slice(0, 200)
          : null;
      blocks.push({
        type: 'tool_use',
        id: block.id ?? null,
        name: block.name ?? 'tool',
        text:
          plan || planDelta
            ? 'Task list'
            : ask || turn
              ? 'Question'
              : toolLabel(block.name, block.input),
        ...(desc ? { desc } : {}),
        ...(plan ? { plan } : {}),
        ...(planDelta ? { planDelta } : {}),
        ...(ask ? { ask } : {}),
        ...(turn ? { turn } : {}),
        ...(edit ? { edit } : {}),
      });
    } else if (block.type === 'tool_result') {
      // Images a tool returned (a screenshot, a rendered page) become their
      // own tappable rows; the text summary keeps the [image] marker only
      // when there is no way to refer to the picture.
      const images = [];
      if (refBase && Array.isArray(block.content)) {
        block.content.forEach((part, partIndex) => {
          const image = imageOf(part, `${refBase}:${i}:${partIndex}`);
          if (image) images.push(image);
        });
      }
      let result = resultText(block.content);
      if (images.length) {
        result = result.replace(/\[image\]/g, '').replace(/[ \t]{2,}/g, ' ').trim();
      }
      blocks.push({
        type: 'tool_result',
        id: block.tool_use_id ?? null,
        name: null,
        text: result.slice(0, MAX_TEXT),
        ...(block.is_error ? { error: true } : {}),
      });
      blocks.push(...images);
    } else if (block.type === 'image') {
      const image = refBase ? imageOf(block, `${refBase}:${i}`) : null;
      blocks.push(image ?? { type: 'text', name: null, text: '[image]' });
    }
  }
  return blocks;
}

/** Flat text of a block list; kept in sync when the server filters blocks out. */
export function textOf(blocks) {
  return blocks
    .map((b) =>
      b.type === 'text' || b.type === 'image'
        ? b.text
        : b.type === 'tool_use'
          ? `[tool: ${b.name}]`
          : b.type === 'compact'
            ? b.text
            : `[result] ${b.text}`,
    )
    .join('\n')
    .slice(0, MAX_TEXT);
}

function compact(o) {
  if (!o || typeof o !== 'object') return null;
  // A compaction is drawn by the Code tab as a "Conversation compacted" marker.
  // The summary that follows it (a giant isCompactSummary user turn) is the
  // model's working context, not a chat message, so it stays out of the list.
  if (o.type === 'system' && o.subtype === 'compact_boundary') {
    const meta = o.compactMetadata && typeof o.compactMetadata === 'object' ? o.compactMetadata : {};
    const text = typeof o.content === 'string' && o.content.trim()
      ? o.content.trim().slice(0, 200)
      : 'Conversation compacted';
    return {
      uuid: o.uuid ?? null,
      type: 'system',
      role: 'system',
      text,
      blocks: [
        {
          type: 'compact',
          name: null,
          text,
          compact: {
            trigger: typeof meta.trigger === 'string' ? meta.trigger.slice(0, 20) : null,
            preTokens: Number.isFinite(meta.preTokens) ? meta.preTokens : null,
            postTokens: Number.isFinite(meta.postTokens) ? meta.postTokens : null,
          },
        },
      ],
      ts: o.timestamp ?? null,
      isMeta: false,
      compact: true,
    };
  }
  if (o.isCompactSummary) return null;
  if (o.type !== 'user' && o.type !== 'assistant' && o.type !== 'system') return null;
  if (o.isMeta && o.type === 'system') return null;
  // The line's uuid anchors an image ref back to this exact record.
  const refBase = typeof o.uuid === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(o.uuid)
    ? o.uuid
    : null;
  const blocks = blocksOf(o.message?.content, refBase);
  const text = textOf(blocks);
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
  let startOffset = start;
  if (start > 0) {
    const firstNl = text.indexOf('\n');
    if (firstNl >= 0) {
      startOffset = start + Buffer.byteLength(text.slice(0, firstNl + 1), 'utf8');
      text = text.slice(firstNl + 1);
    } else {
      startOffset = size;
      text = '';
    }
  }
  // A writer that is appending the newest record leaves a line without its
  // newline. Serving it would be half a record, and pointing the cursor at the
  // file end would later start readFrom() in the middle of that line and skip
  // the finished record for good. So the cursor stops in front of it and the
  // next incremental read picks the whole line up.
  const cleanEnd = text.endsWith('\n');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const kept = lines.slice(-limit);
  const droppedBytes = lines
    .slice(0, Math.max(0, lines.length - limit))
    .reduce((n, line) => n + Buffer.byteLength(line, 'utf8') + 1, 0);

  const entries = [];
  let mode = null;
  let nextOffset = size;
  let lastParsed = false;
  for (const line of kept) {
    lastParsed = false;
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line);
      // User turns carry the permission mode in effect when they were sent;
      // the newest one is the session's current class.
      if (typeof raw.permissionMode === 'string') mode = raw.permissionMode;
      const e = compact(raw);
      if (e) {
        entries.push(e);
        lastParsed = true;
      }
    } catch {
      /* skip malformed line */
    }
  }
  if (!cleanEnd && kept.length && !lastParsed) {
    // The last kept line is still being written and did not parse. Do not
    // claim the file end as the cursor: the completed record must still be
    // read by the next incremental pull.
    nextOffset = size - Buffer.byteLength(kept[kept.length - 1], 'utf8');
  }
  // startOffset points at the first byte of the oldest kept entry, so a client
  // can page backwards from it.
  return { entries, nextOffset, size, startOffset: startOffset + droppedBytes, mode };
}

/**
 * Read the page just before `before` (a byte offset returned by readTail() or
 * a previous readBefore()). Scans backwards so a long transcript can be walked
 * from the live end to its first message.
 */
export function readBefore(file, before, limit = 200, maxBytes = 8 * 1024 * 1024) {
  const stat = fs.statSync(file);
  const size = stat.size;
  const end = Math.min(before > 0 ? before : size, size);
  if (end <= 0) return { entries: [], beforeOffset: 0, size };

  const chunk = 256 * 1024;
  let start = Math.max(0, end - chunk);
  let buf = null;
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const len = end - start;
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      const newlines = buf.toString('utf8').split('\n').length - 1;
      if (start === 0 || newlines > limit || end - start >= maxBytes) break;
      start = Math.max(0, start - chunk * 2);
    }
  } finally {
    fs.closeSync(fd);
  }

  let text = buf.toString('utf8');
  let startOffset = start;
  if (start > 0) {
    const firstNl = text.indexOf('\n');
    if (firstNl < 0) return { entries: [], beforeOffset: 0, size };
    startOffset = start + Buffer.byteLength(text.slice(0, firstNl + 1), 'utf8');
    text = text.slice(firstNl + 1);
  }
  // `before` is a line boundary, but guard against a partially written tail.
  if (text.length && !text.endsWith('\n')) {
    const lastNl = text.lastIndexOf('\n');
    text = lastNl >= 0 ? text.slice(0, lastNl + 1) : '';
  }
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const kept = lines.slice(-limit);
  const droppedBytes = lines
    .slice(0, Math.max(0, lines.length - limit))
    .reduce((n, line) => n + Buffer.byteLength(line, 'utf8') + 1, 0);

  const entries = [];
  for (const line of kept) {
    if (!line.trim()) continue;
    try {
      const e = compact(JSON.parse(line));
      if (e) entries.push(e);
    } catch {
      /* skip malformed line */
    }
  }
  return { entries, beforeOffset: startOffset + droppedBytes, size };
}

/**
 * The permission mode the transcript last recorded near its beginning. A long
 * run of tool calls can push the latest real user prompt out of a tail read,
 * so the bridge seeds its mode cache from here when a chat first opens.
 */
export function readHeadMode(file, maxBytes = 128 * 1024) {
  let text = '';
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    text = buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const re = /"permissionMode":"([^"]{1,40})"/g;
  let mode = null;
  let m;
  while ((m = re.exec(text)) !== null) mode = m[1];
  return mode;
}

const PLAN_LINE_MARKERS = [
  Buffer.from('mcp__ccd_turn__update_plan'),
  Buffer.from('TodoWrite'),
];
const PLAN_SCAN_CHUNK = 1024 * 1024;
const PLAN_TAIL_BYTES = 40;

/**
 * Plan-only incremental scan. A full readFrom() of a large transcript blocks
 * the event loop for seconds, which made the bridge look offline to the tray
 * and the phone while it seeded the plan cache. This walks the file in small
 * chunks, yields between them, and parses only the few lines that mention a
 * plan tool — the watcher only needs those calls. The cursor has the same
 * meaning as readFrom(): the byte after the last complete line.
 */
export async function scanPlanEntries(file, offset = 0) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let start = offset;
    if (start < 0 || start > size) start = 0;
    let pos = start;
    let nextOffset = start;
    let parts = [];
    let candidate = false;
    let tail = Buffer.alloc(0);
    const entries = [];
    const buf = Buffer.allocUnsafe(Math.min(PLAN_SCAN_CHUNK, Math.max(1, size - start)));

    const resetLine = () => {
      parts = [];
      candidate = false;
      tail = Buffer.alloc(0);
    };
    const finishLine = () => {
      if (candidate) {
        try {
          const entry = compact(JSON.parse(Buffer.concat(parts).toString('utf8')));
          if (entry) entries.push(entry);
        } catch {
          /* skip malformed line */
        }
      }
      resetLine();
    };

    while (pos < size) {
      const want = Math.min(buf.length, size - pos);
      const chunkStart = pos;
      const bytesRead = fs.readSync(fd, buf, 0, want, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      let i = 0;
      while (i < chunk.length) {
        const nl = chunk.indexOf(0x0a, i);
        const end = nl < 0 ? chunk.length : nl;
        const segment = chunk.subarray(i, end);
        if (segment.length) {
          // The read buffer is reused for the next chunk, so keep a copy of
          // this piece; a line that spans chunks is parsed only at its end.
          parts.push(Buffer.from(segment));
          if (!candidate) {
            if (PLAN_LINE_MARKERS.some((marker) => segment.includes(marker))) {
              candidate = true;
            } else if (tail.length) {
              const head = segment.subarray(0, PLAN_TAIL_BYTES);
              const probe = Buffer.concat([tail, head]);
              if (PLAN_LINE_MARKERS.some((marker) => probe.includes(marker))) candidate = true;
            }
            if (!candidate) {
              if (segment.length >= PLAN_TAIL_BYTES) {
                tail = Buffer.from(segment.subarray(segment.length - PLAN_TAIL_BYTES));
              } else {
                const joined = Buffer.concat([tail, segment]);
                tail = Buffer.from(
                  joined.subarray(Math.max(0, joined.length - PLAN_TAIL_BYTES)),
                );
              }
            }
          }
        }
        if (nl < 0) {
          i = chunk.length;
        } else {
          finishLine();
          nextOffset = chunkStart + nl + 1;
          i = nl + 1;
        }
      }
      // Give timers, probes and sockets a turn between chunks so a big
      // transcript never stalls /api/ping.
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { entries, nextOffset, size };
  } finally {
    fs.closeSync(fd);
  }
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
  // The byte just past each entry's line, so a caller that can only send part
  // of this backlog can still hand the client an honest cursor: everything
  // before it has been delivered, nothing after it was skipped.
  const ends = [];
  let mode = null;
  let pos = start;
  for (const line of complete.split('\n')) {
    pos += Buffer.byteLength(line, 'utf8') + 1;
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line);
      if (typeof raw.permissionMode === 'string') mode = raw.permissionMode;
      const e = compact(raw);
      if (e) {
        entries.push(e);
        ends.push(pos);
      }
    } catch {
      /* skip malformed line */
    }
  }
  return { entries, ends, nextOffset: start + consumed, size: stat.size, mode };
}
