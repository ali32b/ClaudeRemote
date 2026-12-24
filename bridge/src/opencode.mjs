import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * OpenCode support for the bridge.
 *
 * OpenCode (the Rune desktop app and the `opencode serve` CLI) keeps its work
 * in a local HTTP service: JSON under /api, authenticated with HTTP Basic
 * (`opencode:<password>`), where the password is the one OpenCode itself saved
 * in ~/.config/opencode/service.json when the desktop paired with it. The
 * bridge treats that service as a second kind of live session: it lists
 * OpenCode sessions next to Claude's, serves their messages as the same
 * transcript shape the app already draws, and forwards a typed prompt to the
 * session's /api/session/:id/prompt route.
 *
 * Everything here is best-effort and read-only until a message is sent: when
 * no OpenCode service is found the bridge simply reports Claude sessions, and
 * a service that goes away is retried every few seconds without noise. The
 * service password never leaves this module — it is not logged and never
 * reaches the client; only the bridge's own authenticated transport does.
 */

const MAX_TEXT = 6000;
const REQUEST_TIMEOUT_MS = 4000;
// Large OpenCode chats page slowly (a 200-message page can take seconds), and
// a chat with huge tool output can run to tens of megabytes: one 46 MB child
// transcript took 14-33 s for the service to serialize. Reading such a body
// needs real headroom so a cold open succeeds on the first try instead of
// aborting at 15 s and leaving the phone retrying for minutes.
const MESSAGE_TIMEOUT_MS = 45_000;
const LIST_TTL_MS = 1500;
const MESSAGE_TTL_MS = 700;
const REDISCOVER_MS = 15_000;
// The app's session list stays a list of live work, not an archive: the newest
// dozen OpenCode sessions are plenty beside the Code tab's live ones.
const MAX_SESSIONS = 12;
// One message page is at most 200 on this server; a transcript normally fits
// in one. Long ones are walked a few pages, then anchored at the newest page.
const PAGE_SIZE = 200;
const MAX_PAGES = 8;
const MAX_IMAGE_BYTES = 8_000_000;
const IMAGE_DATA_URI = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
// A file part's ref names the message and the part inside it:
//   <messageId>:<partIndex>              a top-level file/image part
//   <messageId>:<partIndex>:<contentIndex> one inside a tool's output
const IMAGE_REF = /^([A-Za-z0-9_-]{1,80}):(\d{1,4})(?::(\d{1,4}))?$/;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function toIso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function num(value) {
  return Number.isFinite(value) ? value : 0;
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((x) =>
      typeof x === 'string'
        ? x
        : x && (x.type === 'image' || x.type === 'file')
          ? '[image]'
          : (x?.text ?? ''),
    )
    .join('');
}

