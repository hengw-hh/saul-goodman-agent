import {
  buildApprovalPreview,
  canonicalizeApprovalPayload,
  clampApprovalTtlMs,
  generateApprovalId,
  hashApprovalActor,
  normalizeApprovalId,
  verifyApprovalPayloadHash,
  type ApprovalChatKind,
  type ApprovalDecisionChannel,
  type ApprovalRecord,
  type ApprovalStatus,
  type CreatePendingApprovalInput,
  type DecideApprovalInput,
  type DecideApprovalResult,
  type SaulApprovalStore,
  type TaintSource,
} from './approval-store.js';
import { createPgPool, type PgQueryable } from './pg-client.js';

interface RawPgApprovalRow {
  id: string;
  status: string;
  session_key_hash: string;
  chat_kind: string;
  owner_required: number | boolean;
  taint_source: string;
  scope: string;
  action: string;
  workspace_dir: string;
  relative_path: string | null;
  cold_namespace?: string | null;
  payload_json: string;
  payload_hash: string;
  preview: string;
  created_at: string | number;
  expires_at: string | number;
  decided_at: string | number | null;
  decided_by_hash: string | null;
  decision_channel: string | null;
  resumed_at: string | number | null;
  result_summary: string | null;
}

function rowToRecord(row: RawPgApprovalRow): ApprovalRecord {
  return {
    id: String(row.id),
    status: row.status as ApprovalStatus,
    sessionKeyHash: String(row.session_key_hash),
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
    workspaceDir: String(row.workspace_dir),
    relativePath: row.relative_path ?? null,
    coldNamespace: row.cold_namespace ?? null,
    payloadJson: String(row.payload_json),
    payloadHash: String(row.payload_hash),
    preview: String(row.preview),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
    decidedByHash: row.decided_by_hash ?? null,
    decisionChannel: (row.decision_channel as ApprovalDecisionChannel | null) ?? null,
    resumedAt: row.resumed_at === null || row.resumed_at === undefined ? null : Number(row.resumed_at),
    resultSummary: row.result_summary ?? null,
  };
}

