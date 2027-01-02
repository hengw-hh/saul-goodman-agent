import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryAction, MemoryScope } from './memory-store.js';

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'resumed'
  | 'resume_failed';

export type TaintSource =
  | 'vision_image'
  | 'document_upload'
  | 'web_lookup'
  | 'rag_recall'
  | 'external_tool'
  | 'compaction_summary';

export type ApprovalDecisionChannel = 'whatsapp' | 'web_ui' | 'cli' | 'chat';

export type ApprovalChatKind = 'direct' | 'group' | 'other';

export interface ApprovalPayload {
  scope: MemoryScope;
  action: MemoryAction;
  text: string;
  relativePath: string | null;
  coldNamespace?: string | null;
}

export interface ApprovalRecord {
  id: string;
  status: ApprovalStatus;
  sessionKeyHash: string;
  chatKind: ApprovalChatKind;
  ownerRequired: true;
  taintSource: TaintSource;
  scope: MemoryScope;
  action: MemoryAction;
  workspaceDir: string;
  relativePath: string | null;
  coldNamespace: string | null;
  payloadJson: string;
  payloadHash: string;
  preview: string;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  decidedByHash: string | null;
  decisionChannel: ApprovalDecisionChannel | null;
  resumedAt: number | null;
  resultSummary: string | null;
}

export interface SanitizedApprovalRecord {
  id: string;
  status: ApprovalStatus;
  chatKind: ApprovalChatKind;
  ownerRequired: true;
  taintSource: TaintSource;
  scope: MemoryScope;
  action: MemoryAction;
  preview: string;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  decisionChannel: ApprovalDecisionChannel | null;
  resumedAt: number | null;
  resultSummary: string | null;
}

export interface CreatePendingApprovalInput {
  sessionKey: string;
  chatKind: ApprovalChatKind;
  taintSource: TaintSource;
  scope: MemoryScope;
  action: MemoryAction;
  workspaceDir: string;
  relativePath?: string | null;
  coldNamespace?: string | null;
  text: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface DecideApprovalInput {
  id: string;
  decision: 'approved' | 'rejected' | 'cancelled';
  decidedBy: string;
  channel: ApprovalDecisionChannel;
  nowMs?: number;
}

export type DecideApprovalResult =
  | { ok: true; record: ApprovalRecord }
  | {
      ok: false;
      reason: 'invalid_id' | 'not_found' | 'expired' | 'already_decided' | 'payload_hash_mismatch';
      record?: ApprovalRecord;
    };

export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const MIN_APPROVAL_TTL_MS = 10 * 1000;
export const MAX_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const APPROVAL_ID_RE = /^SA-[A-Z0-9]{5,8}$/u;

/** Crockford Base32 alphabet excluding ambiguous 0/O/1/I/L/U characters. */
const CROCKFORD_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const APPROVAL_ID_SUFFIX_LENGTH = 5;
const MAX_PREVIEW_CHARS = 160;

export function clampApprovalTtlMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_APPROVAL_TTL_MS;
  return Math.max(MIN_APPROVAL_TTL_MS, Math.min(MAX_APPROVAL_TTL_MS, Math.round(raw)));
}

export function normalizeApprovalId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toUpperCase();
  return APPROVAL_ID_RE.test(normalized) ? normalized : undefined;
}

export function hashApprovalActor(raw: string | undefined): string {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  return createHash('sha256').update(clean || 'anonymous').digest('hex').slice(0, 16);
}

export function generateApprovalId(): string {
  const bytes = randomBytes(APPROVAL_ID_SUFFIX_LENGTH);
  let suffix = '';
  for (let i = 0; i < APPROVAL_ID_SUFFIX_LENGTH; i += 1) {
    suffix += CROCKFORD_ALPHABET[bytes[i]! % CROCKFORD_ALPHABET.length];
  }
  return `SA-${suffix}`;
}

