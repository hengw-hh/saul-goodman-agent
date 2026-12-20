#!/usr/bin/env node
// Cross-platform tracked-file privacy & memory boundary guard (zero external dependencies).
// Enforces AGENTS.md: .env files, .local/, runtime MEMORY.md / USER.md / DREAMS.md,
// runtime memory/ directories, and SQLite databases must never be tracked in Git.
// Seed templates (workspace-seed/*.seed.md) and *.env.example templates are explicitly allowed.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const RUNTIME_MEMORY_BASENAMES = new Set(['memory.md', 'user.md', 'dreams.md']);
const FORBIDDEN_DB_EXTS = ['.sqlite', '.sqlite-wal', '.sqlite-shm'];

/**
 * Inspect a list of Git-tracked POSIX-like paths and return privacy boundary violations.
 * @param {string[]} files
 * @returns {string[]}
 */
export function findPrivacyViolations(files) {
  const violations = [];

  for (const rawFile of files) {
    const normalized = String(rawFile).replace(/\\/gu, '/').replace(/^\.\//u, '');
    if (!normalized) continue;

    const segments = normalized.split('/');
    const base = segments[segments.length - 1];
    const baseLower = base.toLowerCase();

    // 1. Block .env and .env.* anywhere except *.example templates (.env.example, infra/.env.example)
    if (baseLower === '.env' || (baseLower.startsWith('.env.') && !baseLower.endsWith('.example'))) {
      violations.push(`${normalized}: tracked dotenv file (use *.env.example templates only)`);
      continue;
    }

    // 2. Block anything inside .local/
    if (segments.some((seg) => seg.toLowerCase() === '.local')) {
      violations.push(`${normalized}: tracked file inside .local/ runtime directory`);
      continue;
    }

    // 3. Block runtime workspace memory files (MEMORY.md, USER.md, DREAMS.md)
    // Note: workspace-seed/MEMORY.seed.md & workspace-seed/USER.seed.md have ".seed.md" so they pass.
    if (RUNTIME_MEMORY_BASENAMES.has(baseLower)) {
      violations.push(`${normalized}: tracked runtime memory file (only workspace-seed/*.seed.md may be tracked)`);
      continue;
    }

    // 4. Block runtime memory/ directory (root memory/... or nested .../memory/...)
    if (segments.slice(0, -1).some((seg) => seg.toLowerCase() === 'memory')) {
      violations.push(`${normalized}: tracked file inside runtime memory/ directory`);
      continue;
    }

    // 5. Block runtime approvals/ directory (root approvals/... or nested .../approvals/...)
    if (segments.slice(0, -1).some((seg) => seg.toLowerCase() === 'approvals')) {
      violations.push(`${normalized}: tracked file inside runtime approvals/ directory`);
      continue;
    }

    // 6. Block runtime SQLite database files (including saul-approvals.sqlite* anywhere)
    if (
      FORBIDDEN_DB_EXTS.some((ext) => baseLower.endsWith(ext)) ||
      baseLower.startsWith('saul-approvals.sqlite')
    ) {
      violations.push(`${normalized}: tracked runtime SQLite database file`);
    }
  }

  return violations;
}

/**
 * List Git-tracked files in a repository working directory.
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function listTrackedFiles(cwd = process.cwd()) {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd,
    encoding: 'utf8',
  });
  return output.split('\0').filter(Boolean);
}

/**
 * Run privacy boundary check against a Git repository.
 * @param {{ cwd?: string }} [options]
 * @returns {{ ok: boolean, checkedCount: number, violations: string[] }}
 */
export function checkPrivacyBoundary(options = {}) {
  const files = listTrackedFiles(options.cwd ?? process.cwd());
  const violations = findPrivacyViolations(files);
  return {
    ok: violations.length === 0,
    checkedCount: files.length,
    violations,
  };
}

const isDirectRun =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const result = checkPrivacyBoundary();
  if (!result.ok) {
    console.error('PRIVACY_BOUNDARY_FAILED');
    for (const violation of result.violations) {
      console.error(` - ${violation}`);
    }
    process.exit(1);
  }
  console.log(`PRIVACY_BOUNDARY_PASSED (${result.checkedCount} tracked files checked)`);
}
