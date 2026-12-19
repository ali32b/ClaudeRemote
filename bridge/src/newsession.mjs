import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { listSessions as listClaudeSessions } from './sessions.mjs';
import { resolveFolder } from './folders.mjs';
import {
  CODEX_MISSING_MESSAGE,
  createCodexBinaryResolver,
  isSpawnUnavailable,
} from './codex-bin.mjs';
import { claudeCommands } from './claude-bin.mjs';

/**
 * Starting a new agent session from the phone.
 *
 * Claude has a first-class background mode (`claude --bg`), so it starts
 * idle and registers in the same sessions directory the bridge already reads.
 * Codex has no empty-thread command; `codex exec` creates the thread from its
 * first message, and later turns are resumed the same way. OpenCode keeps
 * using its local service API.
 */

const MAX_TITLE = 120;
const MAX_MESSAGE = 100_000;
const CODEX_FIRST_TIMEOUT_MS = 20_000;
const CLAUDE_FIRST_TIMEOUT_MS = 12_000;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function clean(value, max = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function sameDir(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const left = path.resolve(a).replace(/[\\/]+$/, '');
  const right = path.resolve(b).replace(/[\\/]+$/, '');
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function safeName(value) {
  return String(value ?? '')
    .replace(/[^\p{L}\p{N} ._-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE);
}

function cmdQuote(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function runFile(run, command, args, options) {
  return new Promise((resolve, reject) => {
    run(command, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function friendlyClaudeError(output) {
  const detail = clean(output);
  if (/workspace not trusted/i.test(detail)) {
    return httpError(
      409,
      'This folder is not trusted by Claude Code yet. Open Claude Code in it once and accept the trust prompt.',
    );
  }
  if (/requires accepting the disclaimer/i.test(detail)) {
    return httpError(
      409,
      'Claude Code needs its bypass disclaimer accepted once on the computer.',
    );
  }
  return httpError(502, `Claude did not start: ${detail || 'unknown error'}`);
}

export function createLauncher(config = {}, log = console, deps = {}) {
  const run = deps.execFile ?? execFile;
  const spawnFn = deps.spawn ?? spawn;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  const claudeList = deps.listClaude ?? (() => listClaudeSessions(config.claudeDir));
  const env = deps.env ?? process.env;
  const codexBinary = createCodexBinaryResolver(config, deps);
  const codex = deps.codex;
  const opencode = deps.opencode;

  async function createClaude({ directory, title }) {
    const before = new Set(claudeList().map((session) => session.sessionId));
    const commands = claudeCommands(config, deps);
    const args = ['--bg'];
    const name = safeName(title);
    if (name) args.push('--name', name);

    let result = null;
    for (let index = 0; index < commands.length; index += 1) {
      const command = commands[index];
      let prepared = command.file;
      let preparedArgs = args;
      if (command.viaCmd) {
        prepared = env.ComSpec || 'cmd.exe';
        preparedArgs = [
          '/d',
          '/s',
          '/c',
          `"${[cmdQuote(command.file), ...args.map(cmdQuote)].join(' ')}"`,
        ];
      }
      try {
        result = await runFile(run, prepared, preparedArgs, {
          cwd: directory,
          windowsHide: true,
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
          env,
        });
        break;
      } catch (err) {
        if (isSpawnUnavailable(err)) {
          if (index + 1 < commands.length) continue;
          throw httpError(503, 'the Claude Code CLI is not installed on this computer');
        }
        if (err?.killed) throw httpError(502, 'Claude did not answer in time');
        throw friendlyClaudeError(
          `${err?.stdout ?? ''}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`,
        );
      }
    }
    if (!result) throw httpError(503, 'the Claude Code CLI is not installed on this computer');

    const output = `${result.stdout}\n${result.stderr}`;
    if (!/backgrounded|idle — send a prompt/i.test(output)) {
      throw friendlyClaudeError(output);
    }

    const deadline = now() + CLAUDE_FIRST_TIMEOUT_MS;
    while (now() < deadline) {
      await sleep(400);
      const created = claudeList().find(
        (session) => !before.has(session.sessionId) && sameDir(session.cwd, directory),
      );
      if (created) return created;
    }
    throw httpError(502, 'Claude started but did not register a session');
  }

  async function createCodex({ directory, message }) {
    const text = String(message ?? '').trim();
    if (!text) {
      throw httpError(400, 'Codex needs a first message to create a thread');
    }
    if (!codex) throw httpError(503, 'Codex support is not available');

    const before = new Set((await codex.listSessions()).map((session) => session.sessionId));
    const deadline = now() + CODEX_FIRST_TIMEOUT_MS;
    const tried = new Set();
    let binary = codexBinary.resolve();
    while (binary) {
      tried.add(binary);
      let child;
      try {
        child = spawnFn(
          binary,
          [
            'exec',
            '-C',
            directory,
            '--skip-git-repo-check',
            '-s',
            'workspace-write',
            '-c',
            'approval_policy="never"',
            '--json',
            '-',
          ],
          {
            cwd: directory,
            env: {
              ...env,
              ...(typeof config.codexDir === 'string' && config.codexDir
                ? { CODEX_HOME: config.codexDir }
                : {}),
            },
            stdio: ['pipe', 'ignore', 'pipe'],
            windowsHide: true,
            detached: true,
          },
        );
      } catch (err) {
        if (isSpawnUnavailable(err)) {
          binary = codexBinary.next(tried);
          continue;
        }
        throw httpError(502, `Codex did not start: ${clean(err?.message ?? err)}`);
      }

      let stderr = '';
      child.stderr?.on?.('data', (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-4096);
      });
      let spawnError = null;
      child.on?.('error', (err) => {
        spawnError = err;
      });
      child.stdin?.on?.('error', () => {
        // The child exiting before it drains stdin is reported by stdout/exit.
      });
      child.stdin?.end?.(`${text}\n`);
      child.unref?.();

      let missing = false;
      while (now() < deadline) {
        await sleep(500);
        if (isSpawnUnavailable(spawnError)) {
          missing = true;
          break;
        }
        if (spawnError) {
          throw httpError(502, `Codex did not start: ${clean(spawnError.message ?? spawnError)}`);
        }
        const created = (await codex.listSessions()).find(
          (session) => !before.has(session.sessionId) && sameDir(session.cwd, directory),
        );
        if (created) {
          codexBinary.remember(binary);
          log.log(`[bridge] codex session created id=${created.sessionId}`);
          return created;
        }
      }
      if (missing) {
        binary = codexBinary.next(tried);
        continue;
      }
      const detail = clean(stderr);
      throw httpError(
        502,
        `Codex did not create a thread${detail ? `: ${detail}` : ''}`,
      );
    }
    throw httpError(503, CODEX_MISSING_MESSAGE);
  }

  async function createOpenCode({ directory, title }) {
    if (!opencode) throw httpError(503, 'OpenCode support is not available');
    const session = await opencode.createSession({ directory, title });
    log.log(`[bridge] opencode session created id=${session.sessionId}`);
    return session;
  }

  /** Creates one session of [kind] in [directory]; returns its public row. */
  async function create({ kind, directory, title, message } = {}) {
    const type = String(kind ?? '').trim().toLowerCase();
    if (!['claude', 'codex', 'opencode'].includes(type)) {
      throw httpError(400, 'kind must be claude, codex or opencode');
    }
    const cwd = resolveFolder(directory);
    const cleanTitle = String(title ?? '').trim().slice(0, MAX_TITLE);
    const cleanMessage = String(message ?? '').trim().slice(0, MAX_MESSAGE);
    if (type === 'claude') return createClaude({ directory: cwd, title: cleanTitle });
    if (type === 'codex') {
      return createCodex({ directory: cwd, title: cleanTitle, message: cleanMessage });
    }
    return createOpenCode({ directory: cwd, title: cleanTitle });
  }

  return { create };
}
