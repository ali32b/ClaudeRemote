import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireInstanceLock } from '../src/instance.mjs';

function stateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'claude-remote-instance-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('a second bridge in the same state directory is refused', () => {
  const dir = stateDir();
  const release = acquireInstanceLock(dir);
  assert.equal(typeof release, 'function');
  assert.equal(fs.readFileSync(path.join(dir, 'instance.lock'), 'utf8').trim(), String(process.pid));

  assert.equal(acquireInstanceLock(dir), null, 'the live owner keeps the directory');

  release();
  assert.equal(fs.existsSync(path.join(dir, 'instance.lock')), false);

  const again = acquireInstanceLock(dir);
  assert.equal(typeof again, 'function', 'the directory is free after release');
  again();
  cleanup(dir);
});

test('a lock left by a dead process is taken over', () => {
  const dir = stateDir();
  fs.writeFileSync(path.join(dir, 'instance.lock'), '999999\n');

  const release = acquireInstanceLock(dir);
  assert.equal(typeof release, 'function');
  assert.equal(fs.readFileSync(path.join(dir, 'instance.lock'), 'utf8').trim(), String(process.pid));

  release();
  cleanup(dir);
});

test('release is idempotent and leaves another owner’s lock alone', () => {
  const dir = stateDir();
  const release = acquireInstanceLock(dir);
  release();
  release();

  fs.writeFileSync(path.join(dir, 'instance.lock'), `${process.pid}\n`);
  const foreignRelease = acquireInstanceLock(dir);
  assert.equal(foreignRelease, null, 'our own live pid is still a live owner');
  assert.equal(fs.readFileSync(path.join(dir, 'instance.lock'), 'utf8').trim(), String(process.pid));
  cleanup(dir);
});

test('different state directories get their own lock', () => {
  const first = stateDir();
  const second = stateDir();
  const releaseFirst = acquireInstanceLock(first);
  const releaseSecond = acquireInstanceLock(second);
  assert.equal(typeof releaseFirst, 'function');
  assert.equal(typeof releaseSecond, 'function');
  releaseFirst();
  releaseSecond();
  cleanup(first);
  cleanup(second);
});