export const PG_APPROVAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS saul_approvals (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  session_key_hash TEXT NOT NULL,
  chat_kind TEXT NOT NULL,
  owner_required SMALLINT NOT NULL DEFAULT 1,
  taint_source TEXT NOT NULL,
  scope TEXT NOT NULL,
  action TEXT NOT NULL,
  workspace_dir TEXT NOT NULL,
  relative_path TEXT,
  cold_namespace TEXT,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  preview TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  decided_at BIGINT,
  decided_by_hash TEXT,
  decision_channel TEXT,
  resumed_at BIGINT,
  result_summary TEXT
);
ALTER TABLE saul_approvals ADD COLUMN IF NOT EXISTS cold_namespace TEXT;
CREATE INDEX IF NOT EXISTS idx_approvals_status_exp ON saul_approvals(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_approvals_session_hash ON saul_approvals(session_key_hash, payload_hash, status);
`.trim();

export async function initPgApprovalSchema(pool: PgQueryable): Promise<void> {
  await pool.query(PG_APPROVAL_SCHEMA_SQL);
}

export interface PgApprovalStoreOptions {
  databaseUrl?: string;
  pool?: PgQueryable;
  defaultTtlMs?: number;
  nowMs?: () => number;
}

/**
 * Persistent PostgreSQL-backed HITL approval state machine for tainted memory writes.
 * Preserves full behavioral parity with SaulApprovalStore: owner_required=1, atomic CAS, and SHA-256 payload binding.
 */
export class PgApprovalStore {
  readonly backend = 'postgres' as const;
  readonly dbPath = 'postgres';
  private readonly defaultTtlMs: number;
  private readonly nowMs: () => number;
  private readonly ownsPool: boolean;
  private pool: PgQueryable | null;
  private schemaReady: Promise<void> | null = null;

  constructor(options: PgApprovalStoreOptions) {
    if (!options.pool && !options.databaseUrl) {
      throw new Error('pg_approval_store_requires_pool_or_url');
    }
    this.defaultTtlMs = clampApprovalTtlMs(options.defaultTtlMs);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.ownsPool = !options.pool;
    this.pool = options.pool ?? createPgPool(options.databaseUrl!);
  }

  private async ensureReady(): Promise<PgQueryable> {
    if (!this.pool) throw new Error('pg_approval_store_closed');
    if (!this.schemaReady) {
      this.schemaReady = initPgApprovalSchema(this.pool).catch((err) => {
        this.schemaReady = null;
        throw err;
      });
    }
    await this.schemaReady;
    return this.pool;
  }

  async expireStale(now = this.nowMs()): Promise<number> {
    const pool = await this.ensureReady();
    const res = await pool.query(
      `UPDATE saul_approvals
       SET status = 'expired',
           result_summary = COALESCE(result_summary, 'ttl_expired')
       WHERE status = 'pending' AND expires_at <= $1`,
      [now],
    );
    return Number(res.rowCount ?? 0);
  }

  async createPending(input: CreatePendingApprovalInput): Promise<{ record: ApprovalRecord; deduplicated: boolean }> {
    const pool = await this.ensureReady();
    const now = input.nowMs ?? this.nowMs();
    await this.expireStale(now);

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

    const existing = await pool.query<RawPgApprovalRow>(
      `SELECT * FROM saul_approvals
       WHERE session_key_hash = $1 AND payload_hash = $2 AND status = 'pending' AND expires_at > $3
       ORDER BY created_at DESC LIMIT 1`,
      [sessionKeyHash, payloadHash, now],
    );
    if (existing.rows[0]) {
      return { record: rowToRecord(existing.rows[0]), deduplicated: true };
    }

    const ttlMs = clampApprovalTtlMs(input.ttlMs ?? this.defaultTtlMs);
    const expiresAt = now + ttlMs;
    const preview = buildApprovalPreview(input.text);

    let lastErr: unknown;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = generateApprovalId();
      try {
        const inserted = await pool.query<RawPgApprovalRow>(
          `INSERT INTO saul_approvals (
            id, status, session_key_hash, chat_kind, owner_required, taint_source,
            scope, action, workspace_dir, relative_path, cold_namespace, payload_json, payload_hash,
            preview, created_at, expires_at
          ) VALUES ($1, 'pending', $2, $3, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
          RETURNING *`,
          [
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
          ],
        );
        if (inserted.rows[0]) {
          return { record: rowToRecord(inserted.rows[0]), deduplicated: false };
        }
      } catch (error) {
        lastErr = error;
        const code = (error as { code?: string })?.code;
        const msg = error instanceof Error ? error.message : String(error);
        if (code !== '23505' && !/duplicate key|unique constraint/iu.test(msg)) throw error;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('failed_to_generate_unique_approval_id');
  }

  async getById(rawId: string, now = this.nowMs()): Promise<ApprovalRecord | undefined> {
    const id = normalizeApprovalId(rawId);
    if (!id) return undefined;
    const pool = await this.ensureReady();
    await this.expireStale(now);
    const res = await pool.query<RawPgApprovalRow>('SELECT * FROM saul_approvals WHERE id = $1', [id]);
    return res.rows[0] ? rowToRecord(res.rows[0]) : undefined;
  }

  async list(
    options: { status?: 'pending' | 'all' | ApprovalStatus; limit?: number; nowMs?: number } = {},
  ): Promise<ApprovalRecord[]> {
    const pool = await this.ensureReady();
    const now = options.nowMs ?? this.nowMs();
    await this.expireStale(now);
    const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 50)));
    const status = options.status ?? 'pending';
    const res =
      status === 'all'
        ? await pool.query<RawPgApprovalRow>(
            'SELECT * FROM saul_approvals ORDER BY created_at DESC LIMIT $1',
            [limit],
          )
        : await pool.query<RawPgApprovalRow>(
            'SELECT * FROM saul_approvals WHERE status = $1 ORDER BY created_at DESC LIMIT $2',
            [status, limit],
          );
    return res.rows.map(rowToRecord);
  }

  async countPending(now = this.nowMs()): Promise<number> {
    const pool = await this.ensureReady();
    await this.expireStale(now);
    const res = await pool.query<{ n: string | number }>(
      "SELECT COUNT(*) AS n FROM saul_approvals WHERE status = 'pending'",
    );
    return Number(res.rows[0]?.n ?? 0);
  }

  async decide(input: DecideApprovalInput): Promise<DecideApprovalResult> {
    const id = normalizeApprovalId(input.id);
    if (!id) return { ok: false, reason: 'invalid_id' };
    const pool = await this.ensureReady();
    const now = input.nowMs ?? this.nowMs();
    await this.expireStale(now);

    const existingRes = await pool.query<RawPgApprovalRow>('SELECT * FROM saul_approvals WHERE id = $1', [id]);
    const existingRow = existingRes.rows[0];
    if (!existingRow) return { ok: false, reason: 'not_found' };
    const existing = rowToRecord(existingRow);

    if (existing.status === 'expired') {
      return { ok: false, reason: 'expired', record: existing };
    }
    if (existing.status !== 'pending') {
      return { ok: false, reason: 'already_decided', record: existing };
    }

    if (input.decision === 'approved' && !verifyApprovalPayloadHash(existing)) {
      const failed = await this.markResumeFailed(id, 'payload_hash_mismatch', now);
      return { ok: false, reason: 'payload_hash_mismatch', record: failed ?? existing };
    }

    const decidedByHash = hashApprovalActor(input.decidedBy);
    const summaryForNonApprove =
      input.decision === 'rejected'
        ? 'rejected_by_owner'
        : input.decision === 'cancelled'
          ? 'cancelled_by_owner'
          : null;

    const updatedRes = await pool.query<RawPgApprovalRow>(
      `UPDATE saul_approvals
       SET status = $1,
           decided_at = $2,
           decided_by_hash = $3,
           decision_channel = $4,
           result_summary = COALESCE($5, result_summary)
       WHERE id = $6 AND status = 'pending' AND expires_at > $7
       RETURNING *`,
      [input.decision, now, decidedByHash, input.channel, summaryForNonApprove, id, now],
    );

    if (updatedRes.rows[0]) {
      return { ok: true, record: rowToRecord(updatedRes.rows[0]) };
    }

    const latestRes = await pool.query<RawPgApprovalRow>('SELECT * FROM saul_approvals WHERE id = $1', [id]);
    const latest = latestRes.rows[0] ? rowToRecord(latestRes.rows[0]) : existing;
    return {
      ok: false,
      reason: latest.status === 'expired' ? 'expired' : 'already_decided',
      record: latest,
    };
  }

  async markResumed(rawId: string, summary: string, now = this.nowMs()): Promise<ApprovalRecord | undefined> {
    const id = normalizeApprovalId(rawId);
    if (!id) return undefined;
    const pool = await this.ensureReady();
    const res = await pool.query<RawPgApprovalRow>(
      `UPDATE saul_approvals
       SET status = 'resumed',
           resumed_at = $1,
           result_summary = $2
       WHERE id = $3 AND status = 'approved'
       RETURNING *`,
      [now, summary.slice(0, 200), id],
    );
    if (res.rows[0]) return rowToRecord(res.rows[0]);
    const existing = await pool.query<RawPgApprovalRow>('SELECT * FROM saul_approvals WHERE id = $1', [id]);
    return existing.rows[0] ? rowToRecord(existing.rows[0]) : undefined;
  }

  async markResumeFailed(rawId: string, summary: string, now = this.nowMs()): Promise<ApprovalRecord | undefined> {
    const id = normalizeApprovalId(rawId);
    if (!id) return undefined;
    const pool = await this.ensureReady();
    const res = await pool.query<RawPgApprovalRow>(
      `UPDATE saul_approvals
       SET status = 'resume_failed',
           resumed_at = $1,
           result_summary = $2
       WHERE id = $3 AND status IN ('approved', 'pending')
       RETURNING *`,
      [now, summary.slice(0, 200), id],
    );
    if (res.rows[0]) return rowToRecord(res.rows[0]);
    const existing = await pool.query<RawPgApprovalRow>('SELECT * FROM saul_approvals WHERE id = $1', [id]);
    return existing.rows[0] ? rowToRecord(existing.rows[0]) : undefined;
  }

  async prune(
    options: { olderThanMs?: number; nowMs?: number } = {},
  ): Promise<{ expiredCount: number; deletedCount: number }> {
    const pool = await this.ensureReady();
    const now = options.nowMs ?? this.nowMs();
    const expiredCount = await this.expireStale(now);
    const olderThanMs = options.olderThanMs ?? 7 * 86_400_000;
    const cutoff = now - Math.max(0, olderThanMs);
    const deleted = await pool.query(
      `DELETE FROM saul_approvals
       WHERE status != 'pending' AND created_at < $1`,
      [cutoff],
    );
    return { expiredCount, deletedCount: Number(deleted.rowCount ?? 0) };
  }

  async close(): Promise<void> {
    const p = this.pool;
    this.pool = null;
    this.schemaReady = null;
    if (this.ownsPool && p?.end) {
      try {
        await p.end();
      } catch {
        // ignore
      }
    }
  }
}

export type AnyApprovalStore = SaulApprovalStore | PgApprovalStore;
