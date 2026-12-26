import { createHash } from 'node:crypto';
import { createPgPool, type PgQueryable } from './pg-client.js';

export const PG_RAG_SCHEMA_VERSION = '1';
export const DEFAULT_PG_TOP_K = 2;
export const DEFAULT_PG_MIN_SCORE = 0.46;
export const DEFAULT_PG_MIN_VECTOR_SCORE = 0.47;
export const DEFAULT_PG_VECTOR_WEIGHT = 0.78;
export const DEFAULT_PG_TEXT_WEIGHT = 0.22;
export const PG_COLD_MEMORY_HALF_LIFE_DAYS = 60;

export const VALID_PG_NAMESPACE_RE = /^(?:canon|private:owner|group:[0-9a-f]{16})$/u;

export function isValidPgRagNamespace(value: unknown): value is string {
  return typeof value === 'string' && VALID_PG_NAMESPACE_RE.test(value.trim());
}

export function formatPgVector(vec: ArrayLike<number>): string {
  if (!vec || vec.length === 0) throw new Error('empty_embedding_vector');
  const parts = new Array<string>(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) throw new Error(`non_finite_embedding_value_at_${i}`);
    parts[i] = String(v);
  }
  return `[${parts.join(',')}]`;
}

export function parsePgVector(raw: unknown): Float32Array {
  if (raw instanceof Float32Array) return raw;
  if (Array.isArray(raw)) {
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = Number(raw[i]);
    return out;
  }
  const text = String(raw ?? '').trim();
  if (!text.startsWith('[') || !text.endsWith(']')) {
    throw new Error('invalid_pgvector_literal');
  }
  const inner = text.slice(1, -1).trim();
  if (!inner) throw new Error('empty_pgvector_literal');
  const parts = inner.split(',');
  const out = new Float32Array(parts.length);
  for (let i = 0; i < parts.length; i += 1) {
    const v = Number(parts[i]);
    if (!Number.isFinite(v)) throw new Error(`invalid_pgvector_number_at_${i}`);
    out[i] = v;
  }
  return out;
}

/**
 * Extract safe lowercase alphanumeric tokens and CJK 2-char bigrams for stock PostgreSQL `simple` tsvector/tsquery.
 * Never emits operators or punctuation so output is safe for parameterized `to_tsquery('simple', $N)`.
 */