export function canonicalizeApprovalPayload(payload: ApprovalPayload): {
  payloadJson: string;
  payloadHash: string;
} {
  const payloadJson = JSON.stringify({
    scope: payload.scope,
    action: payload.action,
    text: payload.text,
    relativePath: payload.relativePath ?? null,
    ...(payload.coldNamespace !== undefined ? { coldNamespace: payload.coldNamespace ?? null } : {}),
  });
  return {
    payloadJson,
    payloadHash: computeApprovalPayloadHash(payloadJson),
  };
}

export function computeApprovalPayloadHash(payloadJson: string): string {
  return createHash('sha256').update(payloadJson).digest('hex');
}

export function verifyApprovalPayloadHash(
  record: Pick<ApprovalRecord, 'payloadJson' | 'payloadHash'>,
): boolean {
  if (typeof record.payloadJson !== 'string' || typeof record.payloadHash !== 'string') return false;
  const expected = computeApprovalPayloadHash(record.payloadJson);
  const actualBuf = Buffer.from(record.payloadHash, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function buildApprovalPreview(text: string): string {
  const compact = text.replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (compact.length <= MAX_PREVIEW_CHARS) return compact;
  return `${compact.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

export function sanitizeApprovalRecord(record: ApprovalRecord): SanitizedApprovalRecord {
  return {
    id: record.id,
    status: record.status,
    chatKind: record.chatKind,
    ownerRequired: true,
    taintSource: record.taintSource,
    scope: record.scope,
    action: record.action,
    preview: record.preview,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    decidedAt: record.decidedAt,
    decisionChannel: record.decisionChannel,
    resumedAt: record.resumedAt,
    resultSummary: record.resultSummary,
  };
}

interface RawApprovalRow {
  id: string;
  status: string;
  session_key_hash: string;
  chat_kind: string;
  owner_required: number;
  taint_source: string;
  scope: string;
  action: string;
  workspace_dir: string;
  relative_path: string | null;
  cold_namespace?: string | null;
  payload_json: string;
  payload_hash: string;
  preview: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by_hash: string | null;
  decision_channel: string | null;
  resumed_at: number | null;
  result_summary: string | null;
}

function rowToRecord(row: RawApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    status: row.status as ApprovalStatus,
    sessionKeyHash: row.session_key_hash,
    chatKind: (row.chat_kind === 'direct' || row.chat_kind === 'group' ? row.chat_kind : 'other') as ApprovalChatKind,
    ownerRequired: true,
    taintSource: (
      row.taint_source === 'vision_image' ||
      row.taint_source === 'document_upload' ||
      row.taint_source === 'web_lookup' ||
      row.taint_source === 'rag_recall' ||
      row.taint_source === 'compaction_summary'
        ? row.taint_source
        : 'external_tool'
    ) as TaintSource,
    scope: row.scope === 'public' ? 'public' : 'private',
    action: row.action === 'forget' ? 'forget' : 'add',
    workspaceDir: row.workspace_dir,
    relativePath: row.relative_path ?? null,
    coldNamespace: row.cold_namespace ?? null,
    payloadJson: row.payload_json,
    payloadHash: row.payload_hash,
    preview: row.preview,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
    decidedByHash: row.decided_by_hash ?? null,
    decisionChannel: (row.decision_channel as ApprovalDecisionChannel | null) ?? null,
    resumedAt: row.resumed_at === null ? null : Number(row.resumed_at),
    resultSummary: row.result_summary ?? null,
  };
}

export function initApprovalSchema(db: DatabaseSync): void {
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
      cold_namespace TEXT,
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
    CREATE INDEX IF NOT EXISTS idx_approvals_status_exp ON saul_approvals(status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_approvals_session_hash ON saul_approvals(session_key_hash, payload_hash, status);
  `);
  const cols = db.prepare('PRAGMA table_info(saul_approvals)').all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'cold_namespace')) {
    db.exec('ALTER TABLE saul_approvals ADD COLUMN cold_namespace TEXT;');
  }
}

