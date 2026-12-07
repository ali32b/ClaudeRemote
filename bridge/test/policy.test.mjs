import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { peerInboundPolicy, setUserPeerInbound } from '../src/policy.mjs';

function tempDir(prefix = 'cr-policy-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function claudeDirWith(settings) {
  const dir = tempDir();
  if (settings !== undefined) {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
  }
  return dir;
}

function cleanup(...dirs) {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

test('unset setting means mode parity: bypass holds, prompting delivers', () => {
  const claudeDir = claudeDirWith({ theme: 'dark' });
  try {
    const bypass = peerInboundPolicy({ claudeDir, mode: 'bypassPermissions', managed: [] });
    assert.equal(bypass.value, null);
    assert.equal(bypass.source, null);
    assert.equal(bypass.autoDelivery, false);
    assert.equal(bypass.reason, 'mode-parity');

    const prompting = peerInboundPolicy({ claudeDir, mode: 'default', managed: [] });
    assert.equal(prompting.autoDelivery, true);

    // Without a known mode the safe answer is "not automatic".
    const unknown = peerInboundPolicy({ claudeDir, mode: null, managed: [] });
    assert.equal(unknown.autoDelivery, false);
  } finally {
    cleanup(claudeDir);
  }
});

test('the user setting decides when no policy tightens it', () => {
  const acceptDir = claudeDirWith({ crossSessionInbound: 'accept' });
  const refuseDir = claudeDirWith({ crossSessionInbound: 'refuse' });
  const holdDir = claudeDirWith({ crossSessionInbound: 'hold' });
  const badDir = claudeDirWith({ crossSessionInbound: 'yes' });
  try {
    const accept = peerInboundPolicy({ claudeDir: acceptDir, mode: 'bypassPermissions', managed: [] });
    assert.equal(accept.value, 'accept');
    assert.equal(accept.source, 'user');
    assert.equal(accept.autoDelivery, true);
    assert.equal(accept.reason, 'explicit-accept');

    const refuse = peerInboundPolicy({ claudeDir: refuseDir, mode: 'default', managed: [] });
    assert.equal(refuse.value, 'refuse');
    assert.equal(refuse.autoDelivery, false);
    assert.equal(refuse.reason, 'explicit-refuse');

    const hold = peerInboundPolicy({ claudeDir: holdDir, mode: 'default', managed: [] });
    assert.equal(hold.value, 'hold');
    assert.equal(hold.autoDelivery, false);
    assert.equal(hold.reason, 'explicit-hold');

    const bad = peerInboundPolicy({ claudeDir: badDir, mode: 'default', managed: [] });
    assert.equal(bad.value, 'hold');
    assert.equal(bad.source, 'user');
    assert.equal(bad.autoDelivery, false);
    assert.equal(bad.reason, 'invalid-setting');
  } finally {
    cleanup(acceptDir, refuseDir, holdDir, badDir);
  }
});

test('managed policy tightens and the user cannot relax it', () => {
  const claudeDir = claudeDirWith({ crossSessionInbound: 'accept' });
  try {
    const held = peerInboundPolicy({ claudeDir, mode: 'default', managed: ['hold'] });
    assert.equal(held.value, 'hold');
    assert.equal(held.source, 'managed');
    assert.equal(held.autoDelivery, false);
    assert.equal(held.reason, 'managed-setting');

    const refused = peerInboundPolicy({ claudeDir, mode: 'default', managed: ['refuse'] });
    assert.equal(refused.value, 'refuse');

    // "accept" from managed is a relaxation attempt, not a tightening: the
    // user's explicit value still applies.
    const permissive = peerInboundPolicy({ claudeDir, mode: 'default', managed: ['accept'] });
    assert.equal(permissive.source, 'user');

    const invalid = peerInboundPolicy({ claudeDir, mode: 'default', managed: ['invalid'] });
    assert.equal(invalid.value, 'hold');
    assert.equal(invalid.source, 'managed');
    assert.equal(invalid.reason, 'invalid-setting');
  } finally {
    cleanup(claudeDir);
  }
});

test('a repository may tighten but never relax the gate', () => {
  const claudeDir = claudeDirWith({ crossSessionInbound: 'accept' });
  const repo = tempDir('cr-policy-repo-');
  fs.mkdirSync(path.join(repo, '.claude'));
  try {
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.json'),
      JSON.stringify({ crossSessionInbound: 'hold' }),
    );
    const held = peerInboundPolicy({ claudeDir, cwd: repo, mode: 'default', managed: [] });
    assert.equal(held.value, 'hold');
    assert.equal(held.source, 'project');
    assert.equal(held.reason, 'repo-setting');

    // A repository "accept" does not override a user "refuse".
    fs.rmSync(path.join(repo, '.claude', 'settings.json'));
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ crossSessionInbound: 'accept' }),
    );
    const refuseDir = claudeDirWith({ crossSessionInbound: 'refuse' });
    const refused = peerInboundPolicy({ claudeDir: refuseDir, cwd: repo, mode: 'default', managed: [] });
    assert.equal(refused.value, 'refuse');
    assert.equal(refused.source, 'user');
    cleanup(refuseDir);
  } finally {
    cleanup(claudeDir, repo);
  }
});

test('the one-tap opt-in writes accept atomically and keeps other keys', () => {
  const claudeDir = claudeDirWith({
    theme: 'dark',
    permissions: { allow: ['Bash'] },
  });
  try {
    const file = setUserPeerInbound(claudeDir, 'accept');
    assert.equal(file, path.join(claudeDir, 'settings.json'));
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.crossSessionInbound, 'accept');
    assert.equal(doc.theme, 'dark');
    assert.deepEqual(doc.permissions, { allow: ['Bash'] });
    assert.equal(fs.existsSync(`${file}.claude-remote.tmp`), false);

    assert.throws(() => setUserPeerInbound(claudeDir, 'refuse'), /only the value/);
  } finally {
    cleanup(claudeDir);
  }

  // A missing file is created rather than treated as an error.
  const fresh = tempDir();
  try {
    setUserPeerInbound(fresh, 'accept');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fresh, 'settings.json'), 'utf8')), {
      crossSessionInbound: 'accept',
    });
  } finally {
    cleanup(fresh);
  }
});
