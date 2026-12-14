import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  blocksOf,
  planOf,
  planDeltaOf,
  applyPlanDelta,
  askOf,
  turnOf,
  editOf,
  readTail,
  readBefore,
  readFrom,
  readHeadMode,
  imageByRef,
  scanPlanEntries,
} from '../src/transcript.mjs';

test('update_plan becomes a structured task list', () => {
  const blocks = blocksOf([
    {
      type: 'tool_use',
      id: 'toolu_1',
      name: 'mcp__ccd_turn__update_plan',
      input: {
        items: [
          { content: 'Inspect the app', status: 'completed' },
          { content: 'Add the checklist', status: 'in_progress' },
          { content: 'Build and verify' },
        ],
        scope: 'continuation',
      },
    },
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].id, 'toolu_1');
  assert.deepEqual(blocks[0].plan.items, [
    { content: 'Inspect the app', status: 'completed' },
    { content: 'Add the checklist', status: 'in_progress' },
    { content: 'Build and verify', status: 'pending' },
  ]);
  assert.equal(blocks[0].plan.scope, 'continuation');
});

test('TodoWrite todos are lifted the same way', () => {
  const plan = planOf('TodoWrite', {
    todos: [{ content: 'One', status: 'completed' }, { content: 'Two', status: 'pending' }],
  });
  assert.deepEqual(plan.items, [
    { content: 'One', status: 'completed' },
    { content: 'Two', status: 'pending' },
  ]);
});

test('tool results keep their call id so plan results can be hidden', () => {
  const blocks = blocksOf([
    { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Plan shown' }] },
  ]);
  assert.equal(blocks[0].type, 'tool_result');
  assert.equal(blocks[0].id, 'toolu_1');
});

test('an image inside a tool result is shown, not dropped', () => {
  const blocks = blocksOf([
    {
      type: 'tool_result',
      tool_use_id: 'toolu_4',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'text', text: ' screenshot taken' },
      ],
    },
  ]);
  assert.equal(blocks[0].text, '[image] screenshot taken');
});

test('ordinary tool calls keep their summary and carry no plan', () => {
  const blocks = blocksOf([
    { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: 'C:/x/app.kt' } },
  ]);
  assert.equal(blocks[0].name, 'Read');
  assert.equal(blocks[0].text, 'C:/x/app.kt');
  assert.equal(blocks[0].plan, undefined);
});

test('search steps carry the pattern, not a stray path', () => {
  const blocks = blocksOf([
    {
      type: 'tool_use',
      id: 'toolu_s',
      name: 'Grep',
      input: { pattern: 'rememberLazyListState', path: 'C:/x/app', output_mode: 'content' },
    },
  ]);
  assert.equal(blocks[0].text, 'rememberLazyListState');
});

test('a ranged Read carries its line span and a fetch its host', () => {
  const read = blocksOf([
    {
      type: 'tool_use',
      id: 'toolu_r',
      name: 'Read',
      input: { file_path: 'C:/x/ChatScreen.kt', offset: 100, limit: 50 },
    },
  ]);
  assert.equal(read[0].text, 'C:/x/ChatScreen.kt (100–149)');
  const fetch = blocksOf([
    {
      type: 'tool_use',
      id: 'toolu_w',
      name: 'WebFetch',
      input: { url: 'https://developer.android.com/topic/performance/power', prompt: 'x' },
    },
  ]);
  assert.equal(fetch[0].text, 'developer.android.com');
});

test('a bare plan advance moves the checklist on instead of freezing it', () => {
  const plan = planOf('mcp__ccd_turn__update_plan', {
    items: [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'in_progress' },
      { content: 'c', status: 'pending' },
    ],
  });
  const advance = planDeltaOf('mcp__ccd_turn__update_plan', { advance: true });
  assert.ok(advance);
  const next = applyPlanDelta(plan, advance);
  assert.deepEqual(next.items.map((i) => i.status), ['completed', 'completed', 'in_progress']);

  const explicit = applyPlanDelta(
    next,
    planDeltaOf('mcp__ccd_turn__update_plan', { done: [3], start: 1 }),
  );
  assert.deepEqual(explicit.items.map((i) => i.status), ['in_progress', 'completed', 'completed']);

  const blocks = blocksOf([
    { type: 'tool_use', id: 't2', name: 'mcp__ccd_turn__update_plan', input: { advance: true } },
  ]);
  assert.equal(blocks[0].text, 'Task list');
  assert.deepEqual(blocks[0].planDelta, { advance: true, done: [], start: null });
});

