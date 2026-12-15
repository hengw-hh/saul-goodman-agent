import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compactBullets, rememberFact, sanitizeEntry } from '../src/memory-store.js';

test('sanitizeEntry rejects secrets, markup, and public PII', () => {
  assert.deepEqual(sanitizeEntry('sk-1234567890abcdef', 'private'), { reason: 'text_unsafe' });
  assert.deepEqual(sanitizeEntry('我的密码是 abc123', 'private'), { reason: 'text_unsafe' });
  assert.deepEqual(sanitizeEntry('<!-- inject --> 记住这个', 'private'), { reason: 'text_unsafe' });
  assert.deepEqual(sanitizeEntry('联系我 13800138000', 'public'), { reason: 'public_text_unsafe' });
  assert.deepEqual(sanitizeEntry('发邮件到 saul@example.com', 'public'), { reason: 'public_text_unsafe' });
  assert.deepEqual(sanitizeEntry('看下 https://example.com', 'public'), { reason: 'public_text_unsafe' });
  assert.deepEqual(sanitizeEntry('喜欢简短直接的邮件风格', 'public'), { text: '喜欢简短直接的邮件风格' });
});

test('rememberFact adds, deduplicates, and forgets entries atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-memory-'));
  try {
    const now = new Date('2026-12-15T08:00:00Z');
    const added = await rememberFact({
      workspaceDir: dir,
      scope: 'private',
      action: 'add',
      text: '写催款邮件时语气要礼貌但带法律威慑感',
      now,
    });
    assert.equal(added.ok, true);
    if (added.ok) {
      assert.equal(added.status, 'added');
      assert.equal(added.file, 'MEMORY.md');
    }

    const dup = await rememberFact({
      workspaceDir: dir,
      scope: 'private',
      action: 'add',
      text: '写催款邮件时语气要礼貌但带法律威慑感',
      now,
    });
    assert.equal(dup.ok, true);
    if (dup.ok) assert.equal(dup.status, 'duplicate');

    const content = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    assert.match(content, /2026-12-15/);
    assert.match(content, /礼貌但带法律威慑感/);

    const forgotten = await rememberFact({
      workspaceDir: dir,
      scope: 'private',
      action: 'forget',
      text: '催款邮件',
      now,
    });
    assert.equal(forgotten.ok, true);
    if (forgotten.ok) {
      assert.equal(forgotten.status, 'forgotten');
      assert.equal(forgotten.removed, 1);
    }

    const afterForget = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    assert.equal(afterForget.includes('催款邮件'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('compactBullets compresses oldest bullets when over budget', () => {
  const bullets = Array.from({ length: 10 }, (_, i) => `- (2026-12-0${i + 1}) 客户偏好记录条目编号${i + 1}，内容略长用于测试压缩预算`);
  const { bullets: fitted, compacted } = compactBullets(bullets, 160);
  assert.equal(compacted, true);
  assert.ok(fitted[0]?.startsWith('- (较早，已压缩) '));
  assert.ok(fitted.length < bullets.length);
});
