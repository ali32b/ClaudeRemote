import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.mjs';
import { createCodex } from '../src/codex.mjs';
import { createCodexQueueClient, CodexQueueError } from '../src/codex-app-server.mjs';

/**
 * Codex Desktop keeps every thread as an append-only rollout JSONL. These
 * tests build a tiny rollout (including a fork file) in a temporary
 * CODEX_HOME and run the real bridge over it. Sending is exercised with an
 * injected execFile, so the real codex CLI and the user's own threads are
 * never touched.
 */

const TOKEN = 'codex-test-pairing-token';
const UUID = '11111111-2222-3333-4444-555555555555';
const FORK_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SESSION = `codex:${UUID}`;
const BASE = Date.now() - 60_000;
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMAGE_URI = `data:image/png;base64,${PNG}`;

let stateDir;
let codexDir;
let baseFile;
let forkFile;
let app;
let baseUrl;
let execMode = 'ok';
const execCalls = [];
let spawnMode = 'ok';
const spawnCalls = [];
let queueMode = 'ok';
const queueCalls = [];
const queueItems = [];
let queueSeq = 0;
let queueDrainAfterLists = 0;

function quietLog() {
  return { log() {}, error() {} };
}

function tempDir(prefix = 'cr-codex-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function record(type, ordinal, payload) {
  return `${JSON.stringify({
    timestamp: new Date(BASE + ordinal * 1000).toISOString(),
    ordinal,
    type,
    payload,
  })}\n`;
}

function meta(ordinal) {
  return record('session_meta', ordinal, {
    session_id: UUID,
    cwd: 'C:\\Work\\Demo',
    timestamp: new Date(BASE).toISOString(),
    originator: 'Codex Desktop',
    source: 'vscode',
  });
}

function userMessage(ordinal, text, provenance = 'user') {
  return record('response_item', ordinal, {
    type: 'message',
    id: `msg-${ordinal}`,
    role: 'user',
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: {
      content_item_metadata: [{ provenance: { type: provenance } }],
    },
  });
}

function assistantMessage(ordinal, text) {
  return record('response_item', ordinal, {
    type: 'message',
    id: `msg-${ordinal}`,
    role: 'assistant',
    content: [{ type: 'output_text', text }],
    phase: 'commentary',
  });
}

function task(ordinal, type, turnId = `turn-${ordinal}`) {
  return record('event_msg', ordinal, { type, turn_id: turnId });
}

function call(ordinal, name, callId, args) {
  return record('response_item', ordinal, {
    type: 'function_call',
    name,
    arguments: JSON.stringify(args),
    call_id: callId,
  });
}

function result(ordinal, callId, output) {
  return record('response_item', ordinal, {
    type: 'function_call_output',
    call_id: callId,
    output,
  });
}

function seedThreads() {
  const day = path.join(codexDir, 'sessions', '2026', '12', '16');
  fs.mkdirSync(day, { recursive: true });
  baseFile = path.join(day, `rollout-2026-12-16T00-00-00-${UUID}.jsonl`);
  forkFile = path.join(day, `rollout-2026-12-16T00-00-00-${UUID}_${FORK_ID}.jsonl`);

  const patch = [
    '*** Begin Patch',
    '*** Add File: C:\\Work\\Demo\\src\\new.js',
    '+export const x = 1;',
    '*** End Patch',
  ].join('\n');

  const base = [
    meta(0),
    userMessage(1, '<environment_context>harness context</environment_context>', 'harness'),
    record('response_item', 2, {
      type: 'message',
      id: 'msg-user',
      role: 'user',
      content: [
        { type: 'input_text', text: 'hello codex' },
        { type: 'input_image', image_url: IMAGE_URI },
      ],
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: [
          { provenance: { type: 'user' } },
          { provenance: { type: 'user' } },
        ],
      },
    }),
    task(3, 'task_started'),
    record('response_item', 4, {
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'Weighing options' }],
    }),
    assistantMessage(5, 'working on it'),
    call(6, 'exec_command', 'call-1', { cmd: 'echo hi' }),
    result(
      7,
      'call-1',
      'Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nhi\n',
    ),
    call(8, 'update_plan', 'plan-1', {
      plan: [
        { step: 'Inspect', status: 'completed' },
        { step: 'Build', status: 'in_progress' },
      ],
    }),
    result(9, 'plan-1', 'Plan updated'),
    record('response_item', 10, {
      type: 'custom_tool_call',
      name: 'apply_patch',
      call_id: 'patch-1',
      input: patch,
    }),
    record('response_item', 11, {
      type: 'custom_tool_call_output',
      call_id: 'patch-1',
      output: 'Success. Updated the following files:\nA src/new.js',
    }),
    call(12, 'view_image', 'call-img', { path: 'C:\\Work\\Demo\\shot.png' }),
    result(13, 'call-img', [
      { type: 'input_text', text: 'shot' },
      { type: 'input_image', image_url: IMAGE_URI },
    ]),
    call(14, 'exec_command', 'call-err', { cmd: 'false' }),
    result(
      15,
      'call-err',
      'Chunk ID: def\nWall time: 0.2 seconds\nProcess exited with code 2\nOutput:\nboom\n',
    ),
    assistantMessage(16, 'done'),
    task(17, 'task_complete'),
  ];
  fs.writeFileSync(baseFile, base.join(''));

  // A fork file shares the thread id and carries only the tail from its first
  // record. The open task at the end keeps the thread busy until the test
  // completes it.
  const fork = [
    meta(18),
    assistantMessage(19, 'fork answer'),
    task(20, 'task_started'),
  ];
  fs.writeFileSync(forkFile, fork.join(''));
  // Windows can hold an open rollout's mtime at its creation time. Busy must
  // come from the newest record, so make both files look two hours old and
  // still expect the thread to read as working.
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(baseFile, old, old);
  fs.utimesSync(forkFile, old, old);

  fs.writeFileSync(
    path.join(codexDir, 'session_index.jsonl'),
    `${JSON.stringify({ id: UUID, thread_name: 'Codex Demo', updated_at: BASE })}\n`,
  );
}

function fakeExec(command, args, options, callback) {
  execCalls.push({ command, args, options });
  if (execMode === 'enoent') {
    const err = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
    callback(err, '', '');
    return;
  }
  if (execMode === 'timeout') {
    callback(Object.assign(new Error('killed'), { killed: true }), '', '');
    return;
  }
  if (execMode === 'failure') {
    callback(
      Object.assign(new Error('exit 1'), { code: 1 }),
      '',
      'failed to read thread: no rollout found',
    );
    return;
  }
  callback(null, '', '');
}

function fakeSpawn(command, args, options) {
  const child = new EventEmitter();
  const call = { command, args, options, stdin: '', child };
  spawnCalls.push(call);
  child.stdin = {
    on() {},
    end(chunk) {
      call.stdin += String(chunk ?? '');
    },
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  if (spawnMode === 'enoent') {
    queueMicrotask(() => {
      child.emit(
        'error',
        Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }),
      );
    });
  } else if (spawnMode === 'lock') {
    queueMicrotask(() => {
      child.stderr.emit('data', Buffer.from('thread is locked by another writer'));
      child.emit('exit', 1, null);
    });
  } else if (spawnMode === 'lock-late') {
    setTimeout(() => {
      child.stderr.emit(
        'data',
        Buffer.from('thread-store conflict: thread already has an active writer'),
      );
      child.emit('exit', 1, null);
    }, 2500);
  } else if (spawnMode === 'started') {
    setTimeout(() => {
      child.stdout.emit(
        'data',
        Buffer.from(`${JSON.stringify({ type: 'thread.started', thread_id: UUID })}\n`),
      );
    }, 30);
  } else if (spawnMode === 'failure') {
    queueMicrotask(() => {
      child.stderr.emit('data', Buffer.from('no rollout found'));
      child.emit('exit', 1, null);
    });
  } else {
    queueMicrotask(() => child.emit('exit', 0, null));
  }
  return child;
}

function resetQueue() {
  queueMode = 'ok';
  queueCalls.length = 0;
  queueItems.length = 0;
  queueSeq = 0;
  queueDrainAfterLists = 0;
}

function queueModeError() {
  if (queueMode === 'unavailable') {
    return new CodexQueueError('unavailable', 'Codex app-server is not installed');
  }
  if (queueMode === 'unsupported') {
    return new CodexQueueError('unsupported', 'Method not found', { rpcCode: -32601 });
  }
  if (queueMode === 'uncertain') {
    return new CodexQueueError('uncertain', 'Codex app-server did not answer thread/queue/add in time');
  }
  if (queueMode === 'failure') {
    return new CodexQueueError('failed', 'no rollout found');
  }
  return null;
}