function toolSummary(input) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['command', 'description', 'filePath', 'path', 'pattern', 'query', 'url', 'prompt']) {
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
 * A path as the transcript shows it: relative to the session's directory, the
 * way the desktop draws file rows ("alishcf/_legacy/getData.php"). Paths
 * outside the directory keep their full form, with forward slashes.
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

/** What a tool step's row carries: the command, the file, the pattern. */
function toolLabel(name, input, cwd) {
  const str = (key) => (input && typeof input === 'object' && typeof input[key] === 'string'
    ? input[key]
    : '');
  const lower = String(name ?? '').toLowerCase();
  if (lower === 'bash' || lower === 'shell') return str('command').slice(0, 4000) || toolSummary(input);
  if (lower === 'read' || lower === 'edit' || lower === 'write' || lower === 'multiedit') {
    const filePath = str('filePath') || str('path');
    return filePath ? relPath(filePath, cwd).slice(0, 400) : toolSummary(input);
  }
  if (lower === 'grep' || lower === 'glob') return str('pattern').slice(0, 120) || toolSummary(input);
  if (lower === 'fetch' || lower === 'webfetch') {
    const url = str('url');
    return (url || toolSummary(input)).slice(0, 300);
  }
  if (lower === 'execute') {
    // The script itself: the app folds it into a box behind a "Script" row,
    // so the code travels whole, not just its first line.
    return str('code').slice(0, 4000).trim() || toolSummary(input);
  }
  return toolSummary(input);
}

/**
 * `name [key=value, …]` — the one-line action OpenCode's own TUI draws, with
 * the params that identify the call. Values lose their newlines and length so
 * one long command cannot push everything else out of the row.
 */
function toolDesc(name, input) {
  if (!input || typeof input !== 'object') return null;
  const lower = String(name ?? '').toLowerCase();
  const value = (key) => {
    const raw = typeof input[key] === 'string' ? input[key] : '';
    return raw.replace(/\s+/g, ' ').trim().slice(0, 110);
  };
  const pick = (keys) =>
    keys
      .map((key) => [key, value(key)])
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`);
  let parts;
  if (lower === 'shell' || lower === 'bash') parts = pick(['command', 'workdir']);
  else if (lower === 'read') parts = pick(['filePath', 'path', 'offset', 'limit']);
  else if (lower === 'write' || lower === 'edit' || lower === 'multiedit') {
    parts = pick(['filePath', 'path', 'content', 'oldString', 'newString']);
  } else if (lower === 'fetch' || lower === 'webfetch') {
    const method = value('method') || (value('url') ? 'GET' : '');
    if (method) input = { ...input, method };
    parts = pick(['method', 'url']);
  } else if (lower === 'grep' || lower === 'glob') parts = pick(['pattern', 'include', 'path']);
  else if (lower === 'execute') parts = pick(['code']);
  else parts = pick(['description', 'prompt', 'query', 'name', 'path', 'url']);
  return parts.length ? `${String(name).slice(0, 40)} [${parts.join(', ')}]`.slice(0, 320) : null;
}

const EDIT_LINE_CHARS = 200;
const EDIT_MAX_LINES = 160;

/**
 * A write/edit as the app's file card: OpenCode's TUI shows the file with its
 * new contents, and the app has the same card for Claude's edits. Only the
 * shape matters here — paths, counts, and '+'/'-' lines.
 */
function editBlockOf(name, input, cwd) {
  if (!input || typeof input !== 'object') return null;
  const lower = String(name ?? '').toLowerCase();
  if (lower !== 'write' && lower !== 'edit' && lower !== 'multiedit') return null;
  const full =
    typeof input.filePath === 'string'
      ? input.filePath
      : typeof input.path === 'string'
        ? input.path
        : '';
  if (!full) return null;
  const shown = relPath(full, cwd);
  const out = { path: shown.slice(0, 400), added: 0, removed: 0, lines: [], truncated: false };
  const push = (t, text) => {
    for (const line of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
      if (out.lines.length >= EDIT_MAX_LINES) {
        out.truncated = true;
        return;
      }
      out.lines.push({ t, text: line.slice(0, EDIT_LINE_CHARS) });
      if (t === '+') out.added += 1;
      else if (t === '-') out.removed += 1;
    }
  };
  if (lower === 'write') push('+', input.content);
  else if (lower === 'multiedit' && Array.isArray(input.edits)) {
    for (const edit of input.edits.slice(0, 20)) {
      if (!edit || typeof edit !== 'object') continue;
      push('-', edit.oldString);
      push('+', edit.newString);
    }
  } else {
    push('-', input.oldString);
    push('+', input.newString);
  }
  if (!out.lines.length) return null;
  out.file = shown.split('/').pop() || shown;
  if (lower === 'write') out.created = true;
  return out;
}

/**
 * One file a script changed, from the tool state's own change list. The
 * desktop draws these as file rows: the path, its +N/-N, and the patch
 * behind a tap. The unified patch is cut down to the hunk lines the app's
 * diff card already knows how to draw.
 */
function fileChangeBlock(change, cwd) {
  if (!change || typeof change !== 'object') return null;
  const full = typeof change.file === 'string' ? change.file : '';
  if (!full) return null;
  const added = num(change.additions);
  const removed = num(change.deletions);
  const lines = [];
  const patch = typeof change.patch === 'string' ? change.patch : '';
  for (const raw of patch.replace(/\r\n/g, '\n').split('\n')) {
    if (!raw) continue;
    const kind = raw[0];
    if (kind !== '+' && kind !== '-' && kind !== ' ') continue;
    if (raw.startsWith('+++ ') || raw.startsWith('--- ')) continue;
    if (lines.length >= EDIT_MAX_LINES) break;
    lines.push({ t: kind, text: raw.slice(1).slice(0, EDIT_LINE_CHARS) });
  }
  if (!lines.length && !added && !removed) return null;
  const shown = relPath(full, cwd);
  return {
    type: 'tool_use',
    name: null,
    text: shown,
    edit: {
      path: shown.slice(0, 400),
      file: shown.split('/').pop() || shown,
      added,
      removed,
      lines,
      truncated: lines.length >= EDIT_MAX_LINES,
      ...(change.status === 'added' ? { created: true } : {}),
    },
  };
}

/**
 * An image part's bytes live in its own data: URI, so the bridge can serve
 * the picture without asking the service for a blob route. Only inline base64
 * images the app knows how to draw are accepted; anything else stays a marker.
 */
function imagePart(part) {
  if (!part || typeof part !== 'object') return null;
  if (part.type !== 'file' && part.type !== 'image') return null;
  const uri = typeof part.uri === 'string'
    ? part.uri
    : typeof part.url === 'string'
      ? part.url
      : '';
  const match = IMAGE_DATA_URI.exec(uri.trim());
  if (!match) return null;
  const mime = match[1].toLowerCase().replace('image/jpg', 'image/jpeg');
  const data = match[2].replace(/\s+/g, '');
  if (!data) return null;
  return { mime, data };
}

/** One OpenCode message and its parts as a bridge transcript entry. */
function entryOf(message, cwd) {
  if (!message || typeof message !== 'object') return null;
  const ts = toIso(num(message.time?.created) || num(message.time?.updated));
  const id = typeof message.id === 'string' ? message.id : null;
  if (message.type === 'user') {
    const text = typeof message.text === 'string' ? message.text : '';
    if (!text.trim()) return null;
    return {
      uuid: id,
      role: 'user',
      text: text.slice(0, MAX_TEXT),
      blocks: [{ type: 'text', name: null, text: text.slice(0, MAX_TEXT) }],
      ts,
      isMeta: false,
    };
  }
  if (message.type !== 'assistant') return null;
  const blocks = [];
  const content = Array.isArray(message.content) ? message.content : [];
  for (let pi = 0; pi < content.length; pi++) {
    const part = content[pi];
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      blocks.push({ type: 'text', name: null, text: part.text.slice(0, MAX_TEXT) });
    } else if (part.type === 'reasoning') {
      // OpenCode's "Thought 13s" line: the duration comes from the part's own
      // clock, and the reasoning text stays available behind a tap.
      const created = num(part.time?.created);
      const completed = num(part.time?.completed);
      const ms = created > 0 && completed >= created ? completed - created : null;
      const text = typeof part.text === 'string' ? part.text.trim() : '';
      if (ms !== null || text) {
        blocks.push({
          type: 'thinking',
          name: null,
          text: text.slice(0, MAX_TEXT),
          ...(ms !== null ? { ms } : {}),
        });
      }
    } else if (part.type === 'tool') {
      const state = part.state && typeof part.state === 'object' ? part.state : {};
      const input = state.input && typeof state.input === 'object' ? state.input : null;
      const name = typeof part.name === 'string' && part.name ? part.name : 'tool';
      const toolId = typeId(part, id);
      const metadata = state.metadata && typeof state.metadata === 'object' ? state.metadata : {};
      const failed = state.status === 'failed' || state.status === 'error';
      // A finished question is kept as a question card: the pending form is
      // gone, and a raw "question" tool row would lose the prompt and answer.
      if (name.toLowerCase() === 'question' && state.status === 'completed') {
        const ask = askOfQuestionPart(part);
        if (ask) {
          blocks.push({ type: 'ask', id: toolId, ask });
          continue;
        }
      }
      // Code Mode: an `execute` part is a script, and the transcript's rows
      // are the tools that script called — "Read 1 file", "Shell", a file row
      // per change — exactly as the desktop draws them. The service lists
      // those calls (with their inputs) in the part's own metadata.
      const calls = Array.isArray(metadata.toolCalls)
        ? metadata.toolCalls.filter(
            (call) => call && typeof call === 'object' && typeof call.tool === 'string' && call.tool,
          )
        : [];
      // A screenshot or rendered page a tool returned. Inline data: URIs are
      // served from this module; anything else stays a plain marker.
      const images = [];
      const returned = Array.isArray(state.content) ? state.content : [];
      returned.forEach((chunk, ci) => {
        const image = imagePart(chunk);
        if (!image) return;
        if (id) {
          images.push({
            type: 'image',
            name: null,
            text: '[image]',
            ref: `${id}:${pi}:${ci}`,
            mime: image.mime,
          });
        } else {
          images.push({ type: 'text', name: null, text: '[image]' });
        }
      });
      let result = [
        resultText(state.content),
        typeof state.output === 'string' ? state.output : '',
      ]
        .join('')
        .trim();
      if (images.some((block) => block.type === 'image')) {
        result = result.replace(/\[image\]/g, '').replace(/[ \t]{2,}/g, ' ').trim();
      }
      if (calls.length) {
        // One quiet row per tool the script called, in call order. Edits keep
        // their diff as the app's file card; the rest are single lines.
        const changed = new Set();
        calls.forEach((call, ci) => {
          const callInput = call.input && typeof call.input === 'object' ? call.input : null;
          const edit = editBlockOf(call.tool, callInput, cwd);
          if (edit) changed.add(edit.path);
          blocks.push({
            type: 'tool_use',
            id: `${toolId ?? `tool-${pi}`}~${ci}`,
            name: String(call.tool).slice(0, 60),
            text: toolLabel(call.tool, callInput, cwd),
            ...(edit ? { edit } : {}),
          });
        });
        // Files the script changed without an edit call still get their row,
        // with the counts and patch the service recorded for it.
        for (const change of Array.isArray(metadata.files) ? metadata.files : []) {
          const block = fileChangeBlock(change, cwd);
          if (!block || changed.has(block.edit.path)) continue;
          changed.add(block.edit.path);
          blocks.push(block);
        }
        // A failed script keeps one red row of its own so the failure is not
        // silently folded into the rows of the calls that did run.
        if (failed) {
          blocks.push({
            type: 'tool_use',
            id: toolId,
            name,
            text: toolLabel(name, input, cwd),
          });
          if (result) {
            blocks.push({
              type: 'tool_result',
              id: toolId,
              name: null,
              text: result.slice(0, MAX_TEXT),
              error: true,
            });
          }
        }
      } else {
        const desc =
          toolDesc(name, input) ||
          (input && typeof input.description === 'string'
            ? input.description.slice(0, 200)
            : null);
        const edit = editBlockOf(name, input, cwd);
        // A subagent/task call runs in a session of its own; the service
        // records that session's id in the tool call's metadata. The phone
        // opens the child chat from the call's row.
        const subagentId =
          typeof metadata.sessionID === 'string' && metadata.sessionID
            ? `opencode:${metadata.sessionID}`
            : null;
        blocks.push({
          type: 'tool_use',
          id: toolId,
          name,
          text: toolLabel(name, input, cwd),
          ...(desc ? { desc } : {}),
          ...(subagentId ? { subagentId } : {}),
          ...(edit ? { edit } : {}),
        });
        if (result) {
          blocks.push({
            type: 'tool_result',
            id: toolId,
            name: null,
            text: result.slice(0, MAX_TEXT),
            ...(failed ? { error: true } : {}),
          });
        }
      }
      blocks.push(...images);
    } else if (part.type === 'file' || part.type === 'image') {
      const image = id ? imagePart(part) : null;
      blocks.push(
        image
          ? { type: 'image', name: null, text: '[image]', ref: `${id}:${pi}`, mime: image.mime }
          : { type: 'text', name: null, text: '[image]' },
      );
    }
  }
  if (!blocks.length) return null;
  return {
    uuid: id,
    role: 'assistant',
    text: blocks
      .map((b) =>
        b.type === 'text' || b.type === 'image'
          ? b.text
          : b.type === 'tool_use'
            ? `[tool: ${b.name}]`
            : '',
      )
      .filter(Boolean)
      .join('\n')
      .slice(0, MAX_TEXT),
    blocks,
    ts,
    isMeta: false,
  };
}

/**
 * A pending Form as the app's question card. The OpenCode question tool
 * creates one form field per question; the desktop draws those fields as a
 * question flow, and the phone can use the same shape.
 */
function questionOfField(field, index) {
  if (!field || typeof field !== 'object' || field.hidden) return null;
  const type = typeof field.type === 'string' ? field.type : 'string';
  const title = typeof field.title === 'string' ? field.title.trim() : '';
  const description =
    typeof field.description === 'string' ? field.description.trim() : '';
  const options = (Array.isArray(field.options) ? field.options : [])
    .filter((option) => option && typeof option === 'object')
    .map((option) => ({
      value: typeof option.value === 'string' ? option.value : String(option.value ?? ''),
      label: typeof option.label === 'string' ? option.label : String(option.value ?? ''),
      ...(typeof option.description === 'string' && option.description
        ? { description: option.description }
        : {}),
    }))
    .filter((option) => option.value || option.label);
  if (!title && !description && !options.length) return null;
  return {
    key: typeof field.key === 'string' && field.key ? field.key : `q${index}`,
    question: description || title || `Question ${index + 1}`,
    header: title || null,
    multiSelect: type === 'multiselect',
    options,
    custom: field.custom === true,
    required: field.required !== false,
    kind: type,
  };
}

function askOfForm(form) {
  if (!form || typeof form !== 'object' || typeof form.id !== 'string') return null;
  const fields = Array.isArray(form.fields) ? form.fields : [];
  const questions = fields
    .map((field, index) => questionOfField(field, index))
    .filter(Boolean);
  if (!questions.length) return null;
  return {
    formId: form.id,
    title: typeof form.title === 'string' ? form.title : 'Questions',
    questions,
  };
}

/**
 * A finished question tool call as the same ask card the pending form draws.
 * The form disappears once the answer is sent, so the call's own input and
 * metadata.answers are the only place the question and its answer survive.
 */
function askOfQuestionPart(part) {
  const state = part.state && typeof part.state === 'object' ? part.state : {};
  const input = state.input && typeof state.input === 'object' ? state.input : {};
  const asked = Array.isArray(input.questions) ? input.questions : [];
  const answers = Array.isArray(state.metadata?.answers) ? state.metadata.answers : [];
  const questions = asked
    .map((item, index) => {
      if (!item || typeof item !== 'object' || typeof item.question !== 'string') return null;
      const options = (Array.isArray(item.options) ? item.options : [])
        .map((option) => {
          if (typeof option === 'string') return { label: option, value: option };
          if (!option || typeof option !== 'object') return null;
          const label = typeof option.label === 'string' ? option.label.trim() : '';
          if (!label) return null;
          return {
            label,
            value: label,
            ...(typeof option.description === 'string' && option.description
              ? { description: option.description }
              : {}),
          };
        })
        .filter(Boolean);
      const raw = Array.isArray(answers[index])
        ? answers[index]
        : typeof answers[index] === 'string'
          ? [answers[index]]
          : [];
      const answer = raw.map((value) => String(value)).filter(Boolean).join(', ');
      return {
        key: `q${index}`,
        question: item.question.trim(),
        header: typeof item.header === 'string' && item.header.trim() ? item.header.trim() : null,
        multiSelect: item.multiple === true,
        options,
        custom: true,
        required: false,
        kind: 'string',
        ...(answer ? { answer } : {}),
      };
    })
    .filter(Boolean);
  if (!questions.length) return null;
  return { title: 'Questions', questions };
}

function typeId(part, messageId) {
  if (typeof part.id === 'string' && part.id) return part.id;
  if (typeof part.call_id === 'string' && part.call_id) return part.call_id;
  return messageId ? `${messageId}:${typeof part.name === 'string' ? part.name : 'tool'}` : null;
}

/**
 * Where OpenCode keeps its local service password. The canonical location is
 * ~/.config/opencode/service.json on every platform; on Windows some builds
 * have used the app-data folders as well, so try those if the canonical file
 * is absent. An explicit --opencode-service path is respected on its own.
 */
export function opencodeServiceFiles(
  config = {},
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
) {
  const explicit = String(config.opencodeServiceFile ?? '').trim();
  if (explicit) return [explicit];
  const files = [path.join(home, '.config', 'opencode', 'service.json')];
  if (platform === 'win32') {
    const appData = env.APPDATA || '';
    const localAppData = env.LOCALAPPDATA || '';
    if (appData) files.push(path.join(appData, 'opencode', 'service.json'));
    if (appData) files.push(path.join(appData, 'rune-opencode.stable', 'service.json'));
    if (localAppData) files.push(path.join(localAppData, 'opencode', 'service.json'));
    if (home) files.push(path.join(home, '.opencode', 'service.json'));
  }
  return [...new Set(files)];
}

export function createOpencode(config = {}, log = console) {
  const serviceFiles = opencodeServiceFiles(config);
  const explicitUrl = (config.opencodeUrl || process.env.OPENCODE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const explicitPassword = config.opencodePassword || process.env.OPENCODE_PASSWORD || null;

  let connection = null; // { base, auth }
  let discovering = null;
  let failedAt = 0;
  let announced = false;
  const sessions = { at: 0, list: [] };
  // Whether the service has ever answered with a list. A failure before that
  // must not be cached as a fresh empty answer.
  let listed = false;
  const messages = new Map(); // id -> { at, data }
  const inflightMessages = new Map(); // id -> Promise (one service read per chat)
  const marks = new Map(); // session id -> time.updated
  const pendingChats = new Set();

  function password() {
    if (explicitPassword) return explicitPassword;
    for (const serviceFile of serviceFiles) {
      try {
        const saved = JSON.parse(fs.readFileSync(serviceFile, 'utf8'));
        if (typeof saved.password === 'string' && saved.password) return saved.password;
      } catch {
        /* try the next known location */
      }
    }
    return null;
  }

  function scanPorts() {
    return new Promise((resolve) => {
      const done = (ports) => resolve(ports);
      try {
        if (process.platform === 'win32') {
          // OpenCode's service normally runs as opencode-cli.exe or
          // opencode.exe, but on some installs it is a node/bun wrapper whose
          // command line mentions opencode. Look for both, without probing
          // every listener on the machine.
          const script = [
            '$pids = @(Get-CimInstance Win32_Process -Filter "Name like \'opencode%\'" | ForEach-Object { $_.ProcessId })',
            'if ($pids.Count -eq 0) {',
            '  $pids = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -notmatch \'^(powershell|pwsh|cmd|conhost)\\.exe$\' -and $_.CommandLine -and $_.CommandLine -match \'opencode\' } | ForEach-Object { $_.ProcessId })',
            '}',
            'if ($pids.Count -gt 0) {',
            '  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $pids -contains $_.OwningProcess } | Select-Object -ExpandProperty LocalPort -Unique',
            '}',
          ].join('\n');
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', script],
            { windowsHide: true, timeout: 12_000 },
            (err, stdout) => {
              if (err) return done([]);
              done(
                String(stdout)
                  .split(/\s+/)
                  .map(Number)
                  .filter((n) => n > 0 && n < 65536),
              );
            },
          );
        } else {
          execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 3000 }, (err, stdout) => {
            if (err) return done([]);
            const ports = new Set();
            for (const line of String(stdout).split('\n')) {
              if (!/opencode/i.test(line)) continue;
              const m = /:(\d+)\s+\(LISTEN\)/.exec(line) || /:(\d+)$/.exec(line.trim());
              if (m) ports.add(Number(m[1]));
            }
            done([...ports]);
          });
        }
      } catch {
        done([]);
      }
    });
  }

  async function getJson(base, pathname, auth, timeout) {
    const res = await fetch(base + pathname, {
      headers: { authorization: auth, accept: 'application/json' },
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) throw new Error(`opencode ${res.status} on ${pathname}`);
    return res.json();
  }

  async function discover() {
    if (connection) return connection;
    const now = Date.now();
    if (now - failedAt < REDISCOVER_MS) return null;
    if (discovering) return discovering;
    discovering = (async () => {
      const secret = password();
      if (!secret) return null;
      const auth = `Basic ${Buffer.from(`opencode:${secret}`).toString('base64')}`;
      const bases = [];
      if (explicitUrl) bases.push(explicitUrl);
      else {
        // Default ports are tried first so the usual install connects
        // immediately; the process/port scan is only a fallback for builds
        // that picked another port.
        for (const port of [28894, 4096]) {
          const base = `http://127.0.0.1:${port}`;
          if (!bases.includes(base)) bases.push(base);
        }
      }
      const tried = new Set();
      const attempt = async (list) => {
        for (const base of list) {
          if (tried.has(base)) continue;
          tried.add(base);
          try {
            const info = await getJson(base, '/api/info', auth, 1500);
            if (info && typeof info === 'object') {
              connection = { base, auth };
              log.log(`[opencode] connected to ${base} (version ${info.version ?? '?'})`);
              return connection;
            }
          } catch {
            /* try the next candidate */
          }
        }
        return null;
      };
      let found = await attempt(bases);
      if (!found && !explicitUrl) {
        const scanned = [];
        for (const port of await scanPorts()) {
          const base = `http://127.0.0.1:${port}`;
          if (!tried.has(base)) scanned.push(base);
        }
        found = await attempt(scanned);
      }
      if (found) return found;
      failedAt = Date.now();
      if (!announced) {
        announced = true;
        log.log('[opencode] no OpenCode service found; serving Claude sessions only');
      }
      return null;
    })().finally(() => {
      discovering = null;
    });
    return discovering;
  }

  async function api(method, pathname, body, timeoutMs = REQUEST_TIMEOUT_MS) {
    const link = await discover();
    if (!link) {
      const err = new Error('OpenCode is not running (or has no service password)');
      err.statusCode = 503;
      throw err;
    }
    const headers = { authorization: link.auth, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(link.base + pathname, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // The service went away (the desktop quit or restarted on a new port):
      // drop the address and let the next look rediscover it.
      connection = null;
      failedAt = 0;
      const e = new Error('OpenCode is not reachable');
      e.statusCode = 503;
      throw e;
    }
    if (res.status === 401) {
      connection = null;
      const err = new Error('OpenCode rejected its saved password');
      err.statusCode = 502;
      throw err;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      const err = new Error(`OpenCode request failed (${res.status})${detail ? `: ${detail.slice(0, 160)}` : ''}`);
      err.statusCode = res.status === 404 || res.status === 400 || res.status === 409 ? res.status : 502;
      throw err;
    }
    // Form replies and other commands answer 204 with no body.
    if (res.status === 204) return {};
    // fetch() resolves as soon as the headers arrive and the body is read
    // under the same abort signal. A timeout or a cut connection while reading
    // a huge page must come back as a clean 503, not a raw DOMException that
    // the server turns into a 500 and the phone cannot retry sensibly.
    try {
      return await res.json();
    } catch {
      const err = new Error('OpenCode response timed out or was cut short');
      err.statusCode = 503;
      throw err;
    }
  }

  function toPublic(item, active) {
    const busyAt = num(item?.time?.busy);
    const idleAt = num(item?.time?.idle);
    // /api/session/active knows which runs are really still going; time.busy
    // can stay set after a turn ends without a matching idle stamp.
    const busy = active === undefined ? busyAt > 0 && busyAt > idleAt : Boolean(active);
    const id = String(item?.id ?? '');
    const parentId =
      typeof item?.parentID === 'string' && item.parentID
        ? `opencode:${item.parentID}`
        : null;
    return {
      sessionId: `opencode:${id}`,
      parentId,
      pid: null,
      name:
        typeof item?.title === 'string' && item.title.trim()
          ? item.title.trim().slice(0, 120)
          : 'OpenCode session',
      cwd: typeof item?.location?.directory === 'string' ? item.location.directory : null,
      status: busy ? 'busy' : 'idle',
      kind: 'opencode',
      entrypoint: 'opencode',
      startedAt: num(item?.time?.created) || null,
      hostSessionId: null,
      hasInbox: false,
      inbound: null,
    };
  }

  /**
   * Which OpenCode sessions have a run in flight. The active map is tiny
   * (a few session ids); when this service build does not offer it, null
   * tells refresh to fall back to the per-session time stamps.
   */
  async function activeRuns() {
    try {
      const body = await api('GET', '/api/session/active');
      const data = body?.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
      const running = new Set();
      for (const [id, info] of Object.entries(data)) {
        if (!id) continue;
        if (info && typeof info === 'object' && typeof info.type === 'string') {
          if (info.type === 'running') running.add(id);
        } else if (info) {
          running.add(id);
        }
      }
      return running;
    } catch {
      return null;
    }
  }

  /**
   * The shape of the message a run is still writing, from the newest page of
   * the session. The service does not move a session's time.updated while a
   * run streams its reasoning, text and tool calls, so this signature is what
   * tells the watcher that the chat grew and the phone has something to fetch.
   * Only the newest message is fetched: one assistant message can already be
   * hundreds of KB, and the previous page of 20 cost megabytes per tick.
   */
  async function busySignature(id) {
    const page = await api(
      'GET',
      `/api/session/${encodeURIComponent(id)}/message?limit=1&order=desc`,
    );
    const data = Array.isArray(page?.data) ? page.data : [];
    for (const message of data) {
      if (message?.type !== 'assistant') continue;
      const parts = Array.isArray(message.content) ? message.content : [];
      return (
        `${message.id}#` +
        parts
          .map((part) => {
            const text = typeof part?.text === 'string' ? part.text.length : 0;
            const state = part?.state && typeof part.state === 'object' ? part.state : {};
            const status = typeof state.status === 'string' ? state.status : '';
            const out = typeof state.output === 'string' ? state.output.length : 0;
            return `${part?.type}:${text}:${status}:${out}`;
          })
          .join(',')
      );
    }
    return '';
  }

  /**
   * Picks the sessions the phone lists: the newest roots (threads with no
   * parent) plus every subagent of those roots that came back in the page.
   * Subagents are not roots of their own, so they must not use up the root
   * slots or be left behind when their parent is shown.
   */
  function selectSessions(items) {
    const byId = new Map(items.map((item) => [String(item?.id ?? ''), item]));
    const parentOf = (item) => {
      const id = item?.parentID;
      return typeof id === 'string' && id ? id : null;
    };
    const chosen = new Set();
    let roots = 0;
    for (const item of items) {
      const id = String(item?.id ?? '');
      const parent = parentOf(item);
      // An orphan whose parent was not in this page is treated as a root so
      // it cannot vanish from the list.
      if (parent && byId.has(parent)) continue;
      if (roots >= MAX_SESSIONS) break;
      chosen.add(id);
      roots += 1;
    }
    // Include descendants of chosen roots (subagents and their own children).
    let grew = true;
    while (grew) {
      grew = false;
      for (const item of items) {
        const id = String(item?.id ?? '');
        if (chosen.has(id)) continue;
        const parent = parentOf(item);
        if (parent && chosen.has(parent)) {
          chosen.add(id);
          grew = true;
        }
      }
    }
    return items.filter((item) => chosen.has(String(item?.id ?? '')));
  }

  async function refresh(maxAge = LIST_TTL_MS) {
    // An empty list is a real answer from the service and is cached like any
    // other; asking again every tick would be a tight poll of the service.
    if (Date.now() - sessions.at < maxAge) return sessions.list;
    let page;
    try {
      page = await api('GET', '/api/session?limit=50&order=desc&archived=false');
    } catch (err) {
      // Keep the last good list: one timeout must not drop every OpenCode row
      // from the phone's list or 404 a chat that is still open on it. A
      // service that has never answered is different — stamping its empty
      // list as fresh would turn one hiccup at startup into "no such live
      // session" for every OpenCode request in the cache window.
      if (listed) sessions.at = Date.now();
      throw err;
    }
    const items = Array.isArray(page?.data) ? page.data : [];
    const recent = items.slice(0, 50);
    const running = await activeRuns();
    // A root is busy while it or anything below it runs: subagents are
    // sessions of their own and their work belongs to the parent the phone
    // lists. A service without the active route falls back to time stamps.
    const runningIds = new Set();
    if (running === null) {
      for (const item of items) {
        const id = String(item?.id ?? '');
        const busyAt = num(item?.time?.busy);
        const idleAt = num(item?.time?.idle);
        if (busyAt > 0 && busyAt > idleAt) runningIds.add(id);
      }
    } else {
      for (const id of running) runningIds.add(id);
    }
    const parentOf = new Map();
    for (const item of items) {
      const id = String(item?.id ?? '');
      const parent =
        typeof item?.parentID === 'string' && item.parentID ? item.parentID : null;
      if (parent) parentOf.set(id, parent);
    }
    // An active run can sit on a subagent older than the newest page; ask the
    // service for its record (and its ancestors', if needed) so the parent
    // root still shows the work.
    const known = new Set(items.map((item) => String(item?.id ?? '')));
    const findParent = async (id) => {
      let cur = id;
      let hops = 0;
      while (cur && hops < 16) {
        if (known.has(cur) || parentOf.has(cur)) break;
        let record = null;
        try {
          const body = await api('GET', `/api/session/${encodeURIComponent(cur)}`);
          record = body?.data && typeof body.data === 'object' ? body.data : null;
        } catch {
          record = null;
        }
        if (!record) break;
        const parent =
          typeof record.parentID === 'string' && record.parentID ? record.parentID : null;
        if (!parent) break;
        parentOf.set(cur, parent);
        cur = parent;
        hops += 1;
      }
    };
    await Promise.all(
      [...runningIds]
        .filter((id) => !known.has(id) && !parentOf.has(id))
        .map((id) => findParent(id)),
    );
    const busyIds = new Set(runningIds);
    for (const id of [...runningIds]) {
      let cur = parentOf.get(id);
      let hops = 0;
      while (cur && hops < 32 && !busyIds.has(cur)) {
        busyIds.add(cur);
        cur = parentOf.get(cur);
        hops += 1;
      }
    }
    // Ask each running session for its newest message at once. Awaiting them
    // one by one let a slow /message stall the whole watcher tick for seconds
    // per session. Only the run's own session is asked: its subagents report
    // their growth under their own ids.
    const checks = recent.map(async (item) => {
      const id = String(item?.id ?? '');
      const updated = num(item?.time?.updated);
      if (!runningIds.has(id)) return { id, mark: String(updated) };
      try {
        return { id, mark: `${updated}:${await busySignature(id)}` };
      } catch {
        // The service hiccupped; keep the last mark and look again next tick.
        return null;
      }
    });
    for (const check of await Promise.all(checks)) {
      if (!check) continue;
      const prev = marks.get(check.id);
      if (prev !== undefined && check.mark !== prev) pendingChats.add(`opencode:${check.id}`);
      marks.set(check.id, check.mark);
    }
    // Sessions end; their marks would otherwise accumulate for the life of
    // the process.
    if (marks.size) {
      const live = new Set(items.map((item) => String(item?.id ?? '')));
      for (const id of marks.keys()) if (!live.has(id)) marks.delete(id);
    }
    sessions.at = Date.now();
    sessions.list = selectSessions(items).map((item) =>
      toPublic(item, busyIds.has(String(item?.id ?? ''))),
    );
    listed = true;
    return sessions.list;
  }

  async function listSessions() {
    try {
      return await refresh();
    } catch {
      // The last good list still describes what the phone is looking at.
      return sessions.list;
    }
  }

  /**
   * Public session for an id the phone already knows, even when the list does
   * not carry it. A subagent opened from its parent's tool card can be older
   * than the newest page or outside the root budget, and its chat must still
   * load.
   */
  async function sessionById(id) {
    const listed = sessions.list.find((s) => s.sessionId === `opencode:${id}`);
    if (listed) return listed;
    try {
      const body = await api('GET', `/api/session/${encodeURIComponent(id)}`);
      const item = body?.data && typeof body.data === 'object' ? body.data : null;
      if (!item || String(item.id ?? '') !== id) return null;
      const running = await activeRuns();
      return toPublic(item, running === null ? undefined : running.has(id));
    } catch {
      return null;
    }
  }

  function drainChats() {
    const out = [...pendingChats];
    pendingChats.clear();
    return out;
  }

  async function fetchMessages(id) {
    const cached = messages.get(id);
    if (cached && Date.now() - cached.at < MESSAGE_TTL_MS) return cached.data;
    // A chat can be asked for twice at once (the opening pull and the first
    // chat event, or two open screens). Sharing the read matters for huge
    // chats, where the service spends tens of seconds serializing one page.
    const running = inflightMessages.get(id);
    if (running) return running;
    const task = loadMessages(id).finally(() => {
      if (inflightMessages.get(id) === task) inflightMessages.delete(id);
    });
    inflightMessages.set(id, task);
    return task;
  }

  async function loadMessages(id) {
    const collected = [];
    let cursor = null;
    let pages = 0;
    do {
      const query = cursor
        ? `limit=${PAGE_SIZE}&cursor=${encodeURIComponent(cursor)}`
        : `limit=${PAGE_SIZE}&order=asc`;
      const page = await api(
        'GET',
        `/api/session/${encodeURIComponent(id)}/message?${query}`,
        undefined,
        MESSAGE_TIMEOUT_MS,
      );
      const data = Array.isArray(page?.data) ? page.data : [];
      collected.push(...data);
      cursor = data.length === PAGE_SIZE && page?.cursor?.next ? page.cursor.next : null;
      pages += 1;
    } while (cursor && pages < MAX_PAGES);
    // A session longer than the walk: make sure the newest page is present so
    // the live end of the chat is complete, then keep the list in time order.
    if (cursor) {
      try {
        const tail = await api(
          'GET',
          `/api/session/${encodeURIComponent(id)}/message?limit=${PAGE_SIZE}&order=desc`,
          undefined,
          MESSAGE_TIMEOUT_MS,
        );
        const newer = Array.isArray(tail?.data) ? tail.data : [];
        const seen = new Set(collected.map((m) => m?.id));
        for (const m of newer) if (!seen.has(m?.id)) collected.push(m);
      } catch {
        /* best effort */
      }
    }
    const seen = new Set();
    const data = collected
      .filter((m) => {
        const key = m?.id;
        if (!key) return false;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) =>
        (num(a?.time?.created) || num(a?.time?.updated)) -
        (num(b?.time?.created) || num(b?.time?.updated)),
      );
    messages.set(id, { at: Date.now(), data });
    if (messages.size > 24) {
      const oldest = [...messages.entries()]
        .sort((a, b) => a[1].at - b[1].at)
        .slice(0, messages.size - 24);
      for (const [key] of oldest) messages.delete(key);
    }
    return data;
  }

  /** The session's current transcript as app entries, oldest first. */
  async function transcript(id, { offset = 0, limit = 300, before = 0 } = {}) {
    const [data, pending] = await Promise.all([
      fetchMessages(id),
      // Forms are the question tool's pending asks. A service that predates
      // the form API must still serve a transcript, so this is best effort.
      api('GET', `/api/session/${encodeURIComponent(id)}/form`)
        .then((body) => (Array.isArray(body?.data) ? body.data : []))
        .catch(() => []),
    ]);
    const list = sessions.list.find((s) => s.sessionId === `opencode:${id}`);
    const cwd = typeof list?.cwd === 'string' ? list.cwd : null;
    // While a run is in flight its newest assistant message is still growing.
    // It is served like any other entry: the app replaces an entry it already
    // holds when the content changed, so the phone follows the run live
    // instead of freezing until the turn ends.
    const entries = data.map((message) => entryOf(message, cwd)).filter(Boolean);
    // A question tool part is just a tool call in the message stream. The
    // form it created is the useful card, so hide the raw call and its result
    // and add the pending question as the app's own ask block. Without this
    // the phone showed "Question" as an unknown tool and the prompt was lost.
    const asks = pending.map(askOfForm).filter(Boolean);
    if (asks.length) {
      const hidden = new Set();
      for (const entry of entries) {
        for (const block of entry.blocks ?? []) {
          if (
            block.type === 'tool_use' &&
            typeof block.name === 'string' &&
            block.name.toLowerCase() === 'question'
          ) {
            if (block.id) hidden.add(block.id);
          }
        }
      }
      for (const entry of entries) {
        entry.blocks = (entry.blocks ?? []).filter((block) => {
          if (block.type === 'tool_use' && String(block.name).toLowerCase() === 'question') return false;
          if (block.type === 'tool_result' && block.id && hidden.has(block.id)) return false;
          return true;
        });
      }
      for (const ask of asks) {
        entries.push({
          uuid: `form:${ask.formId}`,
          role: 'assistant',
          text: 'Questions',
          blocks: [{ type: 'ask', id: ask.formId, ask }],
          ts: new Date().toISOString(),
          isMeta: false,
        });
      }
      // An entry whose only block was the hidden question call is empty now.
      for (let i = entries.length - 1; i >= 0; i--) {
        if (!entries[i].blocks?.length && !entries[i].text) entries.splice(i, 1);
      }
    }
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
        plan: null,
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
        plan: null,
        inbound: null,
      };
    }
    const from = Math.max(0, Math.min(Math.trunc(offset) || 0, total));
    const page = entries.slice(from, from + cap);
    const nextOffset = from + page.length;
    // More entries are waiting behind this page; the phone pulls again right
    // away instead of waiting for the next chat event to finish catching up.
    const more = nextOffset < total;
    // A reader that is up to date is sent the newest assistant message once
    // more. While the run is in flight that message keeps growing — text,
    // tool calls, their results — and the app replaces it in place on every
    // pull. Without this the slice past the end is empty and the phone would
    // see nothing new until the whole turn ended, which made a working
    // OpenCode session look frozen on the phone. The next offset counts the
    // real page only, so the repeated row never shifts pagination.
    if (nextOffset >= total) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].role !== 'assistant') continue;
        if (!page.includes(entries[i])) page.push(entries[i]);
        break;
      }
    }
    return {
      entries: page,
      nextOffset,
      beforeOffset: -1,
      size: total,
      more,
      plan: null,
      inbound: null,
    };
  }

  /** One inline image, by the ref a transcript block carried. */
  async function image(id, ref) {
    const match = IMAGE_REF.exec(String(ref ?? ''));
    if (!match) throw httpError(400, 'invalid image ref');
    const [, messageId, partIndex, contentIndex] = match;
    const data = await fetchMessages(id);
    const message = data.find((m) => m?.id === messageId);
    if (!message) throw httpError(404, 'image not found');
    const part = Array.isArray(message.content) ? message.content[Number(partIndex)] : null;
    const target = contentIndex === undefined
      ? part
      : part && Array.isArray(part.state?.content)
        ? part.state.content[Number(contentIndex)]
        : null;
    const found = imagePart(target);
    if (!found) throw httpError(415, 'this image cannot be shown');
    if (Math.ceil(found.data.length * 3 / 4) > MAX_IMAGE_BYTES + 16) {
      throw httpError(413, 'image is larger than 8 MB');
    }
    return found;
  }

  async function send(id, text) {
    const message = String(text ?? '').trim();
    if (!message) {
      const err = new Error('text is required');
      err.statusCode = 400;
      throw err;
    }
    await api('POST', `/api/session/${encodeURIComponent(id)}/prompt`, { text: message });
    // Reading it back right away refills the chat the phone is looking at.
    messages.delete(id);
    return { delivery: 'direct' };
  }

  async function interrupt(id) {
    const result = await api(
      'POST',
      `/api/session/${encodeURIComponent(id)}/interrupt`,
      {},
    );
    sessions.at = 0;
    messages.delete(id);
    pendingChats.add(id);
    return { ok: true, interrupted: Boolean(result?.interrupted) };
  }

  /** Answers a pending question form the way the OpenCode app does. */
  async function answer(id, formId, values) {
    const form = String(formId ?? '').trim();
    if (!form) {
      const err = new Error('form is required');
      err.statusCode = 400;
      throw err;
    }
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      const err = new Error('answer must be an object');
      err.statusCode = 400;
      throw err;
    }
    await api(
      'POST',
      `/api/session/${encodeURIComponent(id)}/form/${encodeURIComponent(form)}/reply`,
      { answer: values },
    );
    // The question result is written into the session on the computer; the
    // next transcript read must not serve the cached pre-answer message list.
    messages.delete(id);
    pendingChats.add(id);
    return { ok: true };
  }

  async function projects() {
    const list = await api('GET', '/api/project');
    const rows = (Array.isArray(list) ? list : [])
      .map((item) => ({
        directory: typeof item?.canonical === 'string' ? item.canonical : '',
        active:
          num(item?.time?.active) || num(item?.time?.updated) || num(item?.time?.created) || 0,
      }))
      .filter((item) => item.directory && fs.existsSync(item.directory));
    const seen = new Set();
    const unique = [];
    for (const item of rows.sort((a, b) => b.active - a.active)) {
      const key = process.platform === 'win32' ? item.directory.toLowerCase() : item.directory;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(item);
      if (unique.length >= 30) break;
    }
    return unique;
  }

  async function createSession({ directory, title }) {
    const payload = { location: { directory } };
    if (title) payload.title = title;
    const res = await api('POST', '/api/session', payload);
    const item = res?.data;
    if (!item?.id) {
      const err = new Error('OpenCode did not return a session');
      err.statusCode = 502;
      throw err;
    }
    // The next session-list read must include the new row immediately.
    sessions.at = 0;
    return toPublic(item);
  }

  async function ping() {
    try {
      await refresh(0);
      return true;
    } catch {
      return false;
    }
  }

  return {
    listSessions,
    sessionById,
    drainChats,
    transcript,
    image,
    send,
    interrupt,
    answer,
    projects,
    createSession,
    ping,
  };
}
