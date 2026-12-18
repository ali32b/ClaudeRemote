import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { browseFolder, resolveFolder } from '../src/folders.mjs';

function tempDir(prefix = 'cr-folders-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('resolveFolder accepts home, ~ and a subfolder, and rejects bad targets', () => {
  const root = tempDir();
  try {
    const sub = path.join(root, 'work');
    fs.mkdirSync(sub);
    const file = path.join(root, 'notes.txt');
    fs.writeFileSync(file, 'hello');

    assert.equal(resolveFolder('', { home: root }), path.resolve(root));
    assert.equal(resolveFolder('~', { home: root }), path.resolve(root));
    assert.equal(resolveFolder('~/work', { home: root }), path.resolve(sub));

    assert.throws(
      () => resolveFolder(path.join(root, 'missing'), { home: root }),
      (err) => err.statusCode === 404 && /folder not found/.test(err.message),
    );
    assert.throws(
      () => resolveFolder(file, { home: root }),
      (err) => err.statusCode === 400 && /not a folder/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('browseFolder lists only real subfolders and offers roots and a parent', () => {
  const root = tempDir();
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, 'Beta'), { recursive: true });
    fs.mkdirSync(path.join(home, 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(home, '.hidden'));
    fs.mkdirSync(path.join(home, 'node_modules'));
    fs.writeFileSync(path.join(home, 'file.txt'), 'not a folder');

    const listing = browseFolder(home, { home });
    assert.equal(listing.path, path.resolve(home));
    assert.equal(listing.parent, path.dirname(path.resolve(home)));
    assert.deepEqual(listing.entries.map((entry) => entry.name), ['alpha', 'Beta']);
    assert.deepEqual(
      listing.entries.map((entry) => entry.path),
      ['alpha', 'Beta'].map((name) => path.join(path.resolve(home), name)),
    );
    assert.equal(listing.truncated, false);
    assert.ok(
      listing.roots.some(
        (entry) => entry.name === 'Home' && entry.path === path.resolve(home),
      ),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