const fakeQueueClient = {
  async list(threadId, { cursor = null, limit = 100 } = {}) {
    queueCalls.push({ op: 'list', threadId, cursor, limit });
    const err = queueModeError();
    if (err) throw err;
    if (queueDrainAfterLists > 0) {
      queueDrainAfterLists -= 1;
      if (queueDrainAfterLists === 0) queueItems.length = 0;
    }
    return {
      data: queueItems.map((item) => ({
        ...item,
        input: Array.isArray(item.input) ? item.input.map((part) => ({ ...part })) : [],
      })),
      nextCursor: null,
    };
  },
  async add(threadId, text) {
    queueCalls.push({ op: 'add', threadId, text });
    const err = queueModeError();
    if (err) throw err;
    const item = {
      id: `queued-${++queueSeq}`,
      clientUserMessageId: `client-${queueSeq}`,
      input: [{ type: 'text', text, text_elements: [] }],
    };
    queueItems.push(item);
    return { queuedSubmission: item };
  },
  async update(threadId, queuedId, input) {
    queueCalls.push({ op: 'update', threadId, queuedId, input });
    const err = queueModeError();
    if (err) throw err;
    const item = queueItems.find((row) => row.id === queuedId);
    if (!item) throw new CodexQueueError('failed', 'queued message not found');
    item.input = input;
    return { queuedSubmission: item };
  },
  async delete(threadId, queuedId) {
    queueCalls.push({ op: 'delete', threadId, queuedId });
    const err = queueModeError();
    if (err) throw err;
    const at = queueItems.findIndex((row) => row.id === queuedId);
    if (at < 0) return { deleted: false };
    queueItems.splice(at, 1);
    return { deleted: true };
  },
  close() {},
};

function unavailableQueueClient() {
  const fail = async () => {
    throw new CodexQueueError('unavailable', 'app-server not available');
  };
  return { list: fail, add: fail, update: fail, delete: fail, close() {} };
}

async function getJson(target, init = {}) {
  const res = await fetch(`${baseUrl}${target}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json();
  return { res, body };
}

before(async () => {
  stateDir = tempDir();
  codexDir = path.join(stateDir, 'codex');
  seedThreads();
  app = await startServer(
    {
      host: '127.0.0.1',
      port: 0,
      name: 'Codex Studio',
      stateDir,
      token: TOKEN,
      claudeDir: path.join(stateDir, 'claude'),
      codexDir,
      opencodeServiceFile: path.join(stateDir, 'no-opencode-service.json'),
      requireSigned: false,
      pairRemote: false,
    },
    quietLog(),
    {
      codex: {
        execFile: fakeExec,
        spawn: fakeSpawn,
        codexBin: 'codex',
        queueClient: fakeQueueClient,
        queueStartWaitMs: 150,
      },
    },
  );
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('a Codex thread appears beside Claude and OpenCode sessions', async () => {
  const { res, body } = await getJson('/api/sessions');
  assert.equal(res.status, 200);
  const session = body.sessions.find((s) => s.sessionId === SESSION);
  assert.ok(session, 'the thread is listed');
  assert.equal(session.kind, 'codex');
  assert.equal(session.entrypoint, 'codex');
  assert.equal(session.name, 'Codex Demo');
  assert.equal(session.cwd, 'C:\\Work\\Demo');
  assert.equal(session.status, 'busy');
  assert.equal(session.hasInbox, false);
  assert.equal(session.inbound, null);

  const one = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}`);
  assert.equal(one.res.status, 200);
  assert.equal(one.body.session.kind, 'codex');
  assert.equal(one.body.session.name, 'Codex Demo');

  const missing = await getJson('/api/sessions/codex%3Anope');
  assert.equal(missing.res.status, 404);
});

