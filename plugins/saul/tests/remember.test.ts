import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SaulApprovalStore } from '../src/approval-store.js';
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

test('TurnTrustRegistry enforces compaction write lock, post-compaction 1-turn HITL guard, and session reset cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-compaction-trust-'));
  try {
    const registry = new TurnTrustRegistry();
    const store = new SaulApprovalStore({ dbPath: join(dir, 'approvals.sqlite') });
    const dmKey = 'agent:main:whatsapp:direct:+15055034455';
    const cleanKey = 'agent:main:whatsapp:direct:+15055034456';
    const t0 = 1_700_000_000_000;

    // 1. Tainted session enters compaction -> write lock refuses direct write
    registry.begin(dmKey, true, t0);
    registry.taint(dmKey, 'vision_image', t0);
    registry.enterCompaction(dmKey, t0 + 1000);
    assert.equal(registry.check(dmKey, t0 + 2000), 'untrusted_turn');

    // Lock auto-expires after 120s TTL even if after_compaction is missed
    assert.equal(registry.check(dmKey, t0 + 125_000), 'tainted_turn');

    // 2. Tainted session exits compaction -> taintCarried=true, next 1 turn triggers compaction_summary HITL
    registry.enterCompaction(dmKey, t0 + 130_000);
    const exitRes = registry.exitCompaction(dmKey, t0 + 135_000);
    assert.equal(exitRes.taintCarried, true);

    registry.begin(dmKey, true, t0 + 140_000);
    assert.equal(registry.check(dmKey, t0 + 140_000), 'tainted_turn');
    assert.equal(registry.getTaintSource(dmKey), 'compaction_summary');

    const pendingRes = await runRemember(
      { logger: noopLogger },
      { text: '压缩后第一轮写入需审批', scope: 'private', action: 'add' },
      { senderIsOwner: true, sessionKey: dmKey, workspaceDir: dir },
      {
        registry,
        approvalStore: store,
        markProvenance: async () => undefined,
        now: () => new Date(t0 + 140_000),
      },
    );
    assert.equal(pendingRes.ok, false);
    assert.equal(pendingRes.status, 'pending_approval');
    if (pendingRes.status === 'pending_approval') {
      assert.equal(pendingRes.taintSource, 'compaction_summary');
      const persisted = store.getById(pendingRes.approvalId, t0 + 141_000);
      assert.equal(persisted?.taintSource, 'compaction_summary');
    }

    // 3. Second turn after compaction (no new taint) recovers direct write
    registry.begin(dmKey, true, t0 + 150_000);
    assert.equal(registry.check(dmKey, t0 + 150_000), 'ok');

    // 4. Clean session compaction does not carry taint
    registry.begin(cleanKey, true, t0);
    registry.enterCompaction(cleanKey, t0 + 1000);
    const cleanExit = registry.exitCompaction(cleanKey, t0 + 2000);
    assert.equal(cleanExit.taintCarried, false);
    registry.begin(cleanKey, true, t0 + 3000);
    assert.equal(registry.check(cleanKey, t0 + 3000), 'ok');

    // 5. clearSession (before_reset) purges all session trust and compaction state
    registry.taint(cleanKey, 'web_lookup', t0 + 4000);
    registry.enterCompaction(cleanKey, t0 + 5000);
    registry.clearSession(cleanKey);
    assert.equal(registry.peekCompactionTaintCarried(cleanKey), false);
    registry.begin(cleanKey, true, t0 + 6000);
    assert.equal(registry.check(cleanKey, t0 + 6000), 'ok');

    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mid-turn auto-compaction immediately taints active turn without re-running begin() to prevent HITL bypass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-midturn-compaction-'));
  try {
    const registry = new TurnTrustRegistry();
    const store = new SaulApprovalStore({ dbPath: join(dir, 'approvals.sqlite') });
    const dmKey = 'agent:main:whatsapp:direct:+15055034499';
    const t0 = 1_700_000_500_000;

    // Turn 1: tainted by screenshot / contract image
    registry.begin(dmKey, true, t0);
    registry.taint(dmKey, 'vision_image', t0);

    // Turn 2: starts clean via before_prompt_build -> begin()
    registry.begin(dmKey, true, t0 + 10_000);
    assert.equal(registry.check(dmKey, t0 + 10_000), 'ok');

    // Mid-turn auto-compaction triggers and completes inside Turn 2 (NO second begin() call)
    registry.enterCompaction(dmKey, t0 + 11_000);
    assert.equal(registry.check(dmKey, t0 + 11_500), 'untrusted_turn');
    const exitRes = registry.exitCompaction(dmKey, t0 + 12_000);
    assert.equal(exitRes.taintCarried, true);

    // Same-turn retry invoking saul_remember MUST be forced into Owner-only HITL (compaction_summary)
    assert.equal(registry.check(dmKey, t0 + 12_500), 'tainted_turn');
    assert.equal(registry.getTaintSource(dmKey), 'compaction_summary');

    const res = await runRemember(
      { logger: noopLogger },
      { text: '轮中自动压缩后同轮重试写入必须进审批', scope: 'private', action: 'add' },
      { senderIsOwner: true, sessionKey: dmKey, workspaceDir: dir },
      {
        registry,
        approvalStore: store,
        markProvenance: async () => undefined,
        now: () => new Date(t0 + 12_500),
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 'pending_approval');
    if (res.status === 'pending_approval') {
      assert.equal(res.taintSource, 'compaction_summary');
    }
    // Verify MEMORY.md was NOT written directly
    await assert.rejects(() => readFile(join(dir, 'MEMORY.md'), 'utf8'));

    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
