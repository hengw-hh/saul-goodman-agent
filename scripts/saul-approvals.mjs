#!/usr/bin/env node
// Zero-dependency Node 24 CLI for inspecting and deciding Saul HITL approval records.
// Usage:
//   node scripts/saul-approvals.mjs list [--status pending|all] [--db <path>] [--json]
//   node scripts/saul-approvals.mjs approve <SA-XXXXX> [--db <path>] [--json]
//   node scripts/saul-approvals.mjs reject <SA-XXXXX> [--db <path>] [--json]
//   node scripts/saul-approvals.mjs prune [--older-than-days <N>] [--db <path>] [--json]

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DEFAULT_DB_PATH = join(REPO_ROOT, '.local', 'approvals', 'saul-approvals.sqlite');
const DEFAULT_ENV_FILE = join(REPO_ROOT, 'infra', '.env');
const APPROVAL_ID_RE = /^SA-[A-Z0-9]{5,8}$/iu;
const CLI_ACTOR_HASH = createHash('sha256').update('cli_owner', 'utf8').digest('hex').slice(0, 16);
const DAY_MS = 24 * 60 * 60 * 1000;

function readEnvFileSafe(path = DEFAULT_ENV_FILE) {
  if (!path || !existsSync(path)) return {};
  const out = {};
  try {
    for (const raw of readFileSync(path, 'utf8').split(/\r?\n/u)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim().replace(/^export\s+/u, '');
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
  } catch {
    return {};
  }
  return out;
}

let cachedPgRuntime;
async function loadPgRuntime() {
  if (!cachedPgRuntime) {
    const modUrl = pathToFileURL(join(REPO_ROOT, 'plugins', 'saul', 'dist', 'approvals-runtime.js')).href;
    cachedPgRuntime = await import(modUrl);
  }
  return cachedPgRuntime;
}

function sanitizePgRecord(rec) {
  return {
    id: String(rec.id),
    status: String(rec.status),
    chatKind: String(rec.chatKind),
    ownerRequired: Boolean(rec.ownerRequired),
    taintSource: String(rec.taintSource),
    scope: String(rec.scope),
    action: String(rec.action),
    preview: String(rec.preview),
    createdAt: Number(rec.createdAt),
    expiresAt: Number(rec.expiresAt),
    decidedAt: rec.decidedAt == null ? null : Number(rec.decidedAt),
    decisionChannel: rec.decisionChannel == null ? null : String(rec.decisionChannel),
    resumedAt: rec.resumedAt == null ? null : Number(rec.resumedAt),
    resultSummary: rec.resultSummary == null ? null : String(rec.resultSummary),
  };
}

async function resolveCliPgStore(options = {}) {
  if (options.pgStore) return { store: options.pgStore, owns: false };
  if (options.dbPath) return null;
  const mergedEnv = { ...readEnvFileSafe(options.envFile), ...(options.env ?? process.env) };
  const rawBackend = options.databaseUrl ? 'postgres' : mergedEnv.SAUL_DB_BACKEND;
  if (!rawBackend || !['postgres', 'postgresql', 'pg'].includes(String(rawBackend).trim().toLowerCase())) {
    return null;
  }
  const mod = await loadPgRuntime();
  const url = mod.resolveDatabaseUrl(options.databaseUrl, mergedEnv, { defaultHost: '127.0.0.1' });
  if (!url) return null;
  return { store: new mod.PgApprovalStore({ databaseUrl: url }), owns: true };
}

export async function listApprovalsPg(store, options = {}) {
  const status = options.status === 'all' ? 'all' : 'pending';
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const limit = Math.max(1, Math.min(200, Number.isFinite(options.limit) ? Math.floor(options.limit) : 50));
  const expiredCount = await store.expireStale(now);
  const items = await store.list({ status, limit, nowMs: now });
  const pendingCount = await store.countPending(now);
  return {
    ok: true,
    available: true,
    items: items.map(sanitizePgRecord),
    expiredCount,
    pendingCount,
  };
}

export async function approveByIdPg(store, rawId, options = {}) {
  if (typeof rawId !== 'string' || !APPROVAL_ID_RE.test(rawId.trim())) {
    return { ok: false, error: 'invalid_approval_id', message: 'Approval ID must match SA- followed by 5-8 alphanumeric chars.' };
  }
  const id = rawId.trim().toUpperCase();
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const resumeRunner =
    typeof options.resumeRunner === 'function'
      ? options.resumeRunner
      : (row) => defaultResumeRunner(row, options);
  const now = nowFn();
  const decision = await store.decide({
    id,
    decision: 'approved',
    decidedBy: 'cli_owner',
    channel: 'cli',
    nowMs: now,
  });
  if (!decision.ok) {
    if (decision.reason === 'not_found') {
      return { ok: false, error: 'approval_not_found', message: `Approval ${id} not found.` };
    }
    if (decision.reason === 'payload_hash_mismatch') {
      return {
        ok: false,
        error: 'payload_hash_mismatch',
        message: `Payload hash mismatch for ${id}; refused to execute.`,
        approval: decision.record ? sanitizePgRecord(decision.record) : undefined,
      };
    }
    return {
      ok: false,
      error: 'already_decided_or_expired',
      message: `Approval ${id} was already decided or expired.`,
      approval: decision.record ? sanitizePgRecord(decision.record) : undefined,
    };
  }
  let resumeResult;
  try {
    resumeResult = await resumeRunner(decision.record);
  } catch (err) {
    resumeResult = { ok: false, error: 'resume_threw', message: String(err?.message ?? err).slice(0, 200) };
  }
  const finishedAt = nowFn();
  const ok = Boolean(resumeResult && resumeResult.ok === true);
  const summary = ok
    ? String(resumeResult.summary ?? resumeResult.resultSummary ?? 'resumed').slice(0, 240)
    : String(resumeResult?.error ?? resumeResult?.message ?? 'resume_failed').slice(0, 240);
  const updated = ok
    ? (await store.markResumed(id, summary, finishedAt)) ?? decision.record
    : (await store.markResumeFailed(id, summary, finishedAt)) ?? decision.record;
  if (!ok) {
    return {
      ok: false,
      error: 'resume_failed',
      message: String(resumeResult?.message ?? summary),
      approval: sanitizePgRecord(updated),
    };
  }
  return { ok: true, approval: sanitizePgRecord(updated), summary };
}

export async function rejectByIdPg(store, rawId, options = {}) {
  if (typeof rawId !== 'string' || !APPROVAL_ID_RE.test(rawId.trim())) {
    return { ok: false, error: 'invalid_approval_id', message: 'Approval ID must match SA- followed by 5-8 alphanumeric chars.' };
  }
  const id = rawId.trim().toUpperCase();
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const decision = await store.decide({
    id,
    decision: 'rejected',
    decidedBy: 'cli_owner',
    channel: 'cli',
    nowMs: now,
  });
  if (!decision.ok) {
    if (decision.reason === 'not_found') {
      return { ok: false, error: 'approval_not_found', message: `Approval ${id} not found.` };
    }
    return {
      ok: false,
      error: 'already_decided_or_expired',
      message: `Approval ${id} is already ${decision.record?.status ?? 'decided'}.`,
      approval: decision.record ? sanitizePgRecord(decision.record) : undefined,
    };
  }
  return { ok: true, approval: sanitizePgRecord(decision.record) };
}

export async function pruneApprovalsPg(store, options = {}) {
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const olderThanDays =
    typeof options.olderThanDays === 'number' && Number.isFinite(options.olderThanDays) && options.olderThanDays >= 0
      ? options.olderThanDays
      : 7;
  const res = await store.prune({ olderThanMs: olderThanDays * DAY_MS, nowMs: now });
  return {
    ok: true,
    available: true,
    expiredCount: res.expiredCount,
    deletedCount: res.deletedCount,
    olderThanDays,
  };
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function resolveDbPath(options = {}) {
  return options.dbPath || process.env.SAUL_APPROVAL_DB_PATH || DEFAULT_DB_PATH;
}

function openDb(dbPath) {
  const db = new DatabaseSync(dbPath, { open: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 2000;');
  return db;
}

function hasTable(db) {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'saul_approvals'").get(),
  );
}

function sanitizeRow(row) {
  return {
    id: String(row.id),
    status: String(row.status),
    chatKind: String(row.chat_kind),
    ownerRequired: Boolean(row.owner_required),
    taintSource: String(row.taint_source),
    scope: String(row.scope),
    action: String(row.action),
    preview: String(row.preview),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    decidedAt: row.decided_at == null ? null : Number(row.decided_at),
    decisionChannel: row.decision_channel == null ? null : String(row.decision_channel),
    resumedAt: row.resumed_at == null ? null : Number(row.resumed_at),
    resultSummary: row.result_summary == null ? null : String(row.result_summary),
  };
}

function buildHostRuntimeEnv(options = {}) {
  const merged = { ...readEnvFileSafe(options.envFile), ...(options.env ?? process.env) };
  if (!merged.SAUL_POSTGRES_HOST || !String(merged.SAUL_POSTGRES_HOST).trim()) {
    merged.SAUL_POSTGRES_HOST = '127.0.0.1';
  }
  return merged;
}

async function defaultResumeRunner(row, options = {}) {
  try {
    const modUrl = pathToFileURL(join(REPO_ROOT, 'plugins', 'saul', 'dist', 'approvals-runtime.js')).href;
    const mod = await import(modUrl);
    if (typeof mod.resumeApprovedMemoryWrite !== 'function') {
      return { ok: false, error: 'approvals_runtime_unavailable' };
    }
    const runtimeEnv = buildHostRuntimeEnv(options);
    return await mod.resumeApprovedMemoryWrite(row, {
      env: runtimeEnv,
      ...(options.workspaceDir ? { workspaceDirOverride: options.workspaceDir } : {}),
      fallbackWorkspaceDir: options.fallbackWorkspaceDir ?? join(REPO_ROOT, '.local', 'workspace'),
    });
  } catch (err) {
    const code = err?.code === 'ERR_MODULE_NOT_FOUND' ? 'approvals_runtime_unavailable' : 'resume_error';
    return { ok: false, error: code, message: String(err?.message ?? err).slice(0, 200) };
  }
}

export function listApprovals(options = {}) {
  const dbPath = resolveDbPath(options);
  const status = options.status === 'all' ? 'all' : 'pending';
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const limit = Math.max(1, Math.min(200, Number.isFinite(options.limit) ? Math.floor(options.limit) : 50));

  if (!existsSync(dbPath)) {
    return { ok: true, available: false, items: [], expiredCount: 0, pendingCount: 0 };
  }

  let db;
  try {
    db = openDb(dbPath);
    if (!hasTable(db)) {
      return { ok: true, available: false, items: [], expiredCount: 0, pendingCount: 0 };
    }
    const expRes = db
      .prepare("UPDATE saul_approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?")
      .run(now);
    const cols =
      'id, status, chat_kind, owner_required, taint_source, scope, action, preview, created_at, expires_at, decided_at, decision_channel, resumed_at, result_summary';
    const rows =
      status === 'all'
        ? db.prepare(`SELECT ${cols} FROM saul_approvals ORDER BY created_at DESC LIMIT ?`).all(limit)
        : db.prepare(`SELECT ${cols} FROM saul_approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT ?`).all(limit);
    const pendingRow = db.prepare("SELECT COUNT(*) AS n FROM saul_approvals WHERE status = 'pending'").get();
    return {
      ok: true,
      available: true,
      items: rows.map(sanitizeRow),
      expiredCount: Number(expRes.changes ?? 0),
      pendingCount: Number(pendingRow?.n ?? 0),
    };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export async function approveById(rawId, options = {}) {
  if (typeof rawId !== 'string' || !APPROVAL_ID_RE.test(rawId.trim())) {
    return { ok: false, error: 'invalid_approval_id', message: 'Approval ID must match SA- followed by 5-8 alphanumeric chars.' };
  }
  const id = rawId.trim().toUpperCase();
  const dbPath = resolveDbPath(options);
  if (!existsSync(dbPath)) {
    return { ok: false, error: 'approval_not_found', message: `Approval database not found for ${id}.` };
  }

  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const resumeRunner =
    typeof options.resumeRunner === 'function'
      ? options.resumeRunner
      : (row) => defaultResumeRunner(row, options);
  const now = nowFn();

  let claimedRow;
  let db;
  try {
    db = openDb(dbPath);
    if (!hasTable(db)) {
      return { ok: false, error: 'approval_not_found', message: `Approval ${id} not found.` };
    }
    db.prepare("UPDATE saul_approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?").run(now);
    const existing = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id);
    if (!existing) {
      return { ok: false, error: 'approval_not_found', message: `Approval ${id} not found.` };
    }
    if (existing.status !== 'pending') {
      return {
        ok: false,
        error: 'already_decided_or_expired',
        message: `Approval ${id} is already ${existing.status}.`,
        approval: sanitizeRow(existing),
      };
    }
    const actualHash = sha256Hex(existing.payload_json);
    if (actualHash !== String(existing.payload_hash)) {
      db.prepare(
        "UPDATE saul_approvals SET status = 'resume_failed', decided_at = ?, decided_by_hash = ?, decision_channel = 'cli', resumed_at = ?, result_summary = 'payload_hash_mismatch' WHERE id = ? AND status = 'pending'",
      ).run(now, CLI_ACTOR_HASH, now, id);
      const failed = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id);
      return {
        ok: false,
        error: 'payload_hash_mismatch',
        message: `Payload hash mismatch for ${id}; refused to execute.`,
        approval: failed ? sanitizeRow(failed) : undefined,
      };
    }
    const cas = db
      .prepare(
        "UPDATE saul_approvals SET status = 'approved', decided_at = ?, decided_by_hash = ?, decision_channel = 'cli' WHERE id = ? AND status = 'pending' AND expires_at > ?",
      )
      .run(now, CLI_ACTOR_HASH, id, now);
    if (Number(cas.changes) !== 1) {
      const latest = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id);
      return {
        ok: false,
        error: 'already_decided_or_expired',
        message: `Approval ${id} was already decided or expired.`,
        approval: latest ? sanitizeRow(latest) : undefined,
      };
    }
    claimedRow = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id);
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }

  let resumeResult;
  try {
    resumeResult = await resumeRunner(claimedRow);
  } catch (err) {
    resumeResult = { ok: false, error: 'resume_threw', message: String(err?.message ?? err).slice(0, 200) };
  }

  const finishedAt = nowFn();
  const ok = Boolean(resumeResult && resumeResult.ok === true);
  const summary = ok
    ? String(resumeResult.summary ?? resumeResult.resultSummary ?? 'resumed').slice(0, 240)
    : String(resumeResult?.error ?? resumeResult?.message ?? 'resume_failed').slice(0, 240);

  let updatedRow = claimedRow;
  try {
    db = openDb(dbPath);
    db.prepare(
      'UPDATE saul_approvals SET status = ?, resumed_at = ?, result_summary = ? WHERE id = ? AND status = ?',
    ).run(ok ? 'resumed' : 'resume_failed', finishedAt, summary, id, 'approved');
    updatedRow = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id) ?? claimedRow;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }

  if (!ok) {
    return {
      ok: false,
      error: 'resume_failed',
      message: String(resumeResult?.message ?? summary),
      approval: sanitizeRow(updatedRow),
    };
  }
  return {
    ok: true,
    approval: sanitizeRow(updatedRow),
    summary,
  };
}