test('the rollout maps to the app transcript shape', async () => {
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/transcript?offset=0&limit=200`,
  );
  assert.equal(res.status, 200);
  assert.equal(body.size, 10);
  assert.equal(body.plan, null, 'a plan from an earlier, finished turn is stale');
  assert.equal(body.inbound, null);

  const text = JSON.stringify(body.entries);
  assert.equal(text.includes('environment_context'), false, 'harness turns are filtered');
  assert.equal(text.includes('Plan updated'), false, 'plan results are hidden');

  const user = body.entries.find((entry) => entry.role === 'user');
  assert.equal(user.text, 'hello codex');
  assert.deepEqual(
    user.blocks.map((block) => block.type),
    ['text', 'image'],
  );
  assert.equal(user.blocks[1].ref, '2.1');
  assert.equal(user.blocks[1].mime, 'image/png');

  assert.ok(body.entries.some((entry) => entry.blocks?.[0]?.type === 'thinking'));
  assert.ok(
    body.entries.some((entry) =>
      entry.blocks?.some((block) => block.type === 'tool_use' && block.plan),
    ),
  );

  const exec = body.entries.find((entry) =>
    entry.blocks?.some((block) => block.type === 'tool_use' && block.id === 'call-1'),
  );
  assert.ok(exec);
  assert.equal(exec.blocks[0].name, 'Bash');
  assert.equal(exec.blocks[0].text, 'echo hi');
  assert.equal(exec.blocks[1].type, 'tool_result');
  assert.equal(exec.blocks[1].text.trim(), 'hi');
  assert.notEqual(exec.blocks[1].error, true);

  const failed = body.entries.find((entry) =>
    entry.blocks?.some((block) => block.type === 'tool_use' && block.id === 'call-err'),
  );
  assert.ok(failed);
  assert.equal(failed.blocks[1].error, true);
  assert.equal(failed.blocks[1].text.trim(), 'boom');

  const edit = body.entries.find((entry) =>
    entry.blocks?.some((block) => block.edit),
  );
  assert.ok(edit);
  assert.equal(edit.blocks[0].edit.path, 'src/new.js');
  assert.equal(edit.blocks[0].edit.created, true);
  assert.equal(edit.blocks[0].edit.added, 1);
  assert.equal(edit.blocks[0].edit.removed, 0);

  const pictured = body.entries.find((entry) =>
    entry.blocks?.some((block) => block.id === 'call-img'),
  );
  assert.ok(pictured);
  assert.ok(pictured.blocks.some((block) => block.type === 'image' && block.ref === '13.1'));

  assert.ok(body.entries.some((entry) => entry.text === 'fork answer'));
});

test('inline images load only when a block asks for them', async () => {
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/image?ref=${encodeURIComponent('2.1')}`,
  );
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mime, 'image/png');
  assert.equal(body.data, PNG);

  const bad = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/image?ref=not-a-ref`,
  );
  assert.equal(bad.res.status, 400);
});

test('entry paging walks the thread forwards and backwards', async () => {
  const first = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/transcript?offset=0&limit=2`,
  );
  assert.equal(first.res.status, 200);
  assert.equal(first.body.entries.length, 2);
  assert.equal(first.body.nextOffset, 2);
  assert.equal(first.body.more, true);

  const next = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/transcript?offset=2&limit=2`,
  );
  assert.equal(next.body.entries.length, 2);
  assert.equal(next.body.nextOffset, 4);

  const older = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/transcript?before=4&limit=2`,
  );
  assert.equal(older.body.entries.length, 2);
  assert.equal(older.body.beforeOffset, 2);

  const live = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/transcript?offset=-1&limit=3`,
  );
  assert.equal(live.body.entries.length, 3);
  assert.equal(live.body.nextOffset, 10);
  assert.ok(live.body.entries.some((entry) => entry.text === 'fork answer'));
});

test('a prompt goes through codex queue with the thread id', async () => {
  resetQueue();
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  hello from phone  ' }),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.delivery, 'queued');
  assert.equal(body.inbound, null);
  assert.equal(body.queueSupported, true);
  assert.deepEqual(body.queue, [
    { id: 'queued-1', text: 'hello from phone', canEdit: true },
  ]);
  const added = queueCalls.find((call) => call.op === 'add');
  assert.ok(added, 'the official app-server queue add is used');
  assert.equal(added.threadId, UUID);
  assert.equal(added.text, 'hello from phone');
  assert.equal(execCalls.length, 0);
});

test('queued messages can be listed, edited and deleted', async () => {
  resetQueue();
  queueItems.push({
    id: 'queued-keep',
    input: [
      { type: 'text', text: 'original', text_elements: [] },
      { type: 'localImage', path: 'C:\\tmp\\shot.png' },
    ],
  });

  const listed = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/queue`);
  assert.equal(listed.res.status, 200);
  assert.equal(listed.body.ok, true);
  assert.equal(listed.body.supported, true);
  assert.deepEqual(listed.body.items, [
    { id: 'queued-keep', text: 'original\n[image: shot.png]', canEdit: true },
  ]);

  const edited = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/queue/${encodeURIComponent('queued-keep')}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  updated  ' }),
    },
  );
  assert.equal(edited.res.status, 200);
  assert.equal(edited.body.ok, true);
  assert.deepEqual(edited.body.items, [
    { id: 'queued-keep', text: 'updated\n[image: shot.png]', canEdit: true },
  ]);
  const updateCall = queueCalls.find((call) => call.op === 'update');
  assert.deepEqual(updateCall.input, [
    { type: 'text', text: 'updated', text_elements: [] },
    { type: 'localImage', path: 'C:\\tmp\\shot.png' },
  ]);

  const removed = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/queue/${encodeURIComponent('queued-keep')}`,
    { method: 'DELETE' },
  );
  assert.equal(removed.res.status, 200);
  assert.equal(removed.body.ok, true);
  assert.deepEqual(removed.body.items, []);
  assert.ok(
    queueCalls.some((call) => call.op === 'delete' && call.queuedId === 'queued-keep'),
  );

  const gone = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/queue/${encodeURIComponent('queued-keep')}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'nope' }),
    },
  );
  assert.equal(gone.res.status, 404);
  assert.match(gone.body.error, /no longer waiting/);
  resetQueue();
});

test('a missing or broken codex CLI becomes a useful HTTP error', async () => {
  resetQueue();
  queueMode = 'unavailable';
  execMode = 'enoent';
  let response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(response.res.status, 503);
  assert.match(response.body.error, /Codex app was not found/);

  queueMode = 'uncertain';
  execMode = 'ok';
  response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(response.res.status, 502);
  assert.match(response.body.error, /did not answer in time/);
  assert.match(response.body.error, /may already be queued/);

  queueMode = 'failure';
  response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(response.res.status, 502);
  assert.match(response.body.error, /no rollout found/);

  resetQueue();
  execMode = 'ok';
  response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '   ' }),
  });
  assert.equal(response.res.status, 400);
});

test('an older Codex without queue controls falls back to the CLI queue', async () => {
  resetQueue();
  queueMode = 'unsupported';
  execMode = 'ok';
  execCalls.length = 0;
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'legacy fallback' }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, {
    ok: true,
    delivery: 'queued',
    inbound: null,
    queue: [],
    queueSupported: false,
  });
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].args, [
    'queue',
    '--thread',
    UUID,
    '--message',
    'legacy fallback',
  ]);
  resetQueue();
});

test('a queued submission that starts immediately is reported as delivered', async () => {
  resetQueue();
  queueDrainAfterLists = 1;
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'starts now' }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, {
    ok: true,
    delivery: 'direct',
    inbound: null,
    queue: [],
    queueSupported: true,
  });
  resetQueue();
});

test('a finished turn turns the thread idle again', async () => {
  fs.appendFileSync(forkFile, task(21, 'task_complete'));
  const { res, body } = await getJson('/api/sessions');
  assert.equal(res.status, 200);
  const session = body.sessions.find((s) => s.sessionId === SESSION);
  assert.equal(session.status, 'idle');
});

test('an idle thread resumes through codex exec with the prompt on stdin', async () => {
  spawnMode = 'ok';
  spawnCalls.length = 0;
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  continue from phone  ' }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, delivery: 'direct', inbound: null });
  assert.equal(spawnCalls.length, 1);
  const call = spawnCalls[0];
  assert.equal(call.command, 'codex');
  assert.deepEqual(call.args, [
    'exec',
    'resume',
    UUID,
    '--skip-git-repo-check',
    '--json',
    '-',
  ]);
  assert.equal(call.options.cwd, 'C:\\Work\\Demo');
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.detached, true);
  assert.equal(path.resolve(call.options.env.CODEX_HOME), path.resolve(codexDir));
  assert.equal(call.stdin, 'continue from phone\n');
});

test('a locked resume falls back to codex queue', async () => {
  resetQueue();
  spawnMode = 'lock';
  spawnCalls.length = 0;
  execCalls.length = 0;
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'queued fallback' }),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.delivery, 'queued');
  assert.equal(body.inbound, null);
  assert.equal(body.queueSupported, true);
  assert.deepEqual(body.queue.map((item) => item.text), ['queued fallback']);
  assert.equal(spawnCalls.length, 1);
  assert.equal(execCalls.length, 0);
  const added = queueCalls.find((call) => call.op === 'add');
  assert.equal(added.threadId, UUID);
  assert.equal(added.text, 'queued fallback');
});

test('an idle lock fallback is reported as delivered when Codex starts it right away', async () => {
  resetQueue();
  spawnMode = 'lock';
  spawnCalls.length = 0;
  execCalls.length = 0;
  queueDrainAfterLists = 2;
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'idle starts now' }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, {
    ok: true,
    delivery: 'direct',
    inbound: null,
    queue: [],
    queueSupported: true,
  });
  assert.equal(spawnCalls.length, 1);
  assert.equal(execCalls.length, 0);
  assert.ok(queueCalls.some((call) => call.op === 'add' && call.text === 'idle starts now'));
  resetQueue();
});

test('a lock conflict reported after startup still falls back to codex queue', async () => {
  resetQueue();
  spawnMode = 'lock-late';
  spawnCalls.length = 0;
  execCalls.length = 0;
  const started = Date.now();
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'late lock fallback' }),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.delivery, 'queued');
  assert.equal(body.inbound, null);
  assert.equal(body.queueSupported, true);
  assert.deepEqual(body.queue.map((item) => item.text), ['late lock fallback']);
  assert.ok(Date.now() - started >= 2400, 'the bridge waited for the writer-lock error');
  assert.equal(spawnCalls.length, 1);
  assert.equal(execCalls.length, 0);
  const added = queueCalls.find((call) => call.op === 'add');
  assert.equal(added.threadId, UUID);
  assert.equal(added.text, 'late lock fallback');
  spawnMode = 'ok';
});

test('a started resume reports success early and blocks a second prompt', async () => {
  spawnMode = 'started';
  spawnCalls.length = 0;
  execCalls.length = 0;
  const started = Date.now();
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'started turn' }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, delivery: 'direct', inbound: null });
  assert.ok(Date.now() - started < 2000, 'stdout marks the turn as started');
  assert.equal(spawnCalls.length, 1);

  // Once the headless turn writes to the rollout the thread reads as busy,
  // but queueing behind it would strand the prompt: no app-server is watching
  // that queue. The second prompt must still be refused.
  fs.appendFileSync(forkFile, task(22, 'task_started'));
  const second = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'too soon' }),
    },
  );
  assert.equal(second.res.status, 409);
  assert.match(second.body.error, /still working/);
  assert.equal(spawnCalls.length, 1);
  assert.equal(execCalls.length, 0, 'nothing was queued behind the headless turn');
  fs.appendFileSync(forkFile, task(23, 'task_complete'));

  spawnCalls[0].child.emit('exit', 0, null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  spawnMode = 'ok';
});

test('resume reports missing CLI and startup failures clearly', async () => {
  spawnMode = 'enoent';
  let response = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    },
  );
  assert.equal(response.res.status, 503);
  assert.match(response.body.error, /Codex app was not found/);

  spawnMode = 'failure';
  response = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    },
  );
  assert.equal(response.res.status, 502);
  assert.match(response.body.error, /no rollout found/);
  spawnMode = 'ok';
});

test('a growing rollout is announced as a chat change once', async () => {
  const root = tempDir('cr-codex-change-');
  try {
    const day = path.join(root, 'sessions', '2026', '12', '16');
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-2026-12-16T00-00-00-${UUID}.jsonl`);
    fs.writeFileSync(file, meta(0) + userMessage(1, 'hello') + assistantMessage(2, 'first'));

    const codex = createCodex({ codexDir: root }, quietLog());
    const first = await codex.listSessions();
    assert.equal(first.length, 1);
    assert.deepEqual(codex.drainChats(), [], 'the first look only seeds');

    fs.appendFileSync(file, assistantMessage(3, 'second'));
    const second = await codex.listSessions();
    assert.equal(second.length, 1);
    assert.deepEqual(codex.drainChats(), [SESSION]);
    assert.deepEqual(codex.drainChats(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('large rollouts list from head and tail, then parse in full on open', async () => {
  const root = tempDir('cr-codex-large-');
  try {
    const day = path.join(root, 'sessions', '2026', '12', '16');
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-2026-12-16T00-00-00-${UUID}.jsonl`);
    fs.writeFileSync(
      file,
      meta(0) +
        userMessage(1, 'hello big thread') +
        task(2, 'task_started', 'turn-1') +
        assistantMessage(3, 'working'),
    );

    // Force the summary path regardless of file size; on disk the threshold
    // is 2 MB per rollout.
    const codex = createCodex({ codexDir: root }, quietLog(), { summaryThresholdBytes: 0 });
    const listed = await codex.listSessions();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'hello big thread');
    assert.equal(listed[0].cwd, 'C:\\Work\\Demo');
    assert.equal(listed[0].startedAt, BASE);
    assert.equal(listed[0].status, 'busy');
    assert.equal(listed[0].compacting, false);
    assert.deepEqual(codex.drainChats(), [], 'the first look only seeds the mark');

    // Opening the chat parses the rollout in full, chunked; the transcript
    // matches what the synchronous small-file path produces.
    const page = await codex.transcript(UUID, { offset: -1, limit: 50 });
    assert.deepEqual(
      page.entries.map((entry) => entry.role),
      ['user', 'assistant'],
    );
    assert.equal(page.entries[0].text, 'hello big thread');
    assert.deepEqual(codex.drainChats(), [], 'a list look after opening sees no change');

    // The summary list stays live while the thread is parsed in full.
    fs.appendFileSync(file, task(4, 'task_complete', 'turn-1') + assistantMessage(5, 'done'));
    const next = await codex.listSessions();
    assert.equal(next[0].status, 'idle');
    assert.deepEqual(codex.drainChats(), [SESSION]);
    const after = await codex.transcript(UUID, { offset: -1, limit: 50 });
    assert.equal(after.entries.at(-1).text, 'done');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a rejected plan call never becomes the task list', async () => {
  const root = tempDir('cr-codex-plan-');
  try {
    const day = path.join(root, 'sessions', '2026', '12', '18');
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-2026-12-18T00-00-00-${UUID}.jsonl`);
    const rejected = (ordinal, callId, step) =>
      call(ordinal, 'update_plan', callId, { plan: [{ step, status: 'in_progress' }] }) +
      result(ordinal + 1, callId, 'unsupported call: update_plan');
    fs.writeFileSync(
      file,
      meta(0) + userMessage(1, 'hello') + rejected(2, 'plan-bad-1', 'Old work'),
    );

    const codex = createCodex({ codexDir: root }, quietLog());
    const first = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.equal(first.plan, null, 'a rejected plan is not a checklist');
    const firstText = JSON.stringify(first.entries);
    assert.equal(firstText.includes('Old work'), false, 'the rejected call is hidden');
    assert.equal(firstText.includes('unsupported call'), false, 'its result is hidden');

    // A plan the engine accepts still drives the task list while its turn runs.
    fs.appendFileSync(
      file,
      task(4, 'task_started') +
      call(5, 'update_plan', 'plan-ok', {
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Build', status: 'in_progress' },
        ],
      }) + result(6, 'plan-ok', 'Plan updated'),
    );
    const second = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.deepEqual(second.plan, {
      items: [
        { content: 'Inspect', status: 'completed' },
        { content: 'Build', status: 'in_progress' },
      ],
      scope: null,
    });

    // Another rejected call must not overwrite the accepted checklist.
    fs.appendFileSync(file, rejected(7, 'plan-bad-2', 'Phantom work'));
    const third = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.deepEqual(third.plan, second.plan);
    assert.equal(JSON.stringify(third.entries).includes('Phantom work'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the task list belongs to the running turn only', async () => {
  const root = tempDir('cr-codex-plan-turn-');
  try {
    const day = path.join(root, 'sessions', '2026', '12', '19');
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-2026-12-19T00-00-00-${UUID}.jsonl`);
    const plan = (ordinal, callId, steps) =>
      call(ordinal, 'update_plan', callId, { plan: steps }) +
      result(ordinal + 1, callId, 'Plan updated');
    fs.writeFileSync(
      file,
      meta(0) +
        userMessage(1, 'first turn') +
        task(2, 'task_started', 'turn-a') +
        plan(3, 'plan-a', [
          { step: 'Inspect', status: 'completed' },
          { step: 'Build', status: 'in_progress' },
        ]),
    );

    const codex = createCodex({ codexDir: root }, quietLog());
    const live = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.deepEqual(live.plan, {
      items: [
        { content: 'Inspect', status: 'completed' },
        { content: 'Build', status: 'in_progress' },
      ],
      scope: null,
    });

    // The turn ends: whatever is left in the checklist is no longer live.
    fs.appendFileSync(file, task(5, 'task_complete', 'turn-a'));
    const ended = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.equal(ended.plan, null, 'a finished turn leaves no live task list');

    // A later turn starts without calling update_plan: the old plan stays gone.
    fs.appendFileSync(file, userMessage(6, 'second turn') + task(7, 'task_started', 'turn-b'));
    const next = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.equal(next.plan, null, 'the previous turn’s plan does not carry over');

    // The new turn’s own plan replaces it.
    fs.appendFileSync(
      file,
      plan(8, 'plan-b', [
        { step: 'Research', status: 'completed' },
        { step: 'Write tests', status: 'in_progress' },
      ]),
    );
    const fresh = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.deepEqual(fresh.plan, {
      items: [
        { content: 'Research', status: 'completed' },
        { content: 'Write tests', status: 'in_progress' },
      ],
      scope: null,
    });

    // A third turn starts while the second turn’s unfinished plan is still
    // the last one recorded; it must disappear immediately.
    fs.appendFileSync(file, task(10, 'task_started', 'turn-c'));
    const movedOn = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.equal(movedOn.plan, null, 'a new turn clears the previous plan');

    // Its own plan shows normally.
    fs.appendFileSync(file, plan(11, 'plan-c', [{ step: 'Ship', status: 'in_progress' }]));
    const third = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.deepEqual(third.plan, {
      items: [{ content: 'Ship', status: 'in_progress' }],
      scope: null,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the official app-server client speaks the documented queue protocol', async () => {
  const writes = [];
  let spawned = null;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {
    child.killed = true;
  };
  child.stdin = {
    on() {},
    write(chunk) {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        writes.push(message);
        let result = null;
        if (message.method === 'initialize') {
          result = {};
        } else if (message.method === 'thread/queue/list') {
          result = {
            data: [{ id: 'q1', input: [{ type: 'text', text: 'waiting' }] }],
            nextCursor: null,
          };
        } else if (message.method === 'thread/queue/add') {
          result = {
            queuedSubmission: { id: 'q2', input: message.params.input },
          };
        } else if (message.method === 'thread/queue/update') {
          result = {
            queuedSubmission: {
              id: message.params.queuedSubmissionId,
              input: message.params.input,
            },
          };
        } else if (message.method === 'thread/queue/delete') {
          result = { deleted: true };
        }
        if (result) {
          queueMicrotask(() => {
            child.stdout.emit(
              'data',
              Buffer.from(`${JSON.stringify({ id: message.id, result })}\n`),
            );
          });
        }
      }
    },
  };

  const client = createCodexQueueClient({
    codexBinary: {
      resolve: () => 'codex-test',
      next: () => null,
      remember() {},
    },
    root: 'C:\\temp\\codex-home',
    spawn: (command, args, options) => {
      spawned = { command, args, options };
      return child;
    },
    log: quietLog(),
  });
  try {
    const listed = await client.list(UUID);
    assert.deepEqual(listed.data, [
      { id: 'q1', input: [{ type: 'text', text: 'waiting' }] },
    ]);
    const added = await client.add(UUID, 'queued');
    assert.equal(added.queuedSubmission.id, 'q2');
    const updated = await client.update(UUID, 'q1', [
      { type: 'text', text: 'edited', text_elements: [] },
    ]);
    assert.equal(updated.queuedSubmission.input[0].text, 'edited');
    assert.deepEqual(await client.delete(UUID, 'q1'), { deleted: true });

    assert.equal(spawned.command, 'codex-test');
    assert.deepEqual(spawned.args, ['app-server', '--listen', 'stdio://']);
    assert.equal(spawned.options.windowsHide, true);
    assert.equal(
      path.resolve(spawned.options.env.CODEX_HOME),
      path.resolve('C:\\temp\\codex-home'),
    );
    const init = writes.find((message) => message.method === 'initialize');
    assert.equal(init.params.capabilities.experimentalApi, true);
    assert.ok(writes.some((message) => message.method === 'initialized'));
    const add = writes.find((message) => message.method === 'thread/queue/add');
    assert.equal(add.params.threadId, UUID);
    assert.equal(add.params.input[0].text, 'queued');
    assert.match(add.params.clientUserMessageId, /^[0-9a-f-]{36}$/);
    const update = writes.find((message) => message.method === 'thread/queue/update');
    assert.equal(update.params.queuedSubmissionId, 'q1');
    assert.equal(update.params.input[0].text, 'edited');
    const remove = writes.find((message) => message.method === 'thread/queue/delete');
    assert.equal(remove.params.threadId, UUID);
    assert.equal(remove.params.queuedSubmissionId, 'q1');
  } finally {
    client.close();
  }
  assert.equal(child.killed, true);
});

test('a prompt after a Codex auto-update retries with the newly installed package', async () => {
  const dir = tempDir('cr-codex-update-');
  try {
    const day = path.join(dir, 'sessions', '2026', '12', '18');
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(
      path.join(day, `rollout-2026-12-18T00-00-00-${UUID}.jsonl`),
      [meta(0), userMessage(1, 'hello'), task(2, 'task_started')].join(''),
    );

    const oldPackage = 'OpenAI.Codex_26.1212.5555.0_x64__aaaa';
    const newPackage = 'OpenAI.Codex_26.1215.2850.0_x64__bbbb';
    const oldPath = `C:\\Program Files\\WindowsApps\\${oldPackage}\\app\\resources\\codex.exe`;
    const newPath = `C:\\Program Files\\WindowsApps\\${newPackage}\\app\\resources\\codex.exe`;
    const packagesKey =
      'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
    let activePackage = oldPackage;
    let oldBroken = false;
    const tried = [];

    const codex = createCodex(
      { codexDir: dir },
      quietLog(),
      {
        platform: 'win32',
        env: {
          ProgramFiles: 'C:\\Program Files',
          LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
          Path: '',
        },
        // A removed package normally fails the pre-spawn existence check;
        // keep the old path "present" here to exercise the ENOENT retry too.
        existsSync: (file) => file === oldPath || file === newPath,
        execFileSync: (command) =>
          command === 'reg.exe' ? `${packagesKey}\\${activePackage}\r\n` : '',
        readdirSync: () => [],
        statSync: () => ({ mtimeMs: 0 }),
        execFile: (command, args, options, callback) => {
          tried.push(command);
          if (command === oldPath && oldBroken) {
            callback(Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }), '', '');
            return;
          }
          callback(null, '', '');
        },
        queueClient: unavailableQueueClient(),
      },
    );

    const first = await codex.send(UUID, 'first');
    assert.equal(first.delivery, 'queued');
    assert.deepEqual(tried, [oldPath]);

    // Codex auto-updates while the bridge is running: the registry now lists
    // the new WindowsApps package and launching the cached old one fails.
    oldBroken = true;
    activePackage = newPackage;
    const second = await codex.send(UUID, 'second');
    assert.equal(second.delivery, 'queued');
    assert.deepEqual(tried, [oldPath, oldPath, newPath]);

    // The working binary is remembered, so the next prompt goes straight to it.
    await codex.send(UUID, 'third');
    assert.deepEqual(tried, [oldPath, oldPath, newPath, newPath]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the session list keeps its order while a working thread appends tool steps', async () => {
  const root = tempDir('cr-codex-order-');
  const older = '22222222-2222-3333-4444-555555555555';
  const newer = '33333333-3333-4333-8444-555555555555';
  try {
    const day = path.join(root, 'sessions', '2026', '12', '18');
    fs.mkdirSync(day, { recursive: true });
    const olderFile = path.join(day, `rollout-2026-12-18T10-00-00-${older}.jsonl`);
    const newerFile = path.join(day, `rollout-2026-12-18T11-00-00-${newer}.jsonl`);
    // Ordinals set the record time (BASE + ordinal seconds): the newer thread
    // was prompted later, and both are busy.
    fs.writeFileSync(olderFile, meta(0) + userMessage(1, 'old task') + task(2, 'task_started'));
    fs.writeFileSync(newerFile, meta(0) + userMessage(5, 'fresh task') + task(6, 'task_started'));

    const codex = createCodex({ codexDir: root }, quietLog());
    const first = await codex.listSessions();
    assert.deepEqual(
      first.map((s) => s.sessionId),
      [`codex:${newer}`, `codex:${older}`],
      'ordered by the latest prompt',
    );

    // Tool steps land in the older thread with a newer timestamp. That is
    // work, not a new conversation: the order must not swap and churn the
    // whole session snapshot to the phone.
    fs.appendFileSync(olderFile, call(50, 'exec_command', 'call-order', { cmd: 'dir' }));
    const second = await codex.listSessions();
    assert.deepEqual(
      second.map((s) => s.sessionId),
      [`codex:${newer}`, `codex:${older}`],
      'a tool step does not reorder the list',
    );

    // A prompt in the older thread is what moves it to the top.
    fs.appendFileSync(olderFile, userMessage(60, 'next prompt'));
    const third = await codex.listSessions();
    assert.deepEqual(
      third.map((s) => s.sessionId),
      [`codex:${older}`, `codex:${newer}`],
      'a new prompt reorders the list',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function openEvents(query) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${baseUrl}/api/events${query}`);
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        headers: { authorization: `Bearer ${TOKEN}` },
      },
      (res) => {
        const events = [];
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let at;
          while ((at = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, at);
            buf = buf.slice(at + 2);
            const ev = /^event: (.*)$/m.exec(raw)?.[1];
            const dm = /^data: (.*)$/m.exec(raw)?.[1];
            if (ev && dm) events.push({ event: ev, data: JSON.parse(dm) });
          }
        });
        resolve({ req, events });
      },
    );
    req.on('error', () => {});
    req.end();
  });
}