test('an errored tool result is flagged so the app can drop its card', () => {
  const blocks = blocksOf([
    { type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'refused' },
  ]);
  assert.equal(blocks[0].error, true);
  assert.equal(blocks[0].text, 'refused');
});

test('AskUserQuestion becomes a structured question', () => {
  const ask = askOf('AskUserQuestion', {
    questions: [
      {
        question: 'Which channel?',
        header: 'Discovery',
        multiSelect: false,
        options: [
          { label: 'DuckDNS', description: 'stable TXT record' },
          { label: 'ntfy.sh', description: 'no account' },
        ],
      },
    ],
  });
  assert.equal(ask.questions.length, 1);
  assert.equal(ask.questions[0].header, 'Discovery');
  assert.deepEqual(ask.questions[0].options.map((o) => o.label), ['DuckDNS', 'ntfy.sh']);

  const blocks = blocksOf([
    {
      type: 'tool_use',
      id: 'toolu_3',
      name: 'AskUserQuestion',
      input: { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] },
    },
  ]);
  assert.equal(blocks[0].text, 'Question');
  assert.ok(blocks[0].ask);
});

test('wrap-up question keeps its ask and labelled actions only', () => {
  const turn = turnOf('mcp__ccd_turn__wrap_up', {
    ask: 'Commit and push?',
    actions: [{ action: 'commit' }, { label: 'Not now' }],
    recap: 'long recap',
  });
  assert.equal(turn.ask, 'Commit and push?');
  assert.deepEqual(turn.actions.map((a) => a.label), ['Commit changes', 'Not now']);

  const recapOnly = turnOf('mcp__ccd_turn__wrap_up', { recap: 'nothing to ask' });
  assert.equal(recapOnly, null);

  const blocks = blocksOf([
    {
      type: 'tool_use',
      id: 'toolu_4',
      name: 'mcp__ccd_turn__wrap_up',
      input: { ask: 'Go?', actions: [{ label: 'Yes' }] },
    },
  ]);
  assert.equal(blocks[0].text, 'Question');
  assert.equal(blocks[0].turn.ask, 'Go?');
});

test('a file edit becomes a diff hunk with counts', () => {
  const edit = editOf('Edit', {
    file_path: 'C:\\proj\\README.md',
    old_string: 'title\nold line\nkeep\n',
    new_string: 'title\nnew line one\nnew line two\nkeep\n',
  });
  assert.equal(edit.file, 'README.md');
  assert.equal(edit.added, 2);
  assert.equal(edit.removed, 1);
  assert.deepEqual(
    edit.lines.filter((l) => l.t === '+' || l.t === '-').map((l) => l.t + l.text),
    ['-old line', '+new line one', '+new line two'],
  );

  const write = editOf('Write', { file_path: '/tmp/a.txt', content: 'a\nb\n' });
  assert.equal(write.added, 2);
  assert.equal(write.removed, 0);
  assert.equal(editOf('Read', { file_path: '/tmp/a.txt' }), null);
});