export interface SaulApprovalStoreOptions {
  dbPath: string;
  defaultTtlMs?: number;
  nowMs?: () => number;
}

/**
 * Persistent SQLite-backed HITL approval state machine for tainted memory writes.
 * Enforces owner_required=1 on every record, strict atomic CAS transitions, and SHA-256 payload binding.
 */
export class SaulApprovalStore {
  readonly dbPath: string;
  private readonly defaultTtlMs: number;
  private readonly nowMs: () => number;
  private db: DatabaseSync | null = null;

  constructor(options: SaulApprovalStoreOptions) {
    this.dbPath = options.dbPath;
    this.defaultTtlMs = clampApprovalTtlMs(options.defaultTtlMs);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private ensureDb(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    initApprovalSchema(db);
    this.db = db;
    return db;
  }

  expireStale(now = this.nowMs()): number {
    const db = this.ensureDb();
    const res = db
      .prepare(
        `UPDATE saul_approvals
         SET status = 'expired',
             result_summary = COALESCE(result_summary, 'ttl_expired')
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(now);
    return Number(res.changes ?? 0);
  }

  createPending(input: CreatePendingApprovalInput): { record: ApprovalRecord; deduplicated: boolean } {
    const db = this.ensureDb();
    const now = input.nowMs ?? this.nowMs();
    this.expireStale(now);

    const sessionKeyHash = hashApprovalActor(input.sessionKey);
    const relativePath = input.relativePath ?? null;
    const coldNamespace = input.coldNamespace ?? null;
    const { payloadJson, payloadHash } = canonicalizeApprovalPayload({
      scope: input.scope,
      action: input.action,
      text: input.text,
      relativePath,
      coldNamespace,
    });

    const existing = db
      .prepare(
        `SELECT * FROM saul_approvals
         WHERE session_key_hash = ? AND payload_hash = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionKeyHash, payloadHash, now) as RawApprovalRow | undefined;

    if (existing) {
      return { record: rowToRecord(existing), deduplicated: true };
    }

    const ttlMs = clampApprovalTtlMs(input.ttlMs ?? this.defaultTtlMs);
    const expiresAt = now + ttlMs;
    const preview = buildApprovalPreview(input.text);
    const insertStmt = db.prepare(
      `INSERT INTO saul_approvals (
        id, status, session_key_hash, chat_kind, owner_required, taint_source,
        scope, action, workspace_dir, relative_path, cold_namespace, payload_json, payload_hash,
        preview, created_at, expires_at
      ) VALUES (?, 'pending', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let lastErr: unknown;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = generateApprovalId();
      try {
        insertStmt.run(
          id,
          sessionKeyHash,
          input.chatKind,
          input.taintSource,
          input.scope,
          input.action,
          input.workspaceDir,
          relativePath,
          coldNamespace,
          payloadJson,
          payloadHash,
          preview,
          now,
          expiresAt,
        );
        const created = db
          .prepare('SELECT * FROM saul_approvals WHERE id = ?')
          .get(id) as unknown as RawApprovalRow;
        return { record: rowToRecord(created), deduplicated: false };
      } catch (error) {
        lastErr = error;
        const msg = error instanceof Error ? error.message : String(error);
        if (!/UNIQUE constraint failed/iu.test(msg)) throw error;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('failed_to_generate_unique_approval_id');
  }

  getById(rawId: string, now = this.nowMs()): ApprovalRecord | undefined {
    const id = normalizeApprovalId(rawId);
    if (!id) return undefined;
    const db = this.ensureDb();
    this.expireStale(now);
    const row = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id) as RawApprovalRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  list(options: { status?: 'pending' | 'all' | ApprovalStatus; limit?: number; nowMs?: number } = {}): ApprovalRecord[] {
    const db = this.ensureDb();
    const now = options.nowMs ?? this.nowMs();
    this.expireStale(now);
    const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 50)));
    const status = options.status ?? 'pending';
    const rows =
      status === 'all'
        ? (db.prepare('SELECT * FROM saul_approvals ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as RawApprovalRow[])
        : (db
            .prepare('SELECT * FROM saul_approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?')
            .all(status, limit) as unknown as RawApprovalRow[]);
    return rows.map(rowToRecord);
  }

  decide(input: DecideApprovalInput): DecideApprovalResult {
    const id = normalizeApprovalId(input.id);
    if (!id) return { ok: false, reason: 'invalid_id' };
    const db = this.ensureDb();
    const now = input.nowMs ?? this.nowMs();
    this.expireStale(now);

    const existingRow = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id) as RawApprovalRow | undefined;
    if (!existingRow) return { ok: false, reason: 'not_found' };
    const existing = rowToRecord(existingRow);

    if (existing.status === 'expired') {
      return { ok: false, reason: 'expired', record: existing };
    }
    if (existing.status !== 'pending') {
      return { ok: false, reason: 'already_decided', record: existing };
    }

    if (input.decision === 'approved' && !verifyApprovalPayloadHash(existing)) {
      const failed = this.markResumeFailed(id, 'payload_hash_mismatch', now);
      return { ok: false, reason: 'payload_hash_mismatch', record: failed ?? existing };
    }

    const decidedByHash = hashApprovalActor(input.decidedBy);
    const summaryForNonApprove =
      input.decision === 'rejected'
        ? 'rejected_by_owner'
        : input.decision === 'cancelled'
          ? 'cancelled_by_owner'
          : null;

    const update = db
      .prepare(
        `UPDATE saul_approvals
         SET status = ?,
             decided_at = ?,
             decided_by_hash = ?,
             decision_channel = ?,
             result_summary = COALESCE(?, result_summary)
         WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(input.decision, now, decidedByHash, input.channel, summaryForNonApprove, id, now);

    const updatedRow = db
      .prepare('SELECT * FROM saul_approvals WHERE id = ?')
      .get(id) as unknown as RawApprovalRow;
    const updated = rowToRecord(updatedRow);
    if (Number(update.changes ?? 0) !== 1) {
      return {
        ok: false,
        reason: updated.status === 'expired' ? 'expired' : 'already_decided',
        record: updated,
      };
    }

    return { ok: true, record: updated };
  }

  markResumed(rawId: string, summary: string, now = this.nowMs()): ApprovalRecord | undefined {
    const id = normalizeApprovalId(rawId);
    if (!id) return undefined;
    const db = this.ensureDb();
    db.prepare(
      `UPDATE saul_approvals
       SET status = 'resumed',
           resumed_at = ?,
           result_summary = ?
       WHERE id = ? AND status = 'approved'`,
    ).run(now, summary.slice(0, 200), id);
    const row = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id) as RawApprovalRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  markResumeFailed(rawId: string, summary: string, now = this.nowMs()): ApprovalRecord | undefined {
    const id = normalizeApprovalId(rawId);
    if (!id) return undefined;
    const db = this.ensureDb();
    db.prepare(
      `UPDATE saul_approvals
       SET status = 'resume_failed',
           resumed_at = ?,
           result_summary = ?
       WHERE id = ? AND status IN ('approved', 'pending')`,
    ).run(now, summary.slice(0, 200), id);
    const row = db.prepare('SELECT * FROM saul_approvals WHERE id = ?').get(id) as RawApprovalRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  prune(options: { olderThanMs?: number; nowMs?: number } = {}): { expiredCount: number; deletedCount: number } {
    const db = this.ensureDb();
    const now = options.nowMs ?? this.nowMs();
    const expiredCount = this.expireStale(now);
    const olderThanMs = options.olderThanMs ?? 7 * 86_400_000;
    const cutoff = now - Math.max(0, olderThanMs);
    const deleted = db
      .prepare(
        `DELETE FROM saul_approvals
         WHERE status != 'pending' AND created_at < ?`,
      )
      .run(cutoff);
    return { expiredCount, deletedCount: Number(deleted.changes ?? 0) };
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }
}