async function waitFor(check, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('chat events go only to the stream watching that chat', async () => {
  const legacy = await openEvents('');
  const watching = await openEvents(`?chat=${encodeURIComponent(SESSION)}`);
  const listOnly = await openEvents('?chat=');
  try {
    // A fresh subscription is confirmed with one chat event for its chat, so
    // nothing that grew during the app's first transcript pull can be missed.
    await waitFor(
      () => watching.events.some((e) => e.event === 'chat'),
      2000,
      'the subscription confirmation',
    );

    fs.appendFileSync(forkFile, assistantMessage(22, 'one more line'));
    await waitFor(
      () => watching.events.filter((e) => e.event === 'chat').length >= 2,
      4000,
      'the watched chat update',
    );
    await waitFor(
      () => legacy.events.some((e) => e.event === 'chat' && e.data.sessionId === SESSION),
      4000,
      'the legacy chat update',
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      listOnly.events.some((e) => e.event === 'chat'),
      false,
      'a list-only stream receives no chat events',
    );
    assert.ok(
      watching.events
        .filter((e) => e.event === 'chat')
        .every((e) => e.data.sessionId === SESSION),
    );
  } finally {
    for (const stream of [legacy, watching, listOnly]) stream.req.destroy();
  }
});

test('queue changes reach only the stream watching that chat', async () => {
  resetQueue();
  const watching = await openEvents(`?chat=${encodeURIComponent(SESSION)}`);
  const other = await openEvents(`?chat=${encodeURIComponent('codex:other')}`);
  const listOnly = await openEvents('?chat=');
  try {
    await waitFor(
      () => watching.events.some((event) => event.event === 'chat'),
      2000,
      'the subscription confirmation',
    );

    queueItems.push({
      id: 'queued-watch',
      input: [{ type: 'text', text: 'before' }],
    });
    const edited = await getJson(
      `/api/sessions/${encodeURIComponent(SESSION)}/queue/${encodeURIComponent('queued-watch')}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'after' }),
      },
    );
    assert.equal(edited.res.status, 200);
    await waitFor(
      () =>
        watching.events.some(
          (event) =>
            event.event === 'queue' &&
            event.data.sessionId === SESSION &&
            event.data.items?.some((item) => item.text === 'after'),
        ),
      2000,
      'the queue update event',
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      other.events.some((event) => event.event === 'queue'),
      false,
      'another chat receives no queue events',
    );
    assert.equal(
      listOnly.events.some((event) => event.event === 'queue'),
      false,
      'a list-only stream receives no queue events',
    );
  } finally {
    for (const stream of [watching, other, listOnly]) stream.req.destroy();
    resetQueue();
  }
});

function fullQueueClient() {
  const calls = [];
  const queue = [];
  const listeners = {};
  let queueSeq = 0;
  let turnSeq = 0;
  return {
    calls,
    queue,
    listeners,
    async list(threadId) {
      calls.push({ op: 'list', threadId });
      return {
        data: queue.map((item) => ({
          ...item,
          input: Array.isArray(item.input) ? item.input.map((part) => ({ ...part })) : [],
        })),
        nextCursor: null,
      };
    },
    async add(threadId, text) {
      calls.push({ op: 'add', threadId, text });
      const item = {
        id: `queued-${++queueSeq}`,
        clientUserMessageId: `client-${queueSeq}`,
        input: [{ type: 'text', text, text_elements: [] }],
      };
      queue.push(item);
      return { queuedSubmission: item };
    },
    async update(threadId, queuedId, input) {
      calls.push({ op: 'update', threadId, queuedId, input });
      return { queuedSubmission: { id: queuedId, input } };
    },
    async delete(threadId, queuedId) {
      calls.push({ op: 'delete', threadId, queuedId });
      return { deleted: true };
    },
    async resumeThread(threadId, options) {
      calls.push({ op: 'resumeThread', threadId, options });
      return {};
    },
    async startTurn(threadId, text) {
      calls.push({ op: 'startTurn', threadId, text });
      return { turn: { id: `turn-owned-${++turnSeq}` } };
    },
    async steerTurn(threadId, expectedTurnId, text) {
      calls.push({ op: 'steerTurn', threadId, expectedTurnId, text });
      return {};
    },
    async interruptTurn(threadId, turnId) {
      calls.push({ op: 'interruptTurn', threadId, turnId });
      return {};
    },
    async unsubscribeThread(threadId) {
      calls.push({ op: 'unsubscribeThread', threadId });
      return {};
    },
    setListeners(next) {
      Object.assign(listeners, next);
    },
    close() {},
  };
}

function idleThread() {
  return meta(0) + userMessage(1, 'hello') + task(2, 'task_complete', 'turn-old');
}

function busyThread() {
  return meta(0) + userMessage(1, 'hello') + task(2, 'task_started', 'turn-current');
}

function codexFixture(thread, client, extra = {}) {
  const root = tempDir('cr-codex-turn-');
  const day = path.join(root, 'sessions', '2026', '12', '20');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-12-20T00-00-00-${UUID}.jsonl`);
  fs.writeFileSync(file, thread);
  const codex = createCodex(
    { codexDir: root },
    quietLog(),
    {
      queueClient: client,
      codexBin: 'codex-test',
      queueStartWaitMs: 0,
      execFile: (command, args, options, callback) => callback(null, '', ''),
      spawn: () => {
        throw new Error('unexpected legacy spawn');
      },
      ...extra,
    },
  );
  return {
    root,
    file,
    codex,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('fork records sort by time, dedupe copies and keep same-ordinal entries distinct', async () => {
  const root = tempDir('cr-codex-fork-');
  try {
    const day = path.join(root, 'sessions', '2026', '12', '20');
    fs.mkdirSync(day, { recursive: true });
    const baseFile = path.join(day, `rollout-2026-12-20T00-00-00-${UUID}.jsonl`);
    const forkFile = path.join(day, `rollout-2026-12-20T00-00-00-${UUID}_${FORK_ID}.jsonl`);
    const t0 = Date.now() - 20_000;
    const at = (type, ordinal, ms, payload) =>
      `${JSON.stringify({ timestamp: new Date(ms).toISOString(), ordinal, type, payload })}\n`;
    const metaAt = (ms) =>
      at('session_meta', 0, ms, {
        session_id: UUID,
        cwd: 'C:\\Work\\Fork',
        timestamp: new Date(ms).toISOString(),
        originator: 'Codex Desktop',
        source: 'vscode',
      });
    const messageAt = (ordinal, ms, role, text, id = `m-${ordinal}-${ms}`) =>
      at(
        'response_item',
        ordinal,
        ms,
        role === 'user'
          ? {
              type: 'message',
              id,
              role: 'user',
              content: [{ type: 'input_text', text }],
              internal_chat_message_metadata_passthrough: {
                content_item_metadata: [{ provenance: { type: 'user' } }],
              },
            }
          : {
              type: 'message',
              id,
              role: 'assistant',
              content: [{ type: 'output_text', text }],
              phase: 'commentary',
            },
      );
    const taskAt = (ordinal, ms, type, turnId) =>
      at('event_msg', ordinal, ms, { type, turn_id: turnId });

    const shared = messageAt(10, t0 + 3_000, 'assistant', 'shared history', 'shared-10');
    fs.writeFileSync(
      baseFile,
      metaAt(t0) +
        messageAt(1, t0 + 1_000, 'user', 'parent start') +
        taskAt(2, t0 + 2_000, 'task_started', 'turn-parent') +
        shared +
        messageAt(30, t0 + 6_000, 'assistant', 'older timestamp high ordinal') +
        taskAt(60, t0 + 7_000, 'turn_aborted', 'turn-parent'),
    );
    fs.writeFileSync(
      forkFile,
      metaAt(t0 + 8_000) +
        shared +
        messageAt(10, t0 + 3_000, 'assistant', 'same moment other answer', 'fork-10') +
        messageAt(9, t0 + 8_500, 'assistant', 'newer timestamp low ordinal') +
        taskAt(21, t0 + 9_000, 'task_started', 'turn-fork') +
        messageAt(22, t0 + 9_500, 'user', 'fork latest prompt'),
    );

    const codex = createCodex(
      { codexDir: root },
      quietLog(),
      { queueClient: fullQueueClient(), codexBin: 'codex-test' },
    );
    const sessions = await codex.listSessions();
    const session = sessions.find((s) => s.sessionId === `codex:${UUID}`);
    assert.equal(
      session.status,
      'busy',
      'the newer fork turn start wins over an older abort with a higher ordinal',
    );

    const { entries } = await codex.transcript(UUID, { offset: 0, limit: 100 });
    const texts = entries.map((entry) => entry.text);
    assert.deepEqual(texts, [
      'parent start',
      'shared history',
      'same moment other answer',
      'older timestamp high ordinal',
      'newer timestamp low ordinal',
      'fork latest prompt',
    ]);
    assert.equal(texts.filter((text) => text === 'shared history').length, 1);
    const ids = entries.map((entry) => entry.uuid);
    assert.equal(new Set(ids).size, ids.length, 'same-ordinal records get unique uuids');
    assert.ok(ids.includes('c10'));
    assert.ok(ids.includes('c10-2'));
    assert.ok(
      texts.indexOf('older timestamp high ordinal') <
        texts.indexOf('newer timestamp low ordinal'),
      'transcript follows timestamps rather than ordinals',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a rollout compaction pair becomes one completed compact entry', async () => {
  const root = tempDir('cr-codex-compact-rollout-');
  try {
    const day = path.join(root, 'sessions', '2026', '12', '20');
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-2026-12-20T00-00-00-${UUID}.jsonl`);
    const startedAt = BASE + 3_500;
    const completedAt = BASE + 4_000;
    fs.writeFileSync(
      file,
      meta(0) +
        userMessage(1, 'hello') +
        task(2, 'task_started', 'turn-c') +
        record('compacted', 3, {}) +
        record('event_msg', 4, {
          type: 'item_completed',
          turn_id: 'turn-c',
          started_at_ms: startedAt,
          completed_at_ms: completedAt,
          item: { type: 'ContextCompaction', id: 'cmp-1' },
        }),
    );
    const codex = createCodex(
      { codexDir: root },
      quietLog(),
      { queueClient: fullQueueClient(), codexBin: 'codex-test' },
    );
    const { entries } = await codex.transcript(UUID, { offset: 0, limit: 50 });
    const compacts = entries.filter((entry) =>
      entry.blocks?.some((block) => block.type === 'compact'),
    );
    assert.equal(compacts.length, 1, 'the rollout record and item event describe one compaction');
    const [compact] = compacts;
    assert.equal(compact.uuid, 'compact:cmp-1');
    assert.equal(compact.text, 'Conversation compacted');
    const block = compact.blocks.find((candidate) => candidate.type === 'compact');
    assert.equal(block.text, 'Conversation compacted');
    assert.deepEqual(block.compact, {
      trigger: 'auto',
      preTokens: null,
      postTokens: null,
      compacting: false,
      startedAtMs: startedAt,
      completedAtMs: completedAt,
      itemId: 'cmp-1',
    });
    const session = (await codex.listSessions()).find(
      (candidate) => candidate.sessionId === `codex:${UUID}`,
    );
    assert.equal(session.compacting, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('live compaction updates the divider and session status in place', async () => {
  const client = fullQueueClient();
  const fixture = codexFixture(busyThread(), client);
  try {
    const { codex, file } = fixture;
    const notify = (method, params) => {
      assert.equal(typeof client.listeners.onNotification, 'function');
      client.listeners.onNotification({ method, params });
    };
    const sessionOf = async () =>
      (await codex.listSessions()).find((candidate) => candidate.sessionId === `codex:${UUID}`);
    await codex.listSessions();
    assert.equal((await sessionOf()).compacting, false);
    codex.drainChats();

    const startedAt = Date.now();
    notify('item/started', {
      threadId: UUID,
      turnId: 'turn-current',
      item: { type: 'ContextCompaction', id: 'cmp-live' },
      startedAtMs: startedAt,
    });
    assert.deepEqual(codex.drainChats(), [`codex:${UUID}`]);
    let session = await sessionOf();
    assert.equal(session.status, 'busy');
    assert.equal(session.compacting, true, 'a running compaction is reported before it completes');

    let page = await codex.transcript(UUID, { offset: 0, limit: 50 });
    let live = page.entries.find((entry) =>
      entry.blocks?.some((block) => block.type === 'compact'),
    );
    assert.ok(live);
    let liveBlock = live.blocks.find((block) => block.type === 'compact');
    assert.equal(live.text, 'Compacting conversation…');
    assert.equal(liveBlock.compact.compacting, true);
    assert.equal(liveBlock.compact.itemId, 'cmp-live');
    assert.equal(liveBlock.compact.startedAtMs, startedAt);
    assert.equal(liveBlock.compact.completedAtMs, null);
    const sizeWhileCompacting = page.size;

    // A reader sitting at the end gets the same compact row back with the same
    // cursor, so the phone can replace its bubble in place when it finishes.
    let tail = await codex.transcript(UUID, { offset: sizeWhileCompacting, limit: 50 });
    assert.equal(tail.entries.length, 1);
    assert.equal(tail.entries[0].uuid, live.uuid);
    assert.equal(tail.nextOffset, sizeWhileCompacting);
    assert.equal(tail.more, false);

    const completedAt = startedAt + 500;
    notify('item/completed', {
      threadId: UUID,
      turnId: 'turn-current',
      item: { type: 'ContextCompaction', id: 'cmp-live' },
      startedAtMs: startedAt,
      completedAtMs: completedAt,
    });
    session = await sessionOf();
    assert.equal(session.compacting, false);
    assert.equal(session.status, 'busy', 'the turn itself is still running');

    tail = await codex.transcript(UUID, { offset: sizeWhileCompacting, limit: 50 });
    assert.equal(tail.entries.length, 1);
    assert.equal(tail.entries[0].uuid, live.uuid);
    assert.equal(tail.entries[0].text, 'Conversation compacted');
    liveBlock = tail.entries[0].blocks.find((block) => block.type === 'compact');
    assert.equal(liveBlock.compact.compacting, false);
    assert.equal(liveBlock.compact.completedAtMs, completedAt);
    assert.equal(tail.nextOffset, sizeWhileCompacting);
    assert.equal(tail.size, sizeWhileCompacting, 'the compact row never inflates pagination');

    // The rollout catches up with the same item: it must replace the live row,
    // not add a duplicate.
    fs.appendFileSync(
      file,
      record('event_msg', 3, {
        type: 'item_started',
        turn_id: 'turn-current',
        started_at_ms: startedAt,
        item: { type: 'ContextCompaction', id: 'cmp-live' },
      }) +
        record('event_msg', 4, {
          type: 'item_completed',
          turn_id: 'turn-current',
          started_at_ms: startedAt,
          completed_at_ms: completedAt,
          item: { type: 'ContextCompaction', id: 'cmp-live' },
        }),
    );
    page = await codex.transcript(UUID, { offset: 0, limit: 50 });
    const compacts = page.entries.filter((entry) =>
      entry.blocks?.some((block) => block.type === 'compact'),
    );
    assert.equal(compacts.length, 1, 'rollout and live compaction are the same divider');
    assert.equal(compacts[0].text, 'Conversation compacted');
    assert.equal(compacts[0].blocks[0].compact.compacting, false);
    assert.equal(compacts[0].blocks[0].compact.itemId, 'cmp-live');
  } finally {
    fixture.cleanup();
  }
});

test('a follow-up to a bridge-owned turn steers the running turn', async () => {
  const client = fullQueueClient();
  const fixture = codexFixture(idleThread(), client);
  try {
    const first = await fixture.codex.send(UUID, 'first');
    assert.deepEqual(first, { delivery: 'direct', resumed: true });
    assert.deepEqual(
      client.calls.map((call) => call.op),
      ['resumeThread', 'startTurn'],
    );
    assert.deepEqual(client.calls[0], {
      op: 'resumeThread',
      threadId: UUID,
      options: { excludeTurns: true },
    });
    assert.equal(client.calls[1].text, 'first');

    const second = await fixture.codex.send(UUID, 'steer me');
    assert.deepEqual(second, { delivery: 'steered' });
    assert.deepEqual(
      client.calls.find((call) => call.op === 'steerTurn'),
      {
        op: 'steerTurn',
        threadId: UUID,
        expectedTurnId: 'turn-owned-1',
        text: 'steer me',
      },
    );
    assert.equal(
      client.calls.some((call) => call.op === 'add'),
      false,
      'a confirmed steer is not also queued',
    );
  } finally {
    fixture.cleanup();
  }
});

test('a failed steer falls back to the queue while an uncertain steer is not retried', async () => {
  const client = fullQueueClient();
  const fixture = codexFixture(idleThread(), client);
  try {
    await fixture.codex.send(UUID, 'first');
    client.steerTurn = async (threadId, expectedTurnId, text) => {
      client.calls.push({ op: 'steerTurn', threadId, expectedTurnId, text });
      throw new CodexQueueError('failed', 'steer rejected');
    };
    const queued = await fixture.codex.send(UUID, 'fallback');
    assert.equal(queued.delivery, 'queued');
    assert.deepEqual(
      queued.queue.map((item) => item.text),
      ['fallback'],
    );
    assert.equal(client.calls.filter((call) => call.op === 'add').length, 1);
    assert.equal(client.calls.filter((call) => call.op === 'steerTurn').length, 1);

    client.steerTurn = async (threadId, expectedTurnId, text) => {
      client.calls.push({ op: 'steerTurn', threadId, expectedTurnId, text });
      throw new CodexQueueError('uncertain', 'steer timed out');
    };
    const addsBefore = client.calls.filter((call) => call.op === 'add').length;
    await assert.rejects(
      () => fixture.codex.send(UUID, 'maybe steered'),
      (err) => err.statusCode === 502 && /did not confirm the steer/.test(err.message),
    );
    assert.equal(
      client.calls.filter((call) => call.op === 'add').length,
      addsBefore,
      'an uncertain steer must not be queued again',
    );
  } finally {
    fixture.cleanup();
  }
});

test('an idle start falls back to the queue on a lock and to legacy resume when turns are unsupported', async () => {
  {
    const client = fullQueueClient();
    client.resumeThread = async (threadId, options) => {
      client.calls.push({ op: 'resumeThread', threadId, options });
      throw new CodexQueueError('failed', 'thread is locked by another writer');
    };
    const fixture = codexFixture(idleThread(), client);
    try {
      const result = await fixture.codex.send(UUID, 'locked start');
      assert.equal(result.delivery, 'queued');
      assert.equal(result.queueSupported, true);
      assert.deepEqual(
        result.queue.map((item) => item.text),
        ['locked start'],
      );
      assert.equal(client.calls.some((call) => call.op === 'startTurn'), false);
      assert.equal(client.calls.filter((call) => call.op === 'add').length, 1);
    } finally {
      fixture.cleanup();
    }
  }

  {
    const client = fullQueueClient();
    client.resumeThread = async (threadId, options) => {
      client.calls.push({ op: 'resumeThread', threadId, options });
      throw new CodexQueueError('unsupported', 'Method not found', { rpcCode: -32601 });
    };
    const spawnCalls = [];
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end() {} };
    child.unref = () => {};
    const spawn = (command, args, options) => {
      spawnCalls.push({ command, args, options });
      queueMicrotask(() => {
        child.stdout.emit(
          'data',
          Buffer.from(`${JSON.stringify({ type: 'thread.started', thread_id: UUID })}\n`),
        );
        child.emit('exit', 0, null);
      });
      return child;
    };
    const fixture = codexFixture(idleThread(), client, { spawn });
    try {
      const result = await fixture.codex.send(UUID, 'legacy start');
      assert.deepEqual(result, { delivery: 'direct', resumed: true });
      assert.equal(client.calls.some((call) => call.op === 'startTurn'), false);
      assert.equal(spawnCalls.length, 1);
      assert.deepEqual(spawnCalls[0].args.slice(0, 4), [
        'exec',
        'resume',
        UUID,
        '--skip-git-repo-check',
      ]);
    } finally {
      fixture.cleanup();
    }
  }

  {
    const client = fullQueueClient();
    client.startTurn = async (threadId, text) => {
      client.calls.push({ op: 'startTurn', threadId, text });
      throw new CodexQueueError('unsupported', 'Method not found', { rpcCode: -32601 });
    };
    let spawned = 0;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end() {} };
    child.unref = () => {};
    const spawn = () => {
      spawned += 1;
      queueMicrotask(() => {
        child.stdout.emit(
          'data',
          Buffer.from(`${JSON.stringify({ type: 'thread.started', thread_id: UUID })}\n`),
        );
        child.emit('exit', 0, null);
      });
      return child;
    };
    const fixture = codexFixture(idleThread(), client, { spawn });
    try {
      const result = await fixture.codex.send(UUID, 'legacy after turn start');
      assert.deepEqual(result, { delivery: 'direct', resumed: true });
      assert.equal(spawned, 1);
      assert.ok(
        client.calls.some(
          (call) => call.op === 'unsubscribeThread' && call.threadId === UUID,
        ),
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test('turn completion keeps ownership for queued follow-ups and adopts the next turn', async () => {
  const client = fullQueueClient();
  const fixture = codexFixture(idleThread(), client);
  try {
    const { codex } = fixture;
    const sessionOf = async () =>
      (await codex.listSessions()).find((candidate) => candidate.sessionId === `codex:${UUID}`);
    const first = await codex.send(UUID, 'first');
    assert.deepEqual(first, { delivery: 'direct', resumed: true });
    client.steerTurn = async (threadId, expectedTurnId, text) => {
      client.calls.push({ op: 'steerTurn', threadId, expectedTurnId, text });
      throw new CodexQueueError('unsupported', 'Method not found', { rpcCode: -32601 });
    };
    const queued = await codex.send(UUID, 'queued while running');
    assert.equal(queued.delivery, 'queued');
    assert.equal(client.calls.filter((call) => call.op === 'add').length, 1);

    const notify = (method, params) => client.listeners.onNotification({ method, params });
    const listsBefore = client.calls.filter((call) => call.op === 'list').length;
    notify('turn/completed', { threadId: UUID, turn: { id: 'turn-owned-1' } });
    await waitFor(
      () => client.calls.filter((call) => call.op === 'list').length > listsBefore,
      2000,
      'the settle queue check',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      client.calls.some((call) => call.op === 'unsubscribeThread'),
      false,
      'ownership stays loaded while the queue has waiting items',
    );
    assert.equal((await sessionOf()).status, 'idle');

    notify('turn/started', { threadId: UUID, turn: { id: 'turn-owned-2' } });
    client.queue.length = 0;
    client.steerTurn = async (threadId, expectedTurnId, text) => {
      client.calls.push({ op: 'steerTurn', threadId, expectedTurnId, text });
      return {};
    };
    const steered = await codex.send(UUID, 'steer the adopted turn');
    assert.equal(steered.delivery, 'steered');
    assert.equal(client.calls.at(-1).expectedTurnId, 'turn-owned-2');
    assert.equal((await sessionOf()).status, 'busy');

    notify('turn/completed', { threadId: UUID, turn: { id: 'turn-owned-2' } });
    await waitFor(
      () => client.calls.some((call) => call.op === 'unsubscribeThread'),
      2000,
      'the empty queue to settle and unsubscribe',
    );
  } finally {
    fixture.cleanup();
  }
});

test('stopping a bridge-owned turn interrupts it and clears a live compaction', async () => {
  const client = fullQueueClient();
  const fixture = codexFixture(idleThread(), client);
  try {
    const { codex } = fixture;
    const sessionOf = async () =>
      (await codex.listSessions()).find((candidate) => candidate.sessionId === `codex:${UUID}`);
    await codex.send(UUID, 'work');
    client.listeners.onNotification({
      method: 'item/started',
      params: {
        threadId: UUID,
        turnId: 'turn-owned-1',
        item: { type: 'ContextCompaction', id: 'cmp-stop' },
        startedAtMs: Date.now(),
      },
    });
    assert.equal((await sessionOf()).compacting, true);

    const result = await codex.stop(UUID);
    assert.deepEqual(result, { ok: true, interrupted: true });
    assert.deepEqual(
      client.calls.find((call) => call.op === 'interruptTurn'),
      { op: 'interruptTurn', threadId: UUID, turnId: 'turn-owned-1' },
    );
    assert.equal((await sessionOf()).compacting, false);
    await waitFor(
      () => client.calls.some((call) => call.op === 'unsubscribeThread'),
      2000,
      'unsubscribe after stop',
    );
    assert.equal((await sessionOf()).status, 'idle');
    assert.deepEqual(await codex.stop(UUID), { ok: true, interrupted: false });
  } finally {
    fixture.cleanup();
  }
});

test('stop reports unsupported, uncertain and failed interrupts clearly', async () => {
  for (const [kind, status, pattern] of [
    ['unsupported', 501, /cannot stop bridge-owned turns/],
    ['uncertain', 502, /did not confirm the stop/],
    ['failed', 502, /could not stop the turn/],
  ]) {
    const client = fullQueueClient();
    const fixture = codexFixture(idleThread(), client);
    try {
      await fixture.codex.send(UUID, 'work');
      client.interruptTurn = async (threadId, turnId) => {
        client.calls.push({ op: 'interruptTurn', threadId, turnId });
        if (kind === 'unsupported') {
          throw new CodexQueueError('unsupported', 'Method not found', { rpcCode: -32601 });
        }
        if (kind === 'uncertain') throw new CodexQueueError('uncertain', 'timed out');
        throw new CodexQueueError('failed', 'turn not found');
      };
      await assert.rejects(
        () => fixture.codex.stop(UUID),
        (err) => err.statusCode === status && pattern.test(err.message),
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test('stopping a Desktop-hosted Codex turn is refused instead of touching the desktop process', async () => {
  const client = fullQueueClient();
  let spawned = 0;
  let executed = 0;
  const fixture = codexFixture(busyThread(), client, {
    spawn: () => {
      spawned += 1;
      throw new Error('should not spawn');
    },
    execFile: () => {
      executed += 1;
      throw new Error('should not exec');
    },
  });
  try {
    await assert.rejects(
      () => fixture.codex.stop(UUID),
      (err) => err.statusCode === 409 && /owned by Codex Desktop/.test(err.message),
    );
    assert.equal(spawned, 0);
    assert.equal(executed, 0);
    assert.equal(client.calls.some((call) => call.op === 'interruptTurn'), false);
    const session = (await fixture.codex.listSessions()).find(
      (candidate) => candidate.sessionId === `codex:${UUID}`,
    );
    assert.equal(session.status, 'busy');
  } finally {
    fixture.cleanup();
  }
});

test('the stop route and steered delivery flow through the HTTP API', async () => {
  const root = tempDir('cr-codex-http-');
  const stateDir = path.join(root, 'state');
  const codexDir = path.join(root, 'codex');
  const day = path.join(codexDir, 'sessions', '2026', '12', '20');
  fs.mkdirSync(day, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-20T00-00-00-${UUID}.jsonl`), idleThread());
  const client = fullQueueClient();
  const server = await startServer(
    {
      host: '127.0.0.1',
      port: 0,
      name: 'Codex HTTP',
      stateDir,
      token: TOKEN,
      claudeDir: path.join(root, 'claude'),
      codexDir,
      opencodeServiceFile: path.join(root, 'no-opencode-service.json'),
      requireSigned: false,
      pairRemote: false,
    },
    quietLog(),
    {
      codex: {
        queueClient: client,
        codexBin: 'codex-test',
        queueStartWaitMs: 0,
        spawn: () => {
          throw new Error('unexpected spawn');
        },
        execFile: (command, args, options, callback) => callback(null, '', ''),
      },
    },
  );
  const base = `http://127.0.0.1:${server.server.address().port}`;
  const post = async (target, body) => {
    const res = await fetch(`${base}${target}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    const sessionPath = `/api/sessions/${encodeURIComponent(SESSION)}`;
    const started = await post(`${sessionPath}/message`, { text: 'start' });
    assert.equal(started.status, 200);
    assert.equal(started.body.delivery, 'direct');

    const steered = await post(`${sessionPath}/message`, { text: 'steer from phone' });
    assert.equal(steered.status, 200);
    assert.equal(steered.body.delivery, 'steered');
    assert.equal(client.calls.filter((call) => call.op === 'steerTurn').length, 1);

    const stopped = await post(`${sessionPath}/stop`);
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.ok, true);
    assert.equal(stopped.body.interrupted, true);
    assert.equal(client.calls.filter((call) => call.op === 'interruptTurn').length, 1);

    const missing = await post(
      `/api/sessions/${encodeURIComponent('codex:00000000-0000-0000-0000-000000000000')}/stop`,
    );
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the app-server client speaks the turn lifecycle and keeps -32601 per call', async () => {
  const writes = [];
  let rejectSteerOnce = true;
  const notifications = [];
  let disconnects = 0;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  child.stdin = {
    on() {},
    write(chunk) {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        writes.push(message);
        if (message.id == null) continue;
        let reply;
        if (message.method === 'initialize') {
          reply = { id: message.id, result: {} };
        } else if (message.method === 'thread/resume') {
          reply = { id: message.id, result: { thread: { id: message.params.threadId } } };
        } else if (message.method === 'turn/start') {
          reply = { id: message.id, result: { turn: { id: 'turn-rpc-1' } } };
        } else if (message.method === 'turn/steer' && rejectSteerOnce) {
          rejectSteerOnce = false;
          reply = { id: message.id, error: { code: -32601, message: 'Method not found' } };
        } else if (message.method === 'turn/steer') {
          reply = { id: message.id, result: {} };
        } else if (message.method === 'turn/interrupt') {
          reply = { id: message.id, result: {} };
        } else if (message.method === 'thread/unsubscribe') {
          reply = { id: message.id, result: {} };
        } else if (message.method === 'thread/queue/list') {
          reply = { id: message.id, result: { data: [], nextCursor: null } };
        }
        if (reply) {
          queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify(reply)}\n`)));
        }
      }
    },
  };
  const client = createCodexQueueClient({
    codexBinary: { resolve: () => 'codex-test', next: () => null, remember() {} },
    root: 'C:\\temp\\codex-home',
    spawn: () => child,
    log: quietLog(),
  });
  client.setListeners({
    onNotification: (message) => notifications.push(message),
    onDisconnect: () => {
      disconnects += 1;
    },
  });
  try {
    const resumed = await client.resumeThread(UUID);
    assert.equal(resumed.thread.id, UUID);
    const started = await client.startTurn(UUID, 'hello');
    assert.equal(started.turn.id, 'turn-rpc-1');

    await assert.rejects(
      () => client.steerTurn(UUID, 'turn-rpc-1', 'steer once'),
      (err) => err.queueKind === 'unsupported' && err.rpcCode === -32601,
    );
    await client.steerTurn(UUID, 'turn-rpc-1', 'steer twice');
    await client.interruptTurn(UUID, 'turn-rpc-1');
    await client.unsubscribeThread(UUID);

    const resume = writes.find((message) => message.method === 'thread/resume');
    assert.deepEqual(resume.params, { threadId: UUID, excludeTurns: true });
    const start = writes.find((message) => message.method === 'turn/start');
    assert.equal(start.params.threadId, UUID);
    assert.equal(start.params.turnTrigger, 'exec');
    assert.deepEqual(start.params.input, [
      { type: 'text', text: 'hello', text_elements: [] },
    ]);
    assert.match(start.params.clientUserMessageId, /^[0-9a-f-]{36}$/);
    const steers = writes.filter((message) => message.method === 'turn/steer');
    assert.equal(steers.length, 2, 'an unsupported steer does not poison later requests');
    assert.equal(steers[1].params.threadId, UUID);
    assert.equal(steers[1].params.expectedTurnId, 'turn-rpc-1');
    assert.deepEqual(steers[1].params.input, [
      { type: 'text', text: 'steer twice', text_elements: [] },
    ]);
    assert.match(steers[1].params.clientUserMessageId, /^[0-9a-f-]{36}$/);
    const interrupt = writes.find((message) => message.method === 'turn/interrupt');
    assert.deepEqual(interrupt.params, { threadId: UUID, turnId: 'turn-rpc-1' });
    const unsubscribe = writes.find((message) => message.method === 'thread/unsubscribe');
    assert.deepEqual(unsubscribe.params, { threadId: UUID });

    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          method: 'turn/started',
          params: { threadId: UUID, turn: { id: 'turn-rpc-1' } },
        })}\n`,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, 'turn/started');

    child.emit('exit', 1, null);
    assert.equal(disconnects, 1);
  } finally {
    client.close();
  }
});
