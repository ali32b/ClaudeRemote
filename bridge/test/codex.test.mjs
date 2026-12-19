import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.mjs';
import { createCodex } from '../src/codex.mjs';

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

function task(ordinal, type) {
  return record('event_msg', ordinal, { type, turn_id: `turn-${ordinal}` });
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
    { codex: { execFile: fakeExec, spawn: fakeSpawn, codexBin: 'codex' } },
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
  assert.deepEqual(body.plan, {
    items: [
      { content: 'Inspect', status: 'completed' },
      { content: 'Build', status: 'in_progress' },
    ],
    scope: null,
  });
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
  execMode = 'ok';
  execCalls.length = 0;
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  hello from phone  ' }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, delivery: 'direct', inbound: null });
  assert.equal(execCalls.length, 1);
  const sent = execCalls[0];
  assert.equal(sent.command, 'codex');
  assert.deepEqual(sent.args, ['queue', '--thread', UUID, '--message', 'hello from phone']);
  assert.equal(sent.options.windowsHide, true);
  assert.equal(sent.options.timeout, 15_000);
  assert.equal(path.resolve(sent.options.env.CODEX_HOME), path.resolve(codexDir));
});

test('a missing or broken codex CLI becomes a useful HTTP error', async () => {
  execMode = 'enoent';
  let response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(response.res.status, 503);
  assert.match(response.body.error, /Codex app was not found/);

  execMode = 'timeout';
  response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(response.res.status, 502);
  assert.match(response.body.error, /did not answer in time/);

  execMode = 'failure';
  response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(response.res.status, 502);
  assert.match(response.body.error, /no rollout found/);

  execMode = 'ok';
  response = await getJson(`/api/sessions/${encodeURIComponent(SESSION)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '   ' }),
  });
  assert.equal(response.res.status, 400);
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
  spawnMode = 'lock';
  spawnCalls.length = 0;
  execCalls.length = 0;
  execMode = 'ok';
  const { res, body } = await getJson(
    `/api/sessions/${encodeURIComponent(SESSION)}/message`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'queued fallback' }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, delivery: 'direct', inbound: null });
  assert.equal(spawnCalls.length, 1);
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].args, [
    'queue',
    '--thread',
    UUID,
    '--message',
    'queued fallback',
  ]);
});

test('a lock conflict reported after startup still falls back to codex queue', async () => {
  spawnMode = 'lock-late';
  spawnCalls.length = 0;
  execCalls.length = 0;
  execMode = 'ok';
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
  assert.deepEqual(body, { ok: true, delivery: 'direct', inbound: null });
  assert.ok(Date.now() - started >= 2400, 'the bridge waited for the writer-lock error');
  assert.equal(spawnCalls.length, 1);
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].args, [
    'queue',
    '--thread',
    UUID,
    '--message',
    'late lock fallback',
  ]);
  spawnMode = 'ok';
});

test('a started resume reports success early and blocks a second prompt', async () => {
  spawnMode = 'started';
  spawnCalls.length = 0;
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

    // A plan the engine accepts still drives the task list.
    fs.appendFileSync(
      file,
      call(4, 'update_plan', 'plan-ok', {
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Build', status: 'in_progress' },
        ],
      }) + result(5, 'plan-ok', 'Plan updated'),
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
    fs.appendFileSync(file, rejected(6, 'plan-bad-2', 'Phantom work'));
    const third = await codex.transcript(UUID, { offset: 0, limit: 50 });
    assert.deepEqual(third.plan, second.plan);
    assert.equal(JSON.stringify(third.entries).includes('Phantom work'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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
      },
    );

    const first = await codex.send(UUID, 'first');
    assert.equal(first.delivery, 'direct');
    assert.deepEqual(tried, [oldPath]);

    // Codex auto-updates while the bridge is running: the registry now lists
    // the new WindowsApps package and launching the cached old one fails.
    oldBroken = true;
    activePackage = newPackage;
    const second = await codex.send(UUID, 'second');
    assert.equal(second.delivery, 'direct');
    assert.deepEqual(tried, [oldPath, oldPath, newPath]);

    // The working binary is remembered, so the next prompt goes straight to it.
    await codex.send(UUID, 'third');
    assert.deepEqual(tried, [oldPath, oldPath, newPath, newPath]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