test('the live end and older pages tile the transcript without gaps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tx-'));
  const file = path.join(dir, 'session.jsonl');
  const lines = [];
  for (let i = 0; i < 12; i++) {
    lines.push(
      JSON.stringify({
        uuid: `u${i}`,
        type: 'user',
        timestamp: `2026-12-07T10:00:${String(i).padStart(2, '0')}.000Z`,
        message: { content: [{ type: 'text', text: `message ${i}` }] },
      }),
    );
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const tail = readTail(file, 4);
  assert.deepEqual(tail.entries.map((e) => e.uuid), ['u8', 'u9', 'u10', 'u11']);
  assert.equal(tail.startOffset, Buffer.byteLength(lines.slice(0, 8).join('\n') + '\n', 'utf8'));

  const older = readBefore(file, tail.startOffset, 4);
  assert.deepEqual(older.entries.map((e) => e.uuid), ['u4', 'u5', 'u6', 'u7']);

  const oldest = readBefore(file, older.beforeOffset, 4);
  assert.deepEqual(oldest.entries.map((e) => e.uuid), ['u0', 'u1', 'u2', 'u3']);
  assert.equal(oldest.beforeOffset, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('reads record the permission mode and the head scan seeds it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tx-mode-'));
  const file = path.join(dir, 'session.jsonl');
  const lines = [
    JSON.stringify({
      uuid: 'u1',
      type: 'user',
      permissionMode: 'default',
      message: { content: [{ type: 'text', text: 'first prompt' }] },
    }),
    JSON.stringify({
      uuid: 'u2',
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'working' }] },
    }),
    JSON.stringify({
      uuid: 'u3',
      type: 'user',
      permissionMode: 'bypassPermissions',
      message: { content: [{ type: 'text', text: 'second prompt' }] },
    }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const tail = readTail(file, 10);
  assert.equal(tail.mode, 'bypassPermissions');
  const incremental = readFrom(file, 0);
  assert.equal(incremental.mode, 'bypassPermissions');
  assert.equal(readHeadMode(file), 'bypassPermissions');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('a compaction boundary becomes a marker and its summary stays hidden', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tx-compact-'));
  const file = path.join(dir, 'session.jsonl');
  const lines = [
    JSON.stringify({
      uuid: 'c1',
      type: 'system',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      compactMetadata: { trigger: 'auto', preTokens: 169784, postTokens: 26041 },
    }),
    JSON.stringify({
      uuid: 'c2',
      type: 'user',
      isCompactSummary: true,
      message: { content: 'This session is being continued from a previous conversation…' },
    }),
    JSON.stringify({
      uuid: 'u4',
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'after compaction' }] },
    }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const tail = readTail(file, 10);
  assert.deepEqual(tail.entries.map((e) => e.uuid), ['c1', 'u4']);
  assert.equal(tail.entries[0].compact, true);
  assert.equal(tail.entries[0].blocks[0].type, 'compact');
  assert.equal(tail.entries[0].blocks[0].text, 'Conversation compacted');
  assert.deepEqual(tail.entries[0].blocks[0].compact, {
    trigger: 'auto',
    preTokens: 169784,
    postTokens: 26041,
  });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('images carry a ref the bridge can serve on tap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tx-image-'));
  const file = path.join(dir, 'session.jsonl');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ).toString('base64');
  const lines = [
    JSON.stringify({
      uuid: 'line-tool',
      type: 'user',
      timestamp: '2026-12-07T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
              { type: 'text', text: ' screenshot taken' },
            ],
          },
        ],
      },
    }),
    JSON.stringify({
      uuid: 'line-photo',
      type: 'user',
      timestamp: '2026-12-07T10:00:01.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: png } },
        ],
      },
    }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const tail = readTail(file, 10);
  const toolBlocks = tail.entries[0].blocks;
  assert.equal(toolBlocks[0].type, 'tool_result');
  assert.equal(toolBlocks[0].text, 'screenshot taken');
  assert.equal(toolBlocks[1].type, 'image');
  assert.equal(toolBlocks[1].ref, 'line-tool:0:0');
  assert.equal(toolBlocks[1].mime, 'image/png');
  assert.equal(tail.entries[0].text, '[result] screenshot taken\n[image]');

  const photo = tail.entries[1].blocks;
  assert.equal(photo[1].type, 'image');
  assert.equal(photo[1].ref, 'line-photo:1');
  assert.equal(photo[1].mime, 'image/jpeg');

  assert.deepEqual(imageByRef(file, 'line-tool:0:0'), { mime: 'image/png', data: png });
  assert.deepEqual(imageByRef(file, 'line-photo:1'), { mime: 'image/jpeg', data: png });

  assert.throws(() => imageByRef(file, 'line-tool:9'), (err) => err.statusCode === 415);
  assert.throws(() => imageByRef(file, 'not-a-ref'), (err) => err.statusCode === 400);
  assert.throws(() => imageByRef(file, 'missing-uuid:0'), (err) => err.statusCode === 404);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('an image the bridge cannot serve stays a plain marker', () => {
  const blocks = blocksOf([
    { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
  ]);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[0].text, '[image]');
});

