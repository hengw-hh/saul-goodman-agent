import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPrivacyBoundary, findPrivacyViolations } from './check-privacy-boundary.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-privacy-boundary.mjs', import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

test('allows seed templates, env examples, and normal source files', () => {
  const allowed = [
    '.env.example',
    'infra/.env.example',
    'workspace-seed/AGENTS.seed.md',
    'workspace-seed/IDENTITY.seed.md',
    'workspace-seed/MEMORY.seed.md',
    'workspace-seed/SOUL.seed.md',
    'workspace-seed/USER.seed.md',
    'plugins/saul/src/memory-store.ts',
    'plugins/saul/src/approval-store.ts',
    'plugins/saul/tests/approvals.test.ts',
    'plugins/saul/skills/saul-memory/SKILL.md',
    'apps/saul-web/approvals.test.mjs',
    'scripts/saul-approvals.mjs',
    'scripts/check-privacy-boundary.mjs',
  ];
  assert.deepEqual(findPrivacyViolations(allowed), []);
});

test('blocks tracked dotenv, .local, runtime memory files, memory dirs, and sqlite DBs', () => {
  const forbidden = [
    '.env',
    '.env.local',
    'infra/.env',
    'infra/.env.production',
    '.local/openclaw.json',
    '.local/workspace/SOUL.md',
    'MEMORY.md',
    'USER.md',
    'DREAMS.md',
    'nested/memory.md',
    'memory/sessions/group-1.md',
    'runtime/memory/notes.md',
    'data/saul-rag.sqlite',
    'data/saul-rag.sqlite-wal',
    'approvals/saul-approvals.sqlite',
    'runtime/approvals/queue.json',
    'saul-approvals.sqlite.bak',
  ];
  const violations = findPrivacyViolations(forbidden);
  assert.equal(violations.length, forbidden.length);
});

test('passes on the current repository checkout', () => {
  const result = checkPrivacyBoundary({ cwd: REPO_ROOT });
  assert.equal(result.ok, true, `Unexpected violations: ${result.violations.join('; ')}`);
  assert.ok(result.checkedCount > 20);
});

test('CLI exits non-zero when a repo tracks infra/.env or MEMORY.md', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'saul-privacy-test-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });
    mkdirSync(path.join(tmpDir, 'infra'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'workspace-seed'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'infra', '.env.example'), 'PORT=18799\n');
    writeFileSync(path.join(tmpDir, 'workspace-seed', 'MEMORY.seed.md'), '# seed\n');
    execFileSync('git', ['add', 'infra/.env.example', 'workspace-seed/MEMORY.seed.md'], {
      cwd: tmpDir,
    });

    const passOut = execFileSync(process.execPath, [SCRIPT_PATH], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.match(passOut, /PRIVACY_BOUNDARY_PASSED/u);

    writeFileSync(path.join(tmpDir, 'infra', '.env'), 'SECRET=1\n');
    writeFileSync(path.join(tmpDir, 'MEMORY.md'), '# private\n');
    execFileSync('git', ['add', '-f', 'infra/.env', 'MEMORY.md'], { cwd: tmpDir });

    let failed = false;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH], {
        cwd: tmpDir,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      failed = true;
      assert.notEqual(err.status, 0);
      const stderr = String(err.stderr ?? '');
      assert.match(stderr, /PRIVACY_BOUNDARY_FAILED/u);
      assert.match(stderr, /infra\/\.env/u);
      assert.match(stderr, /MEMORY\.md/u);
    }
    assert.equal(failed, true, 'Expected CLI to exit non-zero on tracked sensitive files');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
