import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.mjs';
import { createOpencode, opencodeServiceFiles } from '../src/opencode.mjs';

/**
 * The OpenCode half of the bridge, tested against a mock of OpenCode's local
 * service instead of the real one: same routes, same Basic auth, same message
 * paging (200 per page, `cursor.next` forward), same session shape. Proves the
 * merged session list, the transcript mapping, busy hold-back, paging and the
 * prompt route without touching a real OpenCode on this machine.
 */

const TOKEN = 'opencode-test-pairing-token';
const PASSWORD = 'test-service-secret';
const EXPECTED_AUTH = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`;
const BASE = 1_700_000_000_000;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
).toString('base64');

function tempDir(prefix = 'cr-opencode-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function quietLog() {
  return { log() {}, error() {} };
}

function shortMessages() {
  return [
    { id: 'u1', type: 'user', text: 'hello opencode', time: { created: BASE } },
    {
      id: 'a1',
      type: 'assistant',
      time: { created: BASE + 1 },
      content: [
        { type: 'text', text: 'working on it' },
        {
          type: 'tool',
          id: 'p1',
          name: 'bash',
          state: {
            status: 'completed',
            input: { command: 'ls -la', description: 'list files' },
            content: [
              { type: 'text', text: 'a.txt' },
              { type: 'file', mime: 'image/png', name: 'shot.png', uri: `data:image/png;base64,${PNG}` },
            ],
          },
        },
      ],
    },
    { id: 'u2', type: 'user', text: 'again', time: { created: BASE + 2 } },
    {
      id: 'a2',
      type: 'assistant',
      time: { created: BASE + 3 },
      content: [
        {
          type: 'reasoning',
          text: 'internal thinking',
          time: { created: BASE + 10, completed: BASE + 13_000 },
        },
        { type: 'text', text: 'second answer' },
      ],
    },
  ];
}

function longMessages() {
  return Array.from({ length: 201 }, (_, i) => ({
    id: `m_${i}`,
    type: 'user',
    text: `t${i}`,
    time: { created: BASE + 10 + i },
  }));
}

/** A stand-in for OpenCode's service: only the routes the bridge calls. */
function startMock() {
  const state = {
    busy: false,
    prompts: [],
    interrupts: [],
    badAuth: 0,
    longPages: 0,
    projects: [],
    created: [],
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers.authorization !== EXPECTED_AUTH) {
      state.badAuth += 1;
      res.writeHead(401);
      res.end();
      return;
    }
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/info') {
      json(200, { version: 'test', pid: 1 });
      return;
    }
    if (url.pathname === '/api/project' && req.method === 'GET') {
      json(200, state.projects);
      return;
    }
    if (url.pathname === '/api/session' && req.method === 'POST') {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(raw);
        } catch {
          /* not JSON */
        }
        state.created.push(body);
        json(200, {
          data: {
            id: 'ses_new',
            ...(body.title ? { title: body.title } : {}),
            location: body.location,
            time: { created: BASE + 90_000, updated: BASE + 90_000 },
          },
        });
      });
      return;
    }
    if (url.pathname === '/api/session' && req.method === 'GET') {
      const now = BASE + 60_000;
      json(200, {
        data: [
          {
            id: 'ses_short',
            title: 'A short OpenCode chat',
            location: { directory: 'C:/work/demo' },
            time: { created: BASE, updated: now, busy: state.busy ? now : 0, idle: state.busy ? 0 : now },
          },
          {
            id: 'ses_long',
            title: 'A long OpenCode chat',
            location: { directory: 'C:/work/long' },
            time: { created: BASE + 1, updated: now + 1, busy: 0, idle: now + 1 },
          },
        ],
        cursor: { next: null },
      });
      return;
    }
    const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
    if (message && req.method === 'GET') {
      const id = decodeURIComponent(message[1]);
      if (id === 'ses_short') {
        json(200, { data: shortMessages(), cursor: { next: null } });
        return;
      }
      if (id === 'ses_long') {
        const all = longMessages();
        if (url.searchParams.get('cursor') === 'p1') {
          state.longPages += 1;
          json(200, { data: all.slice(200), cursor: { next: null } });
        } else {
          state.longPages += 1;
          json(200, { data: all.slice(0, 200), cursor: { next: 'p1' } });
        }
        return;
      }
      json(404, { error: 'no such session' });
      return;
    }
    const prompt = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
    if (prompt && req.method === 'POST') {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {
          /* not JSON */
        }
        state.prompts.push({ id: decodeURIComponent(prompt[1]), body });
        json(200, { data: { id: 'accepted' } });
      });
      return;
    }
    const interrupt = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname);
    if (interrupt && req.method === 'POST') {
      const id = decodeURIComponent(interrupt[1]);
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        state.interrupts.push({ id, body: raw });
        if (id === 'ses_short' || id === 'ses_long') json(200, { interrupted: true });
        else json(404, { error: 'no such session' });
      });
      return;
    }
    json(404, { error: 'not found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        state,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

function request(app, method, pathname, body) {
  const { port } = app.server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        agent: false,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(payload !== null
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test('OpenCode sessions ride the bridge beside Claude ones', async (t) => {
  const mock = await startMock();
  const stateDir = tempDir();
  const claudeDir = path.join(stateDir, 'claude');
  fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
  const app = await startServer(
    {
      token: TOKEN,
      claudeDir,
      stateDir,
      opencodeUrl: mock.url,
      opencodePassword: PASSWORD,
      opencodeServiceFile: path.join(stateDir, 'no-service.json'),
      port: 0,
      host: '127.0.0.1',
      requireSigned: false,
    },
    quietLog(),
  );

  t.after(async () => {
    await app.close();
    await mock.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const shortId = 'opencode:ses_short';
  const longId = 'opencode:ses_long';
  const trace = (id) => `/api/sessions/${encodeURIComponent(id)}/transcript`;
  const message = (id) => `/api/sessions/${encodeURIComponent(id)}/message`;

  await t.test('the session list carries them, authenticated and marked', async () => {
    const res = await request(app, 'GET', '/api/sessions');
    assert.equal(res.status, 200);
    assert.ok(res.json.sessions.some((s) => s.sessionId === longId), 'both OpenCode sessions listed');
    const session = res.json.sessions.find((s) => s.sessionId === shortId);
    assert.ok(session);
    assert.equal(session.kind, 'opencode');
    assert.equal(session.status, 'idle');
    assert.equal(session.name, 'A short OpenCode chat');
    assert.equal(session.cwd, 'C:/work/demo');
    assert.equal(session.startedAt, BASE);
    assert.equal(session.inbound, null);
    assert.equal(session.parentId, null);
    assert.equal(mock.state.badAuth, 0, 'the bridge used Basic opencode:<password>');
  });

  await t.test('projects are listed recent-first, deduped and only if they exist', async () => {
    const projectDir = tempDir('cr-project-');
    t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
    mock.state.projects = [
      { canonical: projectDir, time: { active: 50 } },
      { canonical: path.join(projectDir, 'gone'), time: { active: 100 } },
      { canonical: projectDir, time: { active: 10 } },
    ];
    const res = await request(app, 'GET', '/api/opencode/projects');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.projects, [{ directory: projectDir, active: 50 }]);
  });

  await t.test('a new session can be opened from the phone', async () => {
    const projectDir = tempDir('cr-project-');
    t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
    const res = await request(app, 'POST', '/api/opencode/sessions', {
      directory: projectDir,
      title: 'From the phone',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.session.sessionId, 'opencode:ses_new');
    assert.equal(res.json.session.name, 'From the phone');
    assert.equal(res.json.session.cwd, projectDir);
    assert.equal(res.json.session.kind, 'opencode');
    assert.equal(res.json.session.status, 'idle');
    assert.deepEqual(mock.state.created.at(-1), {
      location: { directory: projectDir },
      title: 'From the phone',
    });
    const missing = await request(app, 'POST', '/api/opencode/sessions', { title: 'No folder' });
    assert.equal(missing.status, 400);
  });

  await t.test('a transcript maps to the app shape, tools included', async () => {
    const res = await request(app, 'GET', `${trace(shortId)}?offset=-1&limit=200`);
    assert.equal(res.status, 200);
    assert.equal(res.json.entries.length, 4);
    assert.equal(res.json.nextOffset, 4);
    assert.equal(res.json.size, 4);
    assert.equal(res.json.plan, null);
    assert.deepEqual(res.json.entries.map((e) => e.role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(res.json.entries[0].text, 'hello opencode');
    assert.equal(res.json.entries[0].ts, new Date(BASE).toISOString());

    const blocks = res.json.entries[1].blocks;
    assert.equal(blocks[0].type, 'text');
    assert.equal(blocks[0].text, 'working on it');
    assert.equal(blocks[1].type, 'tool_use');
    assert.equal(blocks[1].id, 'p1');
    assert.equal(blocks[1].name, 'bash');
    assert.match(blocks[1].text, /ls -la/);
    // The TUI-style parameter line: the tool name and its picked inputs.
    assert.equal(blocks[1].desc, 'bash [command=ls -la]');
    assert.equal(blocks[2].type, 'tool_result');
    assert.equal(blocks[2].id, 'p1');
    assert.equal(blocks[2].text, 'a.txt');
    // The screenshot the tool returned is its own tappable block.
    assert.equal(blocks[3].type, 'image');
    assert.equal(blocks[3].ref, 'a1:1:1');
    assert.equal(blocks[3].mime, 'image/png');
    assert.equal(blocks[3].text, '[image]');

    // Reasoning becomes a thought line with its own duration, then the answer.
    const last = res.json.entries[3];
    assert.deepEqual(last.blocks, [
      { type: 'thinking', name: null, text: 'internal thinking', ms: 12_990 },
      { type: 'text', name: null, text: 'second answer' },
    ]);
  });

  await t.test('a screenshot is served on tap, by ref, from the cached message', async () => {
    const ref = encodeURIComponent('a1:1:1');
    const res = await request(
      app,
      'GET',
      `/api/sessions/${encodeURIComponent(shortId)}/image?ref=${ref}`,
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.mime, 'image/png');
    assert.equal(res.json.data, PNG);

    const missing = await request(
      app,
      'GET',
      `/api/sessions/${encodeURIComponent(shortId)}/image?ref=${encodeURIComponent('a1:1:9')}`,
    );
    assert.equal(missing.status, 415);
    const bad = await request(
      app,
      'GET',
      `/api/sessions/${encodeURIComponent(shortId)}/image?ref=nope`,
    );
    assert.equal(bad.status, 400);
  });

  await t.test('a transcript longer than one page walks cursor.next', async () => {
    const res = await request(app, 'GET', `${trace(longId)}?offset=-1&limit=500`);
    assert.equal(res.status, 200);
    assert.equal(res.json.entries.length, 201);
    assert.equal(res.json.entries[0].text, 't0');
    assert.equal(res.json.entries[200].text, 't200');
    assert.ok(mock.state.longPages >= 2, 'the second page was fetched with a cursor');
  });

  await t.test('older history pages by index, like a Claude transcript', async () => {
    const res = await request(app, 'GET', `${trace(longId)}?before=100&limit=50`);
    assert.equal(res.status, 200);
    assert.equal(res.json.entries.length, 50);
    assert.equal(res.json.entries[0].text, 't50');
    assert.equal(res.json.entries[49].text, 't99');
    assert.equal(res.json.beforeOffset, 50);
    assert.equal(res.json.size, 201);
  });

  await t.test('a plain offset returns from the start', async () => {
    const res = await request(app, 'GET', `${trace(longId)}?offset=0&limit=5`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.entries.map((e) => e.text), ['t0', 't1', 't2', 't3', 't4']);
    assert.equal(res.json.nextOffset, 5);
  });

  await t.test('a busy run reaches the phone and refreshes in place', async () => {
    mock.state.busy = true;
    await delay(1700);
    let res = await request(app, 'GET', '/api/sessions');
    assert.equal(res.json.sessions.find((s) => s.sessionId === shortId).status, 'busy');

    // Opening at the live end serves the in-flight assistant message like any
    // other: the phone follows the run instead of freezing until it ends.
    res = await request(app, 'GET', `${trace(shortId)}?offset=-1&limit=200`);
    assert.equal(res.status, 200);
    assert.equal(res.json.entries.length, 4);
    assert.equal(res.json.entries[3].uuid, 'a2');
    assert.equal(res.json.nextOffset, 4);

    // A reader already at the end is handed the newest assistant message once
    // more with the same cursor, so the app replaces that row in place.
    res = await request(app, 'GET', `${trace(shortId)}?offset=4&limit=200`);
    assert.equal(res.status, 200);
    assert.equal(res.json.entries.length, 1);
    assert.equal(res.json.entries[0].uuid, 'a2');
    assert.equal(res.json.nextOffset, 4, 'the repeated row never shifts pagination');
    assert.equal(res.json.more, false);

    // Once the run ends the same pull carries the finished message.
    mock.state.busy = false;
    await delay(1700);
    res = await request(app, 'GET', `${trace(shortId)}?offset=4&limit=200`);
    assert.equal(res.status, 200);
    assert.equal(res.json.entries.length, 1);
    assert.equal(res.json.entries[0].uuid, 'a2');
    assert.equal(res.json.nextOffset, 4);
    assert.deepEqual(
      res.json.entries[0].blocks.map((b) => b.type),
      ['thinking', 'text'],
    );
    assert.equal(res.json.entries[0].blocks[1].text, 'second answer');
  });

  await t.test('a typed message goes to the session prompt route', async () => {
    let res = await request(app, 'POST', message(shortId), { text: 'hello from the phone' });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.delivery, 'direct');
    assert.deepEqual(mock.state.prompts, [{ id: 'ses_short', body: { text: 'hello from the phone' } }]);

    res = await request(app, 'POST', message(shortId), { text: '   ' });
    assert.equal(res.status, 400);
  });

  await t.test('a running turn can be stopped through the session stop route', async () => {
    let res = await request(app, 'POST', `/api/sessions/${encodeURIComponent(shortId)}/stop`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, interrupted: true });
    assert.deepEqual(mock.state.interrupts, [{ id: 'ses_short', body: '{}' }]);

    res = await request(app, 'POST', `/api/sessions/${encodeURIComponent('opencode:ses_missing')}/stop`);
    assert.equal(res.status, 404);
    assert.match(res.json.error, /no such live session/);
  });

  await t.test('an unknown OpenCode session is a clean 404', async () => {
    const res = await request(app, 'GET', trace('opencode:ses_missing'));
    assert.equal(res.status, 404);
    assert.match(res.json.error, /no such live session/);
  });
});

test('a failed first look does not cache an empty list as fresh', async () => {
  // A service that hiccups while the bridge starts must not read as "no
  // sessions" for the cache window: every OpenCode chat on the phone would
  // 404 for it even after the service is back.
  let failNext = true;
  let listCalls = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/info') {
      json(200, { version: 'test', pid: 1 });
      return;
    }
    if (url.pathname === '/api/session') {
      listCalls += 1;
      if (failNext) {
        failNext = false;
        json(500, { error: 'still starting' });
        return;
      }
      json(200, {
        data: [
          {
            id: 'ses_one',
            title: 'One',
            location: { directory: 'C:/work/one' },
            time: { created: BASE, updated: BASE, busy: 0, idle: BASE },
          },
        ],
        cursor: { next: null },
      });
      return;
    }
    json(404, { error: 'not found' });
  });
  const url = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  const stateDir = tempDir();
  try {
    const oc = createOpencode(
      {
        opencodeUrl: url,
        opencodePassword: PASSWORD,
        opencodeServiceFile: path.join(stateDir, 'no-service.json'),
      },
      quietLog(),
    );
    const first = await oc.listSessions();
    assert.deepEqual(first, [], 'the hiccup hands back an empty list once');
    const second = await oc.listSessions();
    assert.deepEqual(
      second.map((s) => s.sessionId),
      ['opencode:ses_one'],
      'the next look retries instead of serving the cached empty list',
    );
    assert.equal(listCalls, 2);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('OpenCode subagents nest under their parent and live runs drive polling', async () => {
  const now = BASE + 60_000;
  let activeOff = false;
  let assistantText = 'working';
  const messageRequests = [];
  const items = [
    {
      id: 'ses_kid',
      parentID: 'ses_act',
      title: 'Subagent work',
      location: { directory: 'C:/work/demo' },
      time: { created: BASE + 8, updated: BASE + 95, busy: 0, idle: now },
    },
    {
      id: 'ses_act',
      title: 'Active root',
      location: { directory: 'C:/work/demo' },
      time: { created: BASE, updated: BASE + 100, busy: now, idle: 0 },
    },
    {
      id: 'ses_stale',
      title: 'Stale flag root',
      location: { directory: 'C:/work/demo' },
      time: { created: BASE + 1, updated: BASE + 90, busy: now, idle: 0 },
    },
    ...Array.from({ length: 11 }, (_, i) => ({
      id: `ses_r${i}`,
      title: `Root ${i}`,
      location: { directory: 'C:/work/demo' },
      time: { created: BASE + 2 + i, updated: BASE + 80 - i, busy: 0, idle: now },
    })),
  ];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/info') {
      json(200, { version: 'test', pid: 1 });
      return;
    }
    if (url.pathname === '/api/session/active') {
      if (activeOff) {
        json(404, { error: 'not found' });
        return;
      }
      json(200, { data: { ses_act: { type: 'running' }, ses_r0: { type: 'idle' } } });
      return;
    }
    if (url.pathname === '/api/session' && req.method === 'GET') {
      json(200, { data: items, cursor: { next: null } });
      return;
    }
    const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
    if (message && req.method === 'GET') {
      const id = decodeURIComponent(message[1]);
      messageRequests.push({
        id,
        limit: url.searchParams.get('limit'),
        order: url.searchParams.get('order'),
      });
      json(200, {
        data: [
          {
            id: `a_${id}`,
            type: 'assistant',
            time: { created: BASE + 100 },
            content: [{ type: 'text', text: assistantText }],
          },
        ],
        cursor: { next: null },
      });
      return;
    }
    json(404, { error: 'not found' });
  });
  const url = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  const stateDir = tempDir();
  try {
    const oc = createOpencode(
      {
        opencodeUrl: url,
        opencodePassword: PASSWORD,
        opencodeServiceFile: path.join(stateDir, 'no-service.json'),
      },
      quietLog(),
    );
    const list = await oc.listSessions();
    const byId = new Map(list.map((session) => [session.sessionId, session]));
    // 12 newest roots plus the subagent hanging off one of them; the oldest
    // root falls off, and the subagent did not take a root slot.
    assert.equal(list.length, 13);
    assert.equal(byId.get('opencode:ses_act').parentId, null);
    assert.equal(byId.get('opencode:ses_act').status, 'busy');
    assert.equal(byId.get('opencode:ses_kid').parentId, 'opencode:ses_act');
    assert.equal(byId.has('opencode:ses_r10'), false);
    // time.busy is still stamped on this session, but the active map says it
    // is not running: idle, and no message page is pulled for it.
    assert.equal(byId.get('opencode:ses_stale').status, 'idle');
    assert.deepEqual(messageRequests, [{ id: 'ses_act', limit: '1', order: 'desc' }]);
    assert.deepEqual(oc.drainChats(), [], 'the first look only seeds the marks');

    // A growing newest assistant message is what tells the watcher to refresh
    // the open chat.
    assistantText = 'working more';
    await oc.ping();
    assert.deepEqual(oc.drainChats(), ['opencode:ses_act']);
    assert.equal(messageRequests.length, 2);

    // A service without the active route falls back to the time stamps.
    activeOff = true;
    await oc.ping();
    const stale = (await oc.listSessions()).find(
      (session) => session.sessionId === 'opencode:ses_stale',
    );
    assert.equal(stale.status, 'busy');
    assert.ok(messageRequests.some((request) => request.id === 'ses_stale'));
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('an OpenCode subagent opens from its parent tool call and keeps its root busy', async () => {
  const now = BASE + 60_000;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/info') {
      json(200, { version: 'test', pid: 1 });
      return;
    }
    if (url.pathname === '/api/session/active') {
      json(200, { data: { ses_kid: { type: 'running' } } });
      return;
    }
    if (url.pathname === '/api/session' && req.method === 'GET') {
      json(200, {
        data: [
          {
            id: 'ses_root',
            title: 'Parent thread',
            location: { directory: 'C:/work/demo' },
            time: { created: BASE, updated: BASE + 40, busy: 0, idle: now },
          },
        ],
        cursor: { next: null },
      });
      return;
    }
    if (url.pathname === '/api/session/ses_kid' && req.method === 'GET') {
      json(200, {
        data: {
          id: 'ses_kid',
          parentID: 'ses_root',
          title: 'Child work',
          location: { directory: 'C:/work/demo' },
          time: { created: BASE + 10, updated: BASE + 50, busy: 0, idle: BASE + 50 },
        },
      });
      return;
    }
    const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
    if (message && req.method === 'GET') {
      const id = decodeURIComponent(message[1]);
      if (id === 'ses_root') {
        json(200, {
          data: [
            { id: 'u1', type: 'user', text: 'delegate this', time: { created: BASE } },
            {
              id: 'a1',
              type: 'assistant',
              time: { created: BASE + 1 },
              content: [
                {
                  type: 'tool',
                  id: 'call_sub',
                  name: 'subagent',
                  state: {
                    status: 'running',
                    input: { description: 'Research layout', prompt: 'go' },
                    metadata: { sessionID: 'ses_kid', status: 'running' },
                    content: [{ type: 'text', text: 'working in ses_kid' }],
                  },
                },
              ],
            },
          ],
          cursor: { next: null },
        });
        return;
      }
      if (id === 'ses_kid') {
        json(200, {
          data: [{ id: 'k1', type: 'user', text: 'child prompt', time: { created: BASE + 10 } }],
          cursor: { next: null },
        });
        return;
      }
    }
    const form = /^\/api\/session\/([^/]+)\/form$/.exec(url.pathname);
    if (form && req.method === 'GET') {
      json(200, { data: [] });
      return;
    }
    json(404, { error: 'not found' });
  });
  const url = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  const stateDir = tempDir();
  const claudeDir = path.join(stateDir, 'claude');
  fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
  try {
    const app = await startServer(
      {
        token: TOKEN,
        claudeDir,
        stateDir,
        opencodeUrl: url,
        opencodePassword: PASSWORD,
        opencodeServiceFile: path.join(stateDir, 'no-service.json'),
        port: 0,
        host: '127.0.0.1',
        requireSigned: false,
      },
      quietLog(),
    );
    try {
      const listed = await request(app, 'GET', '/api/sessions');
      assert.equal(listed.status, 200);
      const root = listed.json.sessions.find((s) => s.sessionId === 'opencode:ses_root');
      assert.ok(root);
      // The child is what is running; its parent root carries the work.
      assert.equal(root.status, 'busy');
      assert.equal(
        listed.json.sessions.some((s) => s.sessionId === 'opencode:ses_kid'),
        false,
      );

      const parent = await request(
        app,
        'GET',
        `/api/sessions/${encodeURIComponent('opencode:ses_root')}/transcript?offset=0&limit=50`,
      );
      assert.equal(parent.status, 200);
      const call = parent.json.entries
        .flatMap((entry) => entry.blocks ?? [])
        .find((block) => block.type === 'tool_use' && block.name === 'subagent');
      assert.ok(call, `no subagent call in ${JSON.stringify(parent.json).slice(0, 1000)}`);
      assert.equal(call.subagentId, 'opencode:ses_kid');
      assert.match(call.desc, /Research layout/);

      // The child is not in the top-level list, but the phone can still open
      // it from the call: the route looks it up on the service by id.
      const child = await request(
        app,
        'GET',
        `/api/sessions/${encodeURIComponent('opencode:ses_kid')}`,
      );
      assert.equal(child.status, 200);
      assert.equal(child.json.session.parentId, 'opencode:ses_root');
      assert.equal(child.json.session.name, 'Child work');
      assert.equal(child.json.session.status, 'busy');

      const transcript = await request(
        app,
        'GET',
        `/api/sessions/${encodeURIComponent('opencode:ses_kid')}/transcript?offset=0&limit=50`,
      );
      assert.equal(transcript.status, 200);
      assert.equal(transcript.json.entries[0].text, 'child prompt');

      const missing = await request(
        app,
        'GET',
        `/api/sessions/${encodeURIComponent('opencode:ses_missing')}/transcript`,
      );
      assert.equal(missing.status, 404);
    } finally {
      await app.close();
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('OpenCode looks for its service password in Windows app-data fallbacks', () => {
  assert.deepEqual(
    opencodeServiceFiles(
      { opencodeServiceFile: 'D:\\custom\\service.json' },
      {},
      'C:\\Users\\u',
      'win32',
    ),
    ['D:\\custom\\service.json'],
  );

  const home = 'C:\\Users\\u';
  const env = {
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
  };
  const files = opencodeServiceFiles({}, env, home, 'win32');
  assert.equal(files[0], path.join(home, '.config', 'opencode', 'service.json'));
  assert.ok(files.includes(path.join(env.APPDATA, 'opencode', 'service.json')));
  assert.ok(files.includes(path.join(env.APPDATA, 'rune-opencode.stable', 'service.json')));
  assert.ok(files.includes(path.join(env.LOCALAPPDATA, 'opencode', 'service.json')));
  assert.ok(files.includes(path.join(home, '.opencode', 'service.json')));
  assert.equal(new Set(files).size, files.length);
});
