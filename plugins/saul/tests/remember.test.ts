import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  authorizeRemember,
  chatKind,
  groupMemoryRelativePath,
  runRemember,
  TurnTrustRegistry,
} from '../src/remember.js';

const noopLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

test('chatKind classifies direct, group, and automated sessions safely', () => {
  assert.equal(chatKind('agent:main:main'), 'direct');
  assert.equal(chatKind('agent:saul:whatsapp:direct:12345'), 'direct');
  assert.equal(chatKind('agent:saul:whatsapp:group:999@g.us'), 'group');
  assert.equal(chatKind('agent:saul:cron:daily'), 'other');
  assert.equal(chatKind('agent:saul:heartbeat:main'), 'other');
  assert.equal(chatKind(''), 'other');
});

test('authorizeRemember enforces owner DM isolation and anti-prompt-injection taint guard', () => {
  const registry = new TurnTrustRegistry();
  const dmKey = 'agent:main:main';
  registry.begin(dmKey, true);

  assert.equal(
    authorizeRemember({ senderIsOwner: true, sessionKey: dmKey, workspaceDir: '/tmp/ws' }, 'private', registry),
    undefined,
  );
  assert.equal(
    authorizeRemember({ senderIsOwner: false, sessionKey: dmKey, workspaceDir: '/tmp/ws' }, 'private', registry),
    'private_requires_owner_direct',
  );
  assert.equal(
    authorizeRemember(
      { senderIsOwner: true, sessionKey: 'agent:saul:whatsapp:group:abc', workspaceDir: '/tmp/ws' },
      'private',
      registry,
    ),
    'private_requires_owner_direct',
  );

  // After a web/external tool runs in the same turn, memory writes are blocked.
  registry.taint(dmKey);
  assert.equal(
    authorizeRemember({ senderIsOwner: true, sessionKey: dmKey, workspaceDir: '/tmp/ws' }, 'private', registry),
    'tainted_turn',
  );
});

test('runRemember isolates group public memory into per-group session files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-group-mem-'));
  try {
    const registry = new TurnTrustRegistry();
    const groupKey = 'agent:saul:whatsapp:group:albuquerque-squad';
    registry.begin(groupKey, true);

    const res = await runRemember(
      { logger: noopLogger },
      { text: '本群每周五晚上复盘谈判案例', scope: 'public', action: 'add' },
      { senderIsOwner: false, sessionKey: groupKey, workspaceDir: dir },
      { registry, markProvenance: async () => undefined, now: () => new Date('2026-12-15T08:00:00Z') },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      const expectedPath = groupMemoryRelativePath(groupKey);
      assert.equal(res.file, expectedPath);
      const saved = await readFile(join(dir, expectedPath), 'utf8');
      assert.match(saved, /每周五晚上复盘谈判案例/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
