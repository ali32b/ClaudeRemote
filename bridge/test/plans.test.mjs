import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.mjs';
import { deriveKeys } from '../src/secure.mjs';

/**
 * The Code tab's task list is written into the transcript while the phone may
 * have no chat open. The bridge must notice those plan calls on its own; a
 * cache fed only by client reads would apply a late delta on top of a stale
 * checklist — the reported bug where the app showed an old, finished task list
 * while the desktop had moved on to a longer one.
 */

const TOKEN = 'c'.repeat(64);
const SESSION_ID = '11111111-2222-3333-4444-555555555555';
const CWD = 'demo';

let app;
let base;
let stateDir;
let claudeDir;
let transcript;
let seq = 0;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-plans-test-'));
  claudeDir = path.join(stateDir, 'claude');

  const sessions = path.join(claudeDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(
    path.join(sessions, `${process.pid}.json`),
    JSON.stringify({
      sessionId: SESSION_ID,
      pid: process.pid,
      cwd: CWD,
      name: 'Demo',
      status: 'idle',
      startedAt: Date.now(),
      messagingSocketPath: path.join(stateDir, 'inbox.sock'),
    }),
  );
  const projects = path.join(claudeDir, 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(projects, { recursive: true });
  transcript = path.join(projects, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(transcript, '');

  // An old 4-step checklist, still in progress when that turn ended. The
  // wrap-up must leave it exactly as it is: the Code tab's task list survives
  // the end of a turn. (The bridge used to check every item off here, which
  // hid the surviving checklist from the phone.)
  append([
    planCall('tu-old', [
      { content: 'Inspect current back handling', status: 'in_progress' },
      { content: 'Add BackHandler', status: 'pending' },
      { content: 'Rebuild and verify', status: 'pending' },
      { content: 'Commit and push', status: 'pending' },
    ]),
    ...Array.from({ length: 20 }, (_, i) => textLine(`old talk ${i}`)),
    wrapUp('tu-old-end'),
  ]);

  app = await startServer({
    host: '127.0.0.1',
    port: 0,
    name: 'Plan Studio',
    stateDir,
    token: TOKEN,
    claudeDir,
    // Keep the machine's real OpenCode out of this test.
    opencodeServiceFile: path.join(stateDir, 'no-opencode-service.json'),
    requireSigned: true,
    pairRemote: false,
  }, { log() {}, error() {} });
  base = `http://127.0.0.1:${app.server.address().port}`;

  // Let the watcher's first look seed the session from its transcript.
  await page();
});

after(async () => {
  await app.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function auth(method, target) {
  const { authKey } = deriveKeys(TOKEN);
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(12).toString('base64url');
  const sig = crypto.createHmac('sha256', authKey)
    .update(`${ts}\n${nonce}\n${method}\n${target}`).digest('hex');
  return `v1.${ts}.${nonce}.${sig}`;
}

function append(records) {
  fs.appendFileSync(transcript, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function stamp() {
  seq += 1;
  return new Date(Date.now() + seq * 10).toISOString();
}

function planCall(id, items) {
  return {
    type: 'assistant',
    uuid: `u-${++seq}`,
    timestamp: stamp(),
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id,
        name: 'mcp__ccd_turn__update_plan',
        input: { items, scope: 'continuation' },
      }],
    },
  };
}

function advanceCall(id) {
  return {
    type: 'assistant',
    uuid: `u-${++seq}`,
    timestamp: stamp(),
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id,
        name: 'mcp__ccd_turn__update_plan',
        input: { advance: true },
      }],
    },
  };
}

function wrapUp(id) {
  return {
    type: 'assistant',
    uuid: `u-${++seq}`,
    timestamp: stamp(),
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id,
        name: 'mcp__ccd_turn__wrap_up',
        input: { ask: 'Anything else?' },
      }],
    },
  };
}

