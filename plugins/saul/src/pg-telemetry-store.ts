import { createPgPool, type PgQueryable } from './pg-client.js';

export interface TelemetrySpanRow {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  kind: string;
  name: string;
  status: string;
  start_time_ms: number;
  duration_ms: number;
  session_hash: string | null;
  attributes_json: string;
}

export interface PersistedPrefixBaseline {
  systemPromptHash: string;
  toolsHash: string;
  systemPromptChars: number;
  updatedAt: number;
}

export interface TelemetrySpanInsertInput {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  kind: string;
  name: string;
  status: string;
  startTimeMs: number;
  durationMs: number;
  sessionHash?: string | null;
  attributesJson: string;
}

export const PG_TELEMETRY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS telemetry_spans (
  id BIGSERIAL PRIMARY KEY,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  start_time_ms BIGINT NOT NULL,
  duration_ms INTEGER NOT NULL,
  session_hash TEXT,
  attributes_json TEXT NOT NULL,
  UNIQUE (trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS idx_telemetry_time ON telemetry_spans(start_time_ms DESC);
CREATE INDEX IF NOT EXISTS idx_telemetry_kind_time ON telemetry_spans(kind, start_time_ms DESC);
`.trim();

export async function initPgTelemetrySchema(pool: PgQueryable): Promise<void> {
  await pool.query(PG_TELEMETRY_SCHEMA_SQL);
}

export interface PgTelemetryStoreOptions {
  databaseUrl?: string;
  pool?: PgQueryable;
}

/**
 * PostgreSQL store for sanitized Zero-PII W3C telemetry spans.
 * Uses idempotent ON CONFLICT (trace_id, span_id) DO NOTHING for safe retries and SQLite migration.
 */
export class PgTelemetryStore {
  private readonly ownsPool: boolean;
  private pool: PgQueryable | null;
  private schemaReady: Promise<void> | null = null;

  constructor(options: PgTelemetryStoreOptions) {
    if (!options.pool && !options.databaseUrl) {
      throw new Error('pg_telemetry_store_requires_pool_or_url');
    }
    this.ownsPool = !options.pool;
    this.pool = options.pool ?? createPgPool(options.databaseUrl!);
  }

  private async ensureReady(): Promise<PgQueryable> {
    if (!this.pool) throw new Error('pg_telemetry_store_closed');
    if (!this.schemaReady) {
      this.schemaReady = initPgTelemetrySchema(this.pool).catch((err) => {
        this.schemaReady = null;
        throw err;
      });
    }
    await this.schemaReady;
    return this.pool;
  }

  async insertBatch(spans: readonly TelemetrySpanInsertInput[]): Promise<number> {
    if (!spans.length) return 0;
    const pool = await this.ensureReady();
    const placeholders: string[] = [];
    const values: unknown[] = [];
    let param = 1;
    for (const s of spans) {
      placeholders.push(
        `($${param}, $${param + 1}, $${param + 2}, $${param + 3}, $${param + 4}, $${param + 5}, $${param + 6}, $${param + 7}, $${param + 8}, $${param + 9})`,
      );
      values.push(
        s.traceId,
        s.spanId,
        s.parentSpanId ?? null,
        s.kind,
        s.name,
        s.status,
        Math.round(s.startTimeMs),
        Math.max(0, Math.round(s.durationMs)),
        s.sessionHash ?? null,
        s.attributesJson,
      );
      param += 10;
    }
    const res = await pool.query(
      `INSERT INTO telemetry_spans (
        trace_id, span_id, parent_span_id, kind, name, status,
        start_time_ms, duration_ms, session_hash, attributes_json
      ) VALUES ${placeholders.join(', ')}
      ON CONFLICT (trace_id, span_id) DO NOTHING`,
      values,
    );
    return Number(res.rowCount ?? 0);
  }

  async prune(retentionDays: number, maxRows: number, nowMs = Date.now()): Promise<void> {
    const pool = await this.ensureReady();
    const cutoff = nowMs - retentionDays * 86_400_000;
    await pool.query('DELETE FROM telemetry_spans WHERE start_time_ms < $1', [cutoff]);
    await pool.query(
      `DELETE FROM telemetry_spans
       WHERE id IN (
         SELECT id FROM telemetry_spans
         ORDER BY start_time_ms DESC, id DESC
         OFFSET $1
       )`,
      [Math.max(1, Math.round(maxRows))],
    );
  }

  async querySince(sinceMs: number, limit = 5000): Promise<TelemetrySpanRow[]> {
    const pool = await this.ensureReady();
    const safeLimit = Math.max(1, Math.min(10_000, Math.round(limit)));
    const res = await pool.query<Record<string, unknown>>(
      `SELECT trace_id, span_id, parent_span_id, kind, name, status, start_time_ms, duration_ms, session_hash, attributes_json
       FROM telemetry_spans
       WHERE start_time_ms >= $1
       ORDER BY start_time_ms DESC
       LIMIT $2`,
      [Math.round(sinceMs), safeLimit],
    );
    return res.rows.map((r) => ({
      trace_id: String(r.trace_id ?? ''),
      span_id: String(r.span_id ?? ''),
      parent_span_id: r.parent_span_id == null ? null : String(r.parent_span_id),
      kind: String(r.kind ?? ''),
      name: String(r.name ?? ''),
      status: String(r.status ?? ''),
      start_time_ms: Number(r.start_time_ms ?? 0),
      duration_ms: Number(r.duration_ms ?? 0),
      session_hash: r.session_hash == null ? null : String(r.session_hash),
      attributes_json: String(r.attributes_json ?? '{}'),
    }));
  }

  async countAll(): Promise<number> {
    const pool = await this.ensureReady();
    const res = await pool.query<{ n: string | number }>('SELECT COUNT(*) AS n FROM telemetry_spans');
    return Number(res.rows[0]?.n ?? 0);
  }

  /**
   * Load the latest recorded LLM prefix hash per session_hash so KV cache prefix-mutation
   * detection survives container restarts without false-negative first turns.
   */
  async loadRecentLlmPrefixes(limit = 128): Promise<Map<string, PersistedPrefixBaseline>> {
    const pool = await this.ensureReady();
    const safeLimit = Math.max(1, Math.min(512, Math.round(limit)));
    const res = await pool.query<Record<string, unknown>>(
      `SELECT session_hash, start_time_ms, attributes_json
       FROM telemetry_spans
       WHERE kind = 'llm_call' AND session_hash IS NOT NULL
       ORDER BY start_time_ms DESC, id DESC
       LIMIT $1`,
      [safeLimit],
    );
    const out = new Map<string, PersistedPrefixBaseline>();
    for (const row of res.rows) {
      const sessionHash = typeof row.session_hash === 'string' ? row.session_hash.trim() : '';
      if (!sessionHash || out.has(sessionHash)) continue;
      let attrs: Record<string, unknown> = {};
      try {
        attrs = JSON.parse(String(row.attributes_json ?? '{}')) as Record<string, unknown>;
      } catch {
        continue;
      }
      const systemPromptHash = typeof attrs.systemPromptHash === 'string' ? attrs.systemPromptHash.trim() : '';
      if (!systemPromptHash) continue;
      const toolsHash = typeof attrs.toolsHash === 'string' ? attrs.toolsHash.trim() : '';
      const systemPromptChars =
        typeof attrs.systemPromptChars === 'number' && Number.isFinite(attrs.systemPromptChars)
          ? Math.max(0, Math.round(attrs.systemPromptChars))
          : 0;
      const updatedAt = Number(row.start_time_ms ?? 0);
      out.set(sessionHash, {
        systemPromptHash,
        toolsHash,
        systemPromptChars,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
      });
    }
    return out;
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