export function extractLexicalTokens(raw: string, maxTokens = 256): string[] {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/["'^*():;{}[\]\\|<>?!.,，。！？、；：“”‘’（）【】《》/+\-=~`@#$%&]+/gu, ' ')
    .trim();
  if (!cleaned) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  const add = (t: string) => {
    if (!t || seen.has(t) || tokens.length >= maxTokens) return;
    seen.add(t);
    tokens.push(t);
  };
  for (const part of cleaned.split(/\s+/u)) {
    for (const m of part.matchAll(/[a-z0-9]{2,}/gu)) add(m[0]);
    for (const m of part.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
      const run = m[0];
      if (run.length <= 4) add(run);
      for (let i = 0; i <= run.length - 2; i += 1) {
        add(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

export function buildSearchTokensText(title: string, content: string): string {
  const combined = `${String(title ?? '')} ${String(content ?? '')}`;
  return extractLexicalTokens(combined, 512).join(' ');
}

export function buildPgTsQuery(raw: string): string {
  const tokens = extractLexicalTokens(raw, 16).filter((t) => /^[a-z0-9\u4e00-\u9fff]{2,}$/u.test(t));
  return tokens.join(' | ');
}

export function computePgRagContentHash(doc: {
  namespace: string;
  docType: string;
  title: string;
  content: string;
  metadata?: Record<string, unknown>;
}): string {
  const payload = JSON.stringify({
    namespace: doc.namespace,
    doc_type: doc.docType,
    title: doc.title,
    content: doc.content,
    metadata: doc.metadata ?? {},
  });
  return createHash('sha256').update(payload).digest('hex');
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

export const PG_RAG_EXTENSION_SQL = 'CREATE EXTENSION IF NOT EXISTS vector';

export const PG_RAG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS rag_index_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rag_documents (
  rowid BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  namespace TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  search_tokens TEXT NOT NULL DEFAULT '',
  search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', search_tokens)) STORED,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rag_documents_ns ON rag_documents(namespace, doc_type);
CREATE INDEX IF NOT EXISTS idx_rag_documents_tsv ON rag_documents USING GIN (search_tsv);
CREATE TABLE IF NOT EXISTS rag_document_vectors (
  doc_rowid BIGINT PRIMARY KEY REFERENCES rag_documents(rowid) ON DELETE CASCADE,
  embedding vector NOT NULL
);
`.trim();

export async function initPgRagSchema(pool: PgQueryable): Promise<void> {
  await pool.query(PG_RAG_EXTENSION_SQL);
  await pool.query(PG_RAG_SCHEMA_SQL);
}

export interface PgRagStoreOptions {
  databaseUrl?: string;
  pool?: PgQueryable;
}

export interface PgRagIndexInfo {
  schemaVersion?: string;
  embeddingModel?: string;
  embeddingDim?: number;
  embeddingBaseUrlHint?: string;
  updatedAt?: string;
  documentCount: number;
  vectorCount: number;
}

export interface PgRagDocumentRecord {
  rowid: number;
  id: string;
  namespace: string;
  doc_type: string;
  title: string;
  content: string;
  metadata: Record<string, unknown>;
  content_hash: string;
  created_at: number;
}

export interface PgRagUpsertInput {
  id: string;
  namespace: string;
  doc_type?: string;
  docType?: string;
  title: string;
  content: string;
  metadata?: Record<string, unknown>;
  content_hash?: string;
  created_at?: number;
}

export interface PgRagHit {
  id: string;
  namespace: string;
  docType: string;
  title: string;
  content: string;
  score: number;
  vectorScore: number;
  textScore: number;
  metadata: Record<string, unknown>;
}

export interface PgRagSearchParams {
  queryText?: string;
  queryVector: ArrayLike<number>;
  namespaces: string[];
  docTypes?: string[];
  topK?: number;
  minScore?: number;
  minVectorScore?: number;
  vectorWeight?: number;
  textWeight?: number;
  timeDecayHalfLifeDays?: number;
  nowMs?: number;
  /** When true, return all passing candidates (up to 50) without slicing to topK so caller can rerank first. */
  returnAllCandidates?: boolean;
}

/**
 * Single source of truth for PostgreSQL + pgvector hybrid RAG storage.
 * Combines pgvector cosine distance (`<=>`) with stock PostgreSQL GIN `tsvector` lexical ranking
 * while enforcing strict SQL-level namespace isolation (`namespace = ANY(...)`).
 */
export class PgRagStore {
  readonly backend = 'postgres' as const;
  private readonly ownsPool: boolean;
  private pool: PgQueryable | null;
  private schemaReady: Promise<void> | null = null;

  constructor(options: PgRagStoreOptions) {
    if (!options.pool && !options.databaseUrl) {
      throw new Error('pg_rag_store_requires_pool_or_url');
    }
    this.ownsPool = !options.pool;
    this.pool = options.pool ?? createPgPool(options.databaseUrl!);
  }

  private async ensureReady(): Promise<PgQueryable> {
    if (!this.pool) throw new Error('pg_rag_store_closed');
    if (!this.schemaReady) {
      this.schemaReady = initPgRagSchema(this.pool).catch((err) => {
        this.schemaReady = null;
        throw err;
      });
    }
    await this.schemaReady;
    return this.pool;
  }

  async getMeta(key: string): Promise<string | undefined> {
    const pool = await this.ensureReady();
    const res = await pool.query<{ value: string }>('SELECT value FROM rag_index_meta WHERE key = $1', [key]);
    return res.rows[0]?.value;
  }

  async setMeta(key: string, value: string): Promise<void> {
    const pool = await this.ensureReady();
    await pool.query(
      `INSERT INTO rag_index_meta(key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, String(value)],
    );
  }

  async getIndexInfo(): Promise<PgRagIndexInfo> {
    const pool = await this.ensureReady();
    const metaRes = await pool.query<{ key: string; value: string }>('SELECT key, value FROM rag_index_meta');
    const meta = new Map<string, string>();
    for (const r of metaRes.rows) meta.set(String(r.key), String(r.value));
    const docRes = await pool.query<{ c: string | number }>('SELECT COUNT(*) AS c FROM rag_documents');
    const vecRes = await pool.query<{ c: string | number }>('SELECT COUNT(*) AS c FROM rag_document_vectors');
    const dimRaw = meta.get('embedding_dim');
    return {
      schemaVersion: meta.get('schema_version'),
      embeddingModel: meta.get('embedding_model'),
      embeddingDim: dimRaw ? Number(dimRaw) : undefined,
      embeddingBaseUrlHint: meta.get('embedding_base_url_hint'),
      updatedAt: meta.get('updated_at'),
      documentCount: Number(docRes.rows[0]?.c ?? 0),
      vectorCount: Number(vecRes.rows[0]?.c ?? 0),
    };
  }

  async ensureModelCompatible(params: { model: string; dim: number; baseUrlHint?: string }): Promise<void> {
    const currentModel = await this.getMeta('embedding_model');
    const currentDim = await this.getMeta('embedding_dim');
    if (currentModel && (currentModel !== params.model || Number(currentDim) !== params.dim)) {
      throw new Error(
        `EMBEDDING_MODEL_MISMATCH: index uses ${currentModel} (${currentDim}d), ` +
          `but runtime requested ${params.model} (${params.dim}d). Run with --reindex to rebuild vectors.`,
      );
    }
    await this.setMeta('schema_version', PG_RAG_SCHEMA_VERSION);
    await this.setMeta('embedding_model', params.model);
    await this.setMeta('embedding_dim', String(params.dim));
    if (params.baseUrlHint) await this.setMeta('embedding_base_url_hint', params.baseUrlHint);
    await this.setMeta('updated_at', new Date().toISOString());
  }

  async resetVectorsForReindex(params: { model: string; dim: number; baseUrlHint?: string }): Promise<void> {
    const pool = await this.ensureReady();
    await pool.query('DELETE FROM rag_document_vectors');
    await this.setMeta('schema_version', PG_RAG_SCHEMA_VERSION);
    await this.setMeta('embedding_model', params.model);
    await this.setMeta('embedding_dim', String(params.dim));
    if (params.baseUrlHint) await this.setMeta('embedding_base_url_hint', params.baseUrlHint);
    await this.setMeta('updated_at', new Date().toISOString());
  }

  async getExistingHashMap(
    namespace?: string,
  ): Promise<Map<string, { rowid: number; contentHash: string; hasVector: boolean }>> {
    const pool = await this.ensureReady();
    const res = namespace
      ? await pool.query<{ id: string; rowid: string | number; content_hash: string; has_vec: boolean }>(
          `SELECT d.id, d.rowid, d.content_hash, (v.doc_rowid IS NOT NULL) AS has_vec
           FROM rag_documents d
           LEFT JOIN rag_document_vectors v ON v.doc_rowid = d.rowid
           WHERE d.namespace = $1`,
          [namespace],
        )
      : await pool.query<{ id: string; rowid: string | number; content_hash: string; has_vec: boolean }>(
          `SELECT d.id, d.rowid, d.content_hash, (v.doc_rowid IS NOT NULL) AS has_vec
           FROM rag_documents d
           LEFT JOIN rag_document_vectors v ON v.doc_rowid = d.rowid`,
        );
    const map = new Map<string, { rowid: number; contentHash: string; hasVector: boolean }>();
    for (const r of res.rows) {
      map.set(String(r.id), {
        rowid: Number(r.rowid),
        contentHash: String(r.content_hash),
        hasVector: Boolean(r.has_vec),
      });
    }
    return map;
  }

  async upsertDocument(
    doc: PgRagUpsertInput,
    vector?: ArrayLike<number> | null,
    nowMs = Date.now(),
  ): Promise<{ rowid: number; created: boolean; vectorized: boolean }> {
    const pool = await this.ensureReady();
    const docType = doc.doc_type ?? doc.docType ?? 'canon';
    const metadata = doc.metadata ?? {};
    const metadataJson = JSON.stringify(metadata);
    const contentHash =
      doc.content_hash ??
      computePgRagContentHash({
        namespace: doc.namespace,
        docType,
        title: doc.title,
        content: doc.content,
        metadata,
      });
    const searchTokens = buildSearchTokensText(doc.title, doc.content);
    const createdAt = doc.created_at ?? nowMs;

    const existing = await pool.query<{ rowid: string | number }>(
      'SELECT rowid FROM rag_documents WHERE id = $1',
      [doc.id],
    );
    let rowid: number;
    let created = false;
    if (existing.rows[0]) {
      rowid = Number(existing.rows[0].rowid);
      await pool.query(
        `UPDATE rag_documents
         SET namespace = $1, doc_type = $2, title = $3, content = $4,
             metadata_json = $5, content_hash = $6, search_tokens = $7, updated_at = $8
         WHERE rowid = $9`,
        [doc.namespace, docType, doc.title, doc.content, metadataJson, contentHash, searchTokens, Math.round(nowMs), rowid],
      );
    } else {
      const inserted = await pool.query<{ rowid: string | number }>(
        `INSERT INTO rag_documents (
          id, namespace, doc_type, title, content, metadata_json, content_hash, search_tokens, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING rowid`,
        [
          doc.id,
          doc.namespace,
          docType,
          doc.title,
          doc.content,
          metadataJson,
          contentHash,
          searchTokens,
          Math.round(createdAt),
          Math.round(nowMs),
        ],
      );
      rowid = Number(inserted.rows[0]!.rowid);
      created = true;
    }

    let vectorized = false;
    if (vector && vector.length > 0) {
      const literal = formatPgVector(vector);
      await pool.query(
        `INSERT INTO rag_document_vectors (doc_rowid, embedding)
         VALUES ($1, $2::vector)
         ON CONFLICT (doc_rowid) DO UPDATE SET embedding = EXCLUDED.embedding`,
        [rowid, literal],
      );
      vectorized = true;
    }

    return { rowid, created, vectorized };
  }

  async deleteStaleInNamespace(namespace: string, keepIds: ReadonlySet<string>): Promise<number> {
    const pool = await this.ensureReady();
    const rows = await pool.query<{ id: string }>('SELECT id FROM rag_documents WHERE namespace = $1', [namespace]);
    const staleIds = rows.rows.map((r) => String(r.id)).filter((id) => !keepIds.has(id));
    if (staleIds.length === 0) return 0;
    const res = await pool.query(
      'DELETE FROM rag_documents WHERE namespace = $1 AND id = ANY($2::text[])',
      [namespace, staleIds],
    );
    return Number(res.rowCount ?? staleIds.length);
  }

  async listDocuments(namespace?: string): Promise<PgRagDocumentRecord[]> {
    const pool = await this.ensureReady();
    const res = namespace
      ? await pool.query<Record<string, unknown>>(
          `SELECT rowid, id, namespace, doc_type, title, content, metadata_json, content_hash, created_at
           FROM rag_documents WHERE namespace = $1 ORDER BY rowid ASC`,
          [namespace],
        )
      : await pool.query<Record<string, unknown>>(
          `SELECT rowid, id, namespace, doc_type, title, content, metadata_json, content_hash, created_at
           FROM rag_documents ORDER BY rowid ASC`,
        );
    return res.rows.map((r) => ({
      rowid: Number(r.rowid),
      id: String(r.id),
      namespace: String(r.namespace),
      doc_type: String(r.doc_type),
      title: String(r.title),
      content: String(r.content),
      metadata: JSON.parse(String(r.metadata_json || '{}')) as Record<string, unknown>,
      content_hash: String(r.content_hash),
      created_at: Number(r.created_at),
    }));
  }

  /**
   * Similarity-threshold-first hybrid recall powered by pgvector cosine distance (`<=>`) and PostgreSQL GIN `tsvector`.
   * Strictly filters `namespace = ANY(...)` inside SQL so private/group namespaces can never leak across callers.
   */
  async search(params: PgRagSearchParams): Promise<PgRagHit[]> {
    if (!params.queryVector || params.queryVector.length === 0) {
      throw new Error('queryVector_required');
    }
    if (!Array.isArray(params.namespaces) || params.namespaces.length === 0) return [];

    const pool = await this.ensureReady();
    const storedDim = await this.getMeta('embedding_dim');
    if (storedDim && Number(storedDim) !== params.queryVector.length) {
      throw new Error(`EMBEDDING_DIM_MISMATCH: index expects ${storedDim}d, got ${params.queryVector.length}d`);
    }

    const topK = Math.max(1, Math.min(50, Math.round(params.topK ?? DEFAULT_PG_TOP_K)));
    const minScore = params.minScore ?? DEFAULT_PG_MIN_SCORE;
    const minVectorScore = params.minVectorScore ?? DEFAULT_PG_MIN_VECTOR_SCORE;
    const vectorWeight = params.vectorWeight ?? DEFAULT_PG_VECTOR_WEIGHT;
    const textWeight = params.textWeight ?? DEFAULT_PG_TEXT_WEIGHT;
    const halfLifeDays = params.timeDecayHalfLifeDays ?? 0;
    const nowMs = params.nowMs ?? Date.now();
    const candidateLimit = Math.max(50, topK * 10);

    const vecLiteral = formatPgVector(params.queryVector);
    const tsQuery = buildPgTsQuery(params.queryText ?? '');
    const docTypes = Array.isArray(params.docTypes) ? params.docTypes.filter(Boolean) : [];

    const values: unknown[] = [vecLiteral, tsQuery, params.namespaces];
    let docTypeClause = '';
    if (docTypes.length > 0) {
      values.push(docTypes);
      docTypeClause = ` AND d.doc_type = ANY($${values.length}::text[])`;
    }
    values.push(minVectorScore);
    const minVecParam = values.length;
    values.push(candidateLimit);
    const limitParam = values.length;

    const sql = `
      SELECT d.rowid, d.id, d.namespace, d.doc_type, d.title, d.content, d.metadata_json, d.created_at,
             (1 - (v.embedding <=> $1::vector)) AS vector_score,
             CASE
               WHEN $2::text <> '' AND d.search_tsv @@ to_tsquery('simple', $2::text)
                 THEN ts_rank_cd(d.search_tsv, to_tsquery('simple', $2::text))
               ELSE 0
             END AS raw_text_rank
      FROM rag_documents d
      INNER JOIN rag_document_vectors v ON v.doc_rowid = d.rowid
      WHERE d.namespace = ANY($3::text[])${docTypeClause}
        AND (1 - (v.embedding <=> $1::vector)) >= $${minVecParam}
      ORDER BY (v.embedding <=> $1::vector) ASC
      LIMIT $${limitParam}
    `;

    const res = await pool.query<Record<string, unknown>>(sql, values);
    const hits: PgRagHit[] = [];
    for (const row of res.rows) {
      const vectorScore = Math.max(0, Number(row.vector_score ?? 0));
      if (!Number.isFinite(vectorScore) || vectorScore < minVectorScore) continue;
      const rawRank = Math.max(0, Number(row.raw_text_rank ?? 0));
      const textScore = rawRank > 0 ? rawRank / (rawRank + 1) : 0;

      let combined = vectorWeight * vectorScore + textWeight * textScore;
      if (textScore === 0) combined = Math.max(combined, vectorScore * 0.92);

      const ns = String(row.namespace);
      if (halfLifeDays > 0 && ns !== 'canon') {
        const ageDays = Math.max(0, (nowMs - Number(row.created_at ?? nowMs)) / 86_400_000);
        const decay = Math.pow(0.5, ageDays / halfLifeDays);
        combined *= 0.7 + 0.3 * decay;
      }

      if (combined < minScore) continue;

      hits.push({
        id: String(row.id),
        namespace: ns,
        docType: String(row.doc_type),
        title: String(row.title),
        content: String(row.content),
        score: Number(combined.toFixed(4)),
        vectorScore: Number(vectorScore.toFixed(4)),
        textScore: Number(textScore.toFixed(4)),
        metadata: JSON.parse(String(row.metadata_json || '{}')) as Record<string, unknown>,
      });
    }

    hits.sort((a, b) => b.score - a.score);
    return params.returnAllCandidates ? hits : hits.slice(0, topK);
  }

  async forget(params: {
    namespace: string;
    query: string;
    docTypes?: readonly string[];
  }): Promise<number> {
    const namespace = String(params.namespace ?? '').trim();
    if (!namespace || namespace === 'canon') {
      throw new Error('cannot_forget_canon: canon namespace is read-only for forget');
    }
    const needle = normalizeForMatch(String(params.query ?? ''));
    if (needle.length < 2) return 0;

    const pool = await this.ensureReady();
    const docTypes = params.docTypes && params.docTypes.length > 0 ? [...params.docTypes] : undefined;
    const res = docTypes
      ? await pool.query<{ rowid: string | number; content: string; title: string }>(
          'SELECT rowid, content, title FROM rag_documents WHERE namespace = $1 AND doc_type = ANY($2::text[])',
          [namespace, docTypes],
        )
      : await pool.query<{ rowid: string | number; content: string; title: string }>(
          'SELECT rowid, content, title FROM rag_documents WHERE namespace = $1',
          [namespace],
        );

    const toDelete: number[] = [];
    for (const row of res.rows) {
      if (normalizeForMatch(row.content).includes(needle) || normalizeForMatch(row.title).includes(needle)) {
        toDelete.push(Number(row.rowid));
      }
    }
    if (toDelete.length === 0) return 0;
    const del = await pool.query('DELETE FROM rag_documents WHERE rowid = ANY($1::bigint[])', [toDelete]);
    return Number(del.rowCount ?? toDelete.length);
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