export function rejectById(rawId, options = {}) {
  if (typeof rawId !== 'string' || !APPROVAL_ID_RE.test(rawId.trim())) {
    return { ok: false, error: 'invalid_approval_id', message: 'Approval ID must match SA- followed by 5-8 alphanumeric chars.' };
  }
  const id = rawId.trim().toUpperCase();
  const dbPath = resolveDbPath(options);
  if (!existsSync(dbPath)) {
    return { ok: false, error: 'approval_not_found', message: `Approval database not found for ${id}.` };
  }
  const now = typeof options.now === 'function' ? options.now() : Date.now();

  let db;
  try {
    db = openDb(dbPath);
    if (!hasTable(db)) {
      return { ok: false, error: 'approval_not_found', message: `Approval ${id} not found.` };
    }
    db.prepare("UPDATE saul_approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?").run(now);
    const existing = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id);
    if (!existing) {
      return { ok: false, error: 'approval_not_found', message: `Approval ${id} not found.` };
    }
    const cas = db
      .prepare(
        "UPDATE saul_approvals SET status = 'rejected', decided_at = ?, decided_by_hash = ?, decision_channel = 'cli', result_summary = 'rejected_by_owner' WHERE id = ? AND status = 'pending' AND expires_at > ?",
      )
      .run(now, CLI_ACTOR_HASH, id, now);
    if (Number(cas.changes) !== 1) {
      const latest = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id);
      return {
        ok: false,
        error: 'already_decided_or_expired',
        message: `Approval ${id} is already ${latest?.status ?? 'decided'}.`,
        approval: latest ? sanitizeRow(latest) : undefined,
      };
    }
    const updated = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id);
    return { ok: true, approval: sanitizeRow(updated) };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export function pruneApprovals(options = {}) {
  const dbPath = resolveDbPath(options);
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const olderThanDays =
    typeof options.olderThanDays === 'number' && Number.isFinite(options.olderThanDays) && options.olderThanDays >= 0
      ? options.olderThanDays
      : 7;
  const cutoff = now - olderThanDays * DAY_MS;

  if (!existsSync(dbPath)) {
    return { ok: true, available: false, expiredCount: 0, deletedCount: 0, olderThanDays };
  }

  let db;
  try {
    db = openDb(dbPath);
    if (!hasTable(db)) {
      return { ok: true, available: false, expiredCount: 0, deletedCount: 0, olderThanDays };
    }
    const expRes = db
      .prepare("UPDATE saul_approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?")
      .run(now);
    const delRes = db
      .prepare(
        "DELETE FROM saul_approvals WHERE status IN ('approved', 'rejected', 'cancelled', 'expired', 'resumed', 'resume_failed') AND COALESCE(resumed_at, decided_at, expires_at, created_at) < ?",
      )
      .run(cutoff);
    return {
      ok: true,
      available: true,
      expiredCount: Number(expRes.changes ?? 0),
      deletedCount: Number(delRes.changes ?? 0),
      olderThanDays,
    };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {
    json: false,
    status: 'pending',
    dbPath: undefined,
    databaseUrl: undefined,
    olderThanDays: 7,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--db' && i + 1 < argv.length) {
      flags.dbPath = argv[++i];
    } else if (arg.startsWith('--db=')) {
      flags.dbPath = arg.slice('--db='.length);
    } else if (arg === '--database-url' && i + 1 < argv.length) {
      flags.databaseUrl = argv[++i];
    } else if (arg.startsWith('--database-url=')) {
      flags.databaseUrl = arg.slice('--database-url='.length);
    } else if (arg === '--status' && i + 1 < argv.length) {
      flags.status = argv[++i];
    } else if (arg.startsWith('--status=')) {
      flags.status = arg.slice('--status='.length);
    } else if (arg === '--older-than-days' && i + 1 < argv.length) {
      flags.olderThanDays = Number(argv[++i]);
    } else if (arg.startsWith('--older-than-days=')) {
      flags.olderThanDays = Number(arg.slice('--older-than-days='.length));
    } else if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function formatTable(items) {
  if (items.length === 0) return 'No approvals found.';
  const lines = ['ID         STATUS         SCOPE    ACTION  SOURCE         PREVIEW'];
  for (const item of items) {
    const id = item.id.padEnd(10);
    const st = item.status.padEnd(14);
    const sc = item.scope.padEnd(8);
    const ac = item.action.padEnd(7);
    const src = item.taintSource.slice(0, 14).padEnd(14);
    const preview = item.preview.replace(/\s+/gu, ' ').slice(0, 60);
    lines.push(`${id} ${st} ${sc} ${ac} ${src} ${preview}`);
  }
  return lines.join('\n');
}

export async function runApprovalsCli(argv, deps = {}) {
  const { positional, flags } = parseCliArgs(argv);
  const cmd = positional[0];
  const stdout = deps.stdout ?? ((msg) => console.log(msg));
  const stderr = deps.stderr ?? ((msg) => console.error(msg));
  const baseOpts = {
    ...(flags.dbPath ? { dbPath: flags.dbPath } : {}),
    ...(flags.databaseUrl ? { databaseUrl: flags.databaseUrl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.resumeRunner ? { resumeRunner: deps.resumeRunner } : {}),
    ...(deps.pgStore ? { pgStore: deps.pgStore } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.envFile !== undefined ? { envFile: deps.envFile } : {}),
  };

  if (!cmd || flags.help) {
    stdout(
      [
        'Usage: node scripts/saul-approvals.mjs <command> [args] [options]',
        'Commands: list | approve <SA-XXXXX> | reject <SA-XXXXX> | prune',
        'Options:  --db <path>  --database-url <url>  --status <pending|all>  --older-than-days <N>  --json',
      ].join('\n'),
    );
    return cmd ? 0 : 1;
  }

  const pgCtx = await resolveCliPgStore(baseOpts);
  try {
    if (cmd === 'list') {
      const result = pgCtx
        ? await listApprovalsPg(pgCtx.store, { ...baseOpts, status: flags.status })
        : listApprovals({ ...baseOpts, status: flags.status });
      if (flags.json) stdout(JSON.stringify(result, null, 2));
      else stdout(result.available ? formatTable(result.items) : 'Approval database not initialized yet.');
      return 0;
    }

    if (cmd === 'approve') {
      const result = pgCtx
        ? await approveByIdPg(pgCtx.store, positional[1], baseOpts)
        : await approveById(positional[1], baseOpts);
      if (flags.json) stdout(JSON.stringify(result, null, 2));
      else if (result.ok) stdout(`APPROVED ${result.approval.id} -> ${result.approval.status} (${result.summary})`);
      else stderr(`REFUSED ${result.error}: ${result.message}`);
      return result.ok ? 0 : 1;
    }

    if (cmd === 'reject') {
      const result = pgCtx
        ? await rejectByIdPg(pgCtx.store, positional[1], baseOpts)
        : rejectById(positional[1], baseOpts);
      if (flags.json) stdout(JSON.stringify(result, null, 2));
      else if (result.ok) stdout(`REJECTED ${result.approval.id}`);
      else stderr(`REFUSED ${result.error}: ${result.message}`);
      return result.ok ? 0 : 1;
    }

    if (cmd === 'prune') {
      const result = pgCtx
        ? await pruneApprovalsPg(pgCtx.store, { ...baseOpts, olderThanDays: flags.olderThanDays })
        : pruneApprovals({ ...baseOpts, olderThanDays: flags.olderThanDays });
      if (flags.json) stdout(JSON.stringify(result, null, 2));
      else stdout(`PRUNED expired=${result.expiredCount} deleted=${result.deletedCount} olderThanDays=${result.olderThanDays}`);
      return 0;
    }

    stderr(`Unknown command: ${cmd}`);
    return 1;
  } finally {
    if (pgCtx?.owns) {
      await pgCtx.store.close().catch(() => {});
    }
  }
}

const isDirectRun =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  runApprovalsCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err?.message ?? err);
      process.exit(1);
    },
  );
}
