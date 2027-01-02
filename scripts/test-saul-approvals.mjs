import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  approveById,
  listApprovals,
  pruneApprovals,
  rejectById,
  runApprovalsCli,
} from './saul-approvals.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./saul-approvals.mjs', import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function initDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS saul_approvals (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      session_key_hash TEXT NOT NULL,
      chat_kind TEXT NOT NULL,
      owner_required INTEGER NOT NULL DEFAULT 1,
      taint_source TEXT NOT NULL,
      scope TEXT NOT NULL,
      action TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      relative_path TEXT,
      payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      preview TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_by_hash TEXT,
      decision_channel TEXT,
      resumed_at INTEGER,
      result_summary TEXT
    );
  `);
  return db;
}

function seedRow(db, overrides = {}) {
  const now = overrides.now ?? Date.now();
  const payloadJson =
    overrides.payload_json ??
    JSON.stringify({
      scope: overrides.scope ?? 'private',
      action: overrides.action ?? 'add',
      text: overrides.text ?? '记住客户偏好',
      relativePath: null,
    });
  const payloadHash = overrides.payload_hash ?? sha256(payloadJson);
  db.prepare(`
    INSERT INTO saul_approvals (
      id, status, session_key_hash, chat_kind, owner_required, taint_source,
      scope, action, workspace_dir, relative_path, payload_json, payload_hash,
      preview, created_at, expires_at, decided_at, decided_by_hash,
      decision_channel, resumed_at, result_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    overrides.id ?? 'SA-CLI01',
    overrides.status ?? 'pending',
    overrides.session_key_hash ?? 'secret-sess-hash',
    overrides.chat_kind ?? 'direct',
    overrides.owner_required ?? 1,
    overrides.taint_source ?? 'web_lookup',
    overrides.scope ?? 'private',
    overrides.action ?? 'add',
    overrides.workspace_dir ?? '/hidden/workspace/path',
    overrides.relative_path ?? null,
    payloadJson,
    payloadHash,
    overrides.preview ?? '记住客户偏好',
    overrides.created_at ?? now - 10_000,
    overrides.expires_at ?? now + 60_000,
    overrides.decided_at ?? null,
    overrides.decided_by_hash ?? null,
    overrides.decision_channel ?? null,
    overrides.resumed_at ?? null,
    overrides.result_summary ?? null,
  );
}

