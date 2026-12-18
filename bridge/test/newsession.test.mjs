import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLauncher } from '../src/newsession.mjs';

let root;
let oldClaudeBin;

function quietLog() {
  return { log() {}, error() {} };
}

function fakeClock(step = 1000) {
  let value = 0;
  return {
    now: () => value,
    sleep: async () => {
      value += step;
    },
  };
}

function fakeChild({ exitCode = null, error = null } = {}) {
  const child = new EventEmitter();
  child.stdin = {
    written: '',
    on() {},
    end(chunk) {
      this.written += String(chunk ?? '');
    },
  };
  child.stderr = new EventEmitter();
  child.unref = () => {};
  if (error) queueMicrotask(() => child.emit('error', error));
  if (exitCode !== null) queueMicrotask(() => child.emit('exit', exitCode, null));
  return child;
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-newsession-'));
  oldClaudeBin = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = 'claude';
});

after(() => {
  if (oldClaudeBin === undefined) delete process.env.CLAUDE_BIN;
  else process.env.CLAUDE_BIN = oldClaudeBin;
  fs.rmSync(root, { recursive: true, force: true });
});

test('create validates the agent, folder and Codex first message', async () => {
  const launcher = createLauncher({}, quietLog(), {});
  await assert.rejects(
    launcher.create({ kind: 'unknown', directory: root }),
    (err) => err.statusCode === 400 && /kind must be/.test(err.message),
  );
  await assert.rejects(
    launcher.create({ kind: 'claude', directory: path.join(root, 'missing') }),
    (err) => err.statusCode === 404 && /folder not found/.test(err.message),
  );
  await assert.rejects(
    launcher.create({ kind: 'codex', directory: root, message: '   ' }),
    (err) => err.statusCode === 400 && /first message/.test(err.message),
  );
});

test('Codex starts a thread from stdin in the chosen folder', async () => {
  const created = {
    sessionId: 'codex:new-thread',
    name: 'New thread',
    cwd: root,
    status: 'busy',
    kind: 'codex',
  };
  let listCalls = 0;
  const codex = {
    async listSessions() {
      listCalls += 1;
      return listCalls === 1 ? [] : [created];
    },
  };
  let child;
  let spawnCommand;
  let spawnArgs;
  let spawnOptions;
  const launcher = createLauncher(
    { codexDir: path.join(root, 'codex-home'), codexBin: 'codex' },
    quietLog(),
    {
      codex,
      spawn: (command, args, options) => {
        spawnCommand = command;
        spawnArgs = args;
        spawnOptions = options;
        child = fakeChild();
        return child;
      },
      ...fakeClock(),
    },
  );

  const result = await launcher.create({
    kind: 'codex',
    directory: root,
    title: 'ignored for codex',
    message: '  inspect this repo  ',
  });
  assert.equal(result, created);
  assert.equal(spawnCommand, 'codex');
  assert.deepEqual(spawnArgs, [
    'exec',
    '-C',
    path.resolve(root),
    '--skip-git-repo-check',
    '-s',
    'workspace-write',
    '-c',
    'approval_policy="never"',
    '--json',
    '-',
  ]);
  assert.equal(path.resolve(spawnOptions.cwd), path.resolve(root));
  assert.equal(
    path.resolve(spawnOptions.env.CODEX_HOME),
    path.resolve(path.join(root, 'codex-home')),
  );
  assert.equal(child.stdin.written, 'inspect this repo\n');
});

test('Codex reports a missing CLI and a thread that never appears', async () => {
  const missing = createLauncher({ codexBin: 'codex' }, quietLog(), {
    codex: { async listSessions() { return []; } },
    spawn: () => {
      throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
    },
    ...fakeClock(),
  });
  await assert.rejects(
    missing.create({ kind: 'codex', directory: root, message: 'hello' }),
    (err) => err.statusCode === 503 && /Codex app was not found/.test(err.message),
  );

  let child;
  const timeout = createLauncher({ codexBin: 'codex' }, quietLog(), {
    codex: { async listSessions() { return []; } },
    spawn: () => {
      child = fakeChild();
      return child;
    },
    ...fakeClock(30_000),
  });
  await assert.rejects(
    timeout.create({ kind: 'codex', directory: root, message: 'hello' }),
    (err) => err.statusCode === 502 && /did not create a thread/.test(err.message),
  );
});

test('Codex surfaces an asynchronous spawn error', async () => {
  const launcher = createLauncher({ codexBin: 'codex' }, quietLog(), {
    codex: { async listSessions() { return []; } },
    spawn: () => fakeChild({
      error: Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }),
    }),
    ...fakeClock(),
  });
  await assert.rejects(
    launcher.create({ kind: 'codex', directory: root, message: 'hello' }),
    (err) => err.statusCode === 503 && /Codex app was not found/.test(err.message),
  );
});

test('Claude starts in the background and returns the registered session', async () => {
  const created = {
    sessionId: 'claude:new-session',
    name: 'My Session',
    cwd: root,
    status: 'idle',
    kind: 'claude',
  };
  let listCalls = 0;
  let runArgs;
  let runOptions;
  const launcher = createLauncher({}, quietLog(), {
    listClaude: () => {
      listCalls += 1;
      return listCalls === 1 ? [] : [created];
    },
    execFile: (command, args, options, callback) => {
      runArgs = args;
      runOptions = options;
      callback(null, 'Backgrounded session\n', '');
    },
    ...fakeClock(),
  });

  const result = await launcher.create({
    kind: 'claude',
    directory: root,
    title: 'My / Session!',
  });
  assert.equal(result, created);
  assert.deepEqual(runArgs, ['--bg', '--name', 'My Session']);
  assert.equal(path.resolve(runOptions.cwd), path.resolve(root));
});

test('Claude maps an untrusted folder and a missing CLI to clear errors', async () => {
  const untrusted = createLauncher({}, quietLog(), {
    listClaude: () => [],
    execFile: (command, args, options, callback) => {
      const err = Object.assign(new Error('exit 1'), { code: 1 });
      callback(err, '', 'Workspace not trusted. Run Claude Code here first.');
    },
    ...fakeClock(),
  });
  await assert.rejects(
    untrusted.create({ kind: 'claude', directory: root }),
    (err) => err.statusCode === 409 && /not trusted by Claude Code/.test(err.message),
  );

  const missing = createLauncher({}, quietLog(), {
    listClaude: () => [],
    execFile: (command, args, options, callback) => {
      callback(Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }), '', '');
    },
    ...fakeClock(),
  });
  await assert.rejects(
    missing.create({ kind: 'claude', directory: root }),
    (err) => err.statusCode === 503 && /Claude Code CLI is not installed/.test(err.message),
  );
});

test('OpenCode delegates creation to its local service', async () => {
  const calls = [];
  const opencode = {
    async createSession(options) {
      calls.push(options);
      return {
        sessionId: 'opencode:new-session',
        name: options.title,
        cwd: options.directory,
        status: 'idle',
        kind: 'opencode',
      };
    },
  };
  const launcher = createLauncher({}, quietLog(), { opencode });
  const result = await launcher.create({
    kind: 'opencode',
    directory: root,
    title: '  Demo  ',
  });
  assert.equal(result.sessionId, 'opencode:new-session');
  assert.deepEqual(calls, [{ directory: path.resolve(root), title: 'Demo' }]);
});