function textLine(text) {
  return {
    type: 'assistant',
    uuid: `u-${++seq}`,
    timestamp: stamp(),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

async function page(query = 'offset=-1&limit=300') {
  const target = `/api/sessions/${SESSION_ID}/transcript?${query}`;
  const res = await fetch(base + target, {
    headers: { 'x-cr-auth': auth('GET', target) },
  });
  assert.equal(res.status, 200);
  return res.json();
}

function statuses(plan) {
  return plan.items.map((i) => i.status);
}

test('a plan written while no chat is open replaces the stale checklist', async () => {
  const first = await page();
  assert.ok(first.plan);
  assert.equal(first.plan.items.length, 4);
  assert.deepEqual(statuses(first.plan), ['in_progress', 'pending', 'pending', 'pending']);

  // Mid-turn: hundreds of messages, then a brand-new 10-step plan and one
  // advance — all while no client asks for the transcript.
  append([
    ...Array.from({ length: 400 }, (_, i) => textLine(`talk ${i}`)),
    planCall(
      'tu-new',
      Array.from({ length: 10 }, (_, i) => ({
        content: `Step ${i + 1}`,
        status: i === 0 ? 'in_progress' : 'pending',
      })),
    ),
    ...Array.from({ length: 400 }, (_, i) => textLine(`more talk ${i}`)),
    advanceCall('tu-adv'),
  ]);

  // The watcher looks once per second; the new plan is more than 300 entries
  // behind the tail, so only a watcher that follows the transcript can know it.
  await new Promise((resolve) => setTimeout(resolve, 2500));

  const live = await page();
  assert.ok(live.plan);
  assert.equal(live.plan.items.length, 10);
  assert.equal(live.plan.items[0].content, 'Step 1');
  assert.deepEqual(statuses(live.plan), [
    'completed', 'in_progress', 'pending', 'pending', 'pending',
    'pending', 'pending', 'pending', 'pending', 'pending',
  ]);
});

test('reopening a chat does not advance the checklist again', async () => {
  const again = await page();
  assert.ok(again.plan);
  assert.equal(again.plan.items.length, 10);
  // The tail still holds the advance call; applying it twice would have
  // checked off Step 2 as well.
  assert.deepEqual(statuses(again.plan), [
    'completed', 'in_progress', 'pending', 'pending', 'pending',
    'pending', 'pending', 'pending', 'pending', 'pending',
  ]);
});

test('a page read from an older offset returns the same live plan', async () => {
  // readFrom pages hand the same plan calls to the cache the watcher already
  // applied; the checklist must come back unchanged even on a full re-read.
  const whole = await page('offset=0&limit=300');
  assert.ok(whole.plan);
  assert.equal(whole.plan.items.length, 10);
  assert.deepEqual(statuses(whole.plan), [
    'completed', 'in_progress', 'pending', 'pending', 'pending',
    'pending', 'pending', 'pending', 'pending', 'pending',
  ]);
});

test('unparseable paging parameters cannot ask for the whole file', async () => {
  // limit=abc used to flow on as NaN, and NaN made the slice keep every
  // entry — a full-file read dressed up as a page.
  const target = `/api/sessions/${SESSION_ID}/transcript?offset=0&limit=abc`;
  const res = await fetch(base + target, {
    headers: { 'x-cr-auth': auth('GET', target) },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.entries.length <= 200, `got ${body.entries.length} entries`);
});

test('a wrap-up leaves the checklist standing for the next turn', async () => {
  // The sequence the phone hit: a turn ends with work left, and the next
  // turn's advance must move the list from where it really is — not from the
  // all-completed state the bridge used to invent at every wrap-up.
  append([wrapUp('tu-end-2'), advanceCall('tu-adv-2')]);
  const next = await page();
  assert.ok(next.plan);
  assert.deepEqual(statuses(next.plan), [
    'completed', 'completed', 'in_progress', 'pending', 'pending',
    'pending', 'pending', 'pending', 'pending', 'pending',
  ]);
});