test('listApprovals handles missing DB and auto-expires stale rows without leaking secrets', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'saul-approvals-cli-'));
  try {
    const missing = listApprovals({ dbPath: join(tmp, 'none.sqlite') });
    assert.deepEqual(missing, { ok: true, available: false, items: [], expiredCount: 0, pendingCount: 0 });

    const dbPath = join(tmp, 'approvals.sqlite');
    const now = 1_700_000_000_000;
    const db = initDb(dbPath);
    seedRow(db, { id: 'SA-PEND2', now, expires_at: now + 60_000, preview: '活跃审批预览' });
    seedRow(db, { id: 'SA-STAL2', now, expires_at: now - 5_000, preview: '过期审批预览' });
    db.close();

    const list = listApprovals({ dbPath, status: 'pending', now: () => now });
    assert.equal(list.ok, true);
    assert.equal(list.available, true);
    assert.equal(list.expiredCount, 1);
    assert.equal(list.pendingCount, 1);
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].id, 'SA-PEND2');
    const serialized = JSON.stringify(list);
    assert.ok(!serialized.includes('/hidden/workspace/path'));
    assert.ok(!serialized.includes('secret-sess-hash'));
    assert.ok(!serialized.includes('payload_json'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('approveById enforces hash integrity, atomic CAS, and updates resumed / resume_failed', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'saul-approvals-approve-'));
  try {
    const dbPath = join(tmp, 'approvals.sqlite');
    const now = 1_700_000_000_000;
    const db = initDb(dbPath);
    seedRow(db, { id: 'SA-OK002', now, expires_at: now + 60_000 });
    seedRow(db, {
      id: 'SA-BADH2',
      now,
      payload_json: JSON.stringify({ scope: 'private', action: 'add', text: 'tampered', relativePath: null }),
      payload_hash: sha256(JSON.stringify({ scope: 'private', action: 'add', text: 'original', relativePath: null })),
      expires_at: now + 60_000,
    });
    seedRow(db, { id: 'SA-FAIL2', now, expires_at: now + 60_000 });
    db.close();

    let calls = 0;
    const res = await approveById('sa-ok002', {
      dbPath,
      now: () => now,
      resumeRunner: async (row) => {
        calls++;
        assert.equal(row.id, 'SA-OK002');
        return { ok: true, summary: 'archived_ok' };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.approval.status, 'resumed');
    assert.equal(res.approval.decisionChannel, 'cli');
    assert.equal(calls, 1);

    // Replay must fail without invoking runner again
    const replay = await approveById('SA-OK002', {
      dbPath,
      now: () => now,
      resumeRunner: async () => {
        calls++;
        return { ok: true };
      },
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.error, 'already_decided_or_expired');
    assert.equal(calls, 1);

    // Hash mismatch must refuse
    const badHash = await approveById('SA-BADH2', {
      dbPath,
      now: () => now,
      resumeRunner: async () => {
        calls++;
        return { ok: true };
      },
    });
    assert.equal(badHash.ok, false);
    assert.equal(badHash.error, 'payload_hash_mismatch');
    assert.equal(badHash.approval.status, 'resume_failed');
    assert.equal(calls, 1);

    // Runner failure marks resume_failed
    const failed = await approveById('SA-FAIL2', {
      dbPath,
      now: () => now,
      resumeRunner: async () => ({ ok: false, error: 'runtime_unavailable' }),
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'resume_failed');
    assert.equal(failed.approval.status, 'resume_failed');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejectById and pruneApprovals work cleanly via programmatic API and direct CLI', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'saul-approvals-prune-'));
  try {
    const dbPath = join(tmp, 'approvals.sqlite');
    const now = Date.now();
    const db = initDb(dbPath);
    seedRow(db, { id: 'SA-REJ22', now, expires_at: now + 60_000 });
    seedRow(db, {
      id: 'SA-OLD22',
      status: 'rejected',
      now,
      created_at: now - 10 * DAY_MS,
      expires_at: now - 9 * DAY_MS,
      decided_at: now - 10 * DAY_MS,
    });
    seedRow(db, {
      id: 'SA-EXP22',
      status: 'pending',
      now,
      created_at: now - 2 * DAY_MS,
      expires_at: now - 1000,
    });
    db.close();

    // Direct CLI list --json
    const listOut = execFileSync(process.execPath, [SCRIPT_PATH, 'list', '--db', dbPath, '--json'], {
      encoding: 'utf8',
    });
    const listJson = JSON.parse(listOut);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.pendingCount, 1);
    assert.equal(listJson.items[0].id, 'SA-REJ22');

    // Direct CLI reject
    const rejOut = execFileSync(process.execPath, [SCRIPT_PATH, 'reject', 'SA-REJ22', '--db', dbPath, '--json'], {
      encoding: 'utf8',
    });
    const rejJson = JSON.parse(rejOut);
    assert.equal(rejJson.ok, true);
    assert.equal(rejJson.approval.status, 'rejected');

    // Reject replay fails
    const replay = rejectById('SA-REJ22', { dbPath });
    assert.equal(replay.ok, false);
    assert.equal(replay.error, 'already_decided_or_expired');

    // Direct CLI prune removes rows older than 7 days
    const pruneOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'prune', '--db', dbPath, '--older-than-days', '7', '--json'],
      { encoding: 'utf8' },
    );
    const pruneJson = JSON.parse(pruneOut);
    assert.equal(pruneJson.ok, true);
    assert.equal(pruneJson.deletedCount, 1);

    // Programmatic runApprovalsCli handles unknown command with exit code 1
    let stderrMsg = '';
    const badCode = await runApprovalsCli(['bogus'], {
      stdout: () => {},
      stderr: (m) => { stderrMsg = m; },
    });
    assert.equal(badCode, 1);
    assert.match(stderrMsg, /Unknown command/u);

    // Sanity check direct pruneApprovals helper on missing DB
    const missingPrune = pruneApprovals({ dbPath: join(tmp, 'missing.sqlite') });
    assert.equal(missingPrune.ok, true);
    assert.equal(missingPrune.available, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-2: CLI approveById remaps Docker container workspaceDir and forwards envFile for cold forget', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'saul-approvals-cli-remap-'));
  try {
    const dbPath = join(tmp, 'approvals.sqlite');
    const hostWs = join(tmp, 'host-ws');
    const ragDbPath = join(tmp, 'rag.sqlite');
    const envFile = join(tmp, 'cli.env');
    const groupNs = 'group:abcdef1234567890';
    writeFileSync(envFile, `SAUL_DB_BACKEND=sqlite\nSAUL_RAG_DB_PATH=${ragDbPath}\n`);

    const now = Date.now();
    const ragDb = new DatabaseSync(ragDbPath);
    ragDb.exec(`
      CREATE TABLE documents (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        namespace TEXT NOT NULL,
        doc_type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    ragDb
      .prepare(
        `INSERT INTO documents (id, namespace, doc_type, title, content, metadata_json, content_hash, created_at, updated_at)
         VALUES ('cold:cli:1', ?, 'group_memory', 't', '需要忘掉的旧群规则：周五晚十点汇报', '{}', 'h', ?, ?)`,
      )
      .run(groupNs, now, now);
    ragDb.close();

    const db = initDb(dbPath);
    db.exec('ALTER TABLE saul_approvals ADD COLUMN cold_namespace TEXT;');
    const payload = {
      scope: 'public',
      action: 'forget',
      text: '周五晚十点汇报',
      relativePath: 'memory/sessions/group-cli-abcdef12.md',
      coldNamespace: groupNs,
    };
    const payloadJson = JSON.stringify(payload);
    db.prepare(`
      INSERT INTO saul_approvals (
        id, status, session_key_hash, chat_kind, owner_required, taint_source,
        scope, action, workspace_dir, relative_path, cold_namespace, payload_json, payload_hash,
        preview, created_at, expires_at
      ) VALUES ('SA-CLI99', 'pending', 'sess-cli', 'group', 1, 'web_lookup', 'public', 'forget', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      '/home/node/.openclaw/workspace',
      payload.relativePath,
      groupNs,
      payloadJson,
      sha256(payloadJson),
      payload.text,
      now - 1000,
      now + 60_000,
    );
    db.close();

    const res = await approveById('SA-CLI99', {
      dbPath,
      envFile,
      env: {},
      workspaceDir: hostWs,
      now: () => now,
    });
    assert.equal(res.ok, true, `CLI approve failed: ${JSON.stringify(res)}`);
    assert.equal(res.approval.status, 'resumed');

    const checkRag = new DatabaseSync(ragDbPath, { readOnly: true });
    const countRow = checkRag.prepare('SELECT COUNT(*) AS n FROM documents').get();
    checkRag.close();
    assert.equal(Number(countRow.n), 0, 'cold memory in original group coldNamespace should be forgotten');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