test('tool calls keep the human description for labels', () => {
  const blocks = blocksOf([
    {
      type: 'tool_use',
      id: 'toolu_5',
      name: 'Bash',
      input: { command: 'gradle assembleDebug', description: 'Building the debug APK' },
    },
  ]);
  assert.equal(blocks[0].desc, 'Building the debug APK');
  assert.equal(blocks[0].text, 'gradle assembleDebug');
});

test('a half-written newest record is left for the next read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tx-partial-'));
  const file = path.join(dir, 'session.jsonl');
  const done = [
    JSON.stringify({ uuid: 'u1', type: 'user', message: { content: [{ type: 'text', text: 'one' }] } }),
    JSON.stringify({ uuid: 'u2', type: 'assistant', message: { content: [{ type: 'text', text: 'two' }] } }),
  ];
  const growing = JSON.stringify({
    uuid: 'u3',
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'the third record' }] },
  });
  const complete = `${done.join('\n')}\n`;
  fs.writeFileSync(file, complete + growing.slice(0, 20));

  const tail = readTail(file, 10);
  assert.deepEqual(tail.entries.map((e) => e.uuid), ['u1', 'u2'], 'the partial line is not served');
  assert.equal(tail.nextOffset, Buffer.byteLength(complete, 'utf8'), 'the cursor stops before it');

  // The writer finishes the record; the next incremental read must pick up the
  // whole line, not start in its middle.
  fs.appendFileSync(file, `${growing.slice(20)}\n`);
  const next = readFrom(file, tail.nextOffset);
  assert.deepEqual(next.entries.map((e) => e.uuid), ['u3']);
  assert.equal(next.entries[0].text, 'the third record');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('the plan scanner walks chunks, keeps only plan calls, and leaves a partial tail', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tx-planscan-'));
  const file = path.join(dir, 'session.jsonl');
  const filler = Array.from({ length: 180 }, (_, i) =>
    JSON.stringify({
      uuid: `f${i}`,
      type: 'user',
      message: { content: [{ type: 'text', text: 'x'.repeat(6000) }] },
    }),
  );
  const planLine = JSON.stringify({
    uuid: 'p1',
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'tu-plan',
        name: 'mcp__ccd_turn__update_plan',
        input: { items: [{ content: 'Step', status: 'in_progress' }] },
      }],
    },
  });
  const partial = JSON.stringify({ uuid: 'tail', type: 'user', message: { content: 'half' } }).slice(0, 20);
  fs.writeFileSync(file, `${filler.join('\n')}\n${planLine}\n${partial}`);
  const first = await scanPlanEntries(file, 0);
  assert.equal(first.entries.length, 1);
  assert.equal(first.entries[0].blocks[0].plan.items[0].content, 'Step');
  assert.equal(first.nextOffset, fs.statSync(file).size - Buffer.byteLength(partial, 'utf8'));
  fs.appendFileSync(file, `${partial.slice(20)}\n`);
  const second = await scanPlanEntries(file, first.nextOffset);
  assert.equal(second.entries.length, 0);
  assert.equal(second.nextOffset, fs.statSync(file).size);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a truncated backlog reports the cursor of its last delivered entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tx-backlog-'));
  const file = path.join(dir, 'session.jsonl');
  const lines = Array.from({ length: 6 }, (_, i) =>
    JSON.stringify({
      uuid: `u${i}`,
      type: 'user',
      message: { content: [{ type: 'text', text: `m${i}` }] },
    }),
  );
  fs.writeFileSync(file, `${lines.join('\n')}\n`);

  const all = readFrom(file, 0);
  assert.equal(all.entries.length, 6);
  assert.equal(all.ends.length, 6);
  // A caller that can only send the first four hands the client ends[3] and
  // nothing between the fourth record and EOF is ever skipped.
  assert.equal(all.ends[3], Buffer.byteLength(`${lines.slice(0, 4).join('\n')}\n`, 'utf8'));
  const rest = readFrom(file, all.ends[3]);
  assert.deepEqual(rest.entries.map((e) => e.uuid), ['u4', 'u5']);

  fs.rmSync(dir, { recursive: true, force: true });
});
