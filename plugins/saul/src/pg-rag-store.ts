import { createHash } from 'node:crypto';
import { createPgPool, type PgQueryable } from './pg-client.js';

export const PG_RAG_SCHEMA_VERSION = '2';
export const DEFAULT_PG_TOP_K = 2;
export const DEFAULT_PG_MIN_SCORE = 0.46;
export const DEFAULT_PG_MIN_VECTOR_SCORE = 0.47;
export const DEFAULT_PG_VECTOR_WEIGHT = 0.7;
export const DEFAULT_PG_TEXT_WEIGHT = 0.22;
export const DEFAULT_PG_RRF_WEIGHT = 0.08;
export const DEFAULT_PG_RRF_K = 60;
export const PG_COLD_MEMORY_HALF_LIFE_DAYS = 60;
export const DEFAULT_LEXICAL_RESCUE_MIN_TEXT = 0.65;
export const DEFAULT_LEXICAL_RESCUE_VEC_RATIO = 0.72;
export const DEFAULT_LEXICAL_ONLY_MIN_TEXT = 0.55;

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
 * Extract safe lowercase alphanumeric tokens and CJK 2-char bigrams for stock PostgreSQL `simple` tsquery.
 * Deduplicated for compact OR queries; never emits operators or punctuation.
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

/**
 * Extract document lexical tokens while preserving real term frequency (TF) for PostgreSQL `tsvector`.
 * Does not deduplicate so repeated names, clauses, and numbers retain true BM25-like weighting.
 */
export function extractDocumentLexicalTokens(raw: string, maxTokens = 4000): string {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/["'^*():;{}[\]\\|<>?!.,，。！？、；：“”‘’（）【】《》/+\-=~`@#$%&]+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  const tokens: string[] = [];
  const push = (t: string) => {
    if (!t || tokens.length >= maxTokens) return;
    tokens.push(t);
  };
  for (const part of cleaned.split(/\s+/u)) {
    for (const m of part.matchAll(/[a-z0-9]{2,}/gu)) push(m[0]);
    for (const m of part.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
      const run = m[0];
      if (run.length <= 4) push(run);
      for (let i = 0; i <= run.length - 2; i += 1) {
        push(run.slice(i, i + 2));
      }
    }
  }
  return tokens.join(' ');
}

export function buildWeightedLexicalFields(
  title: string,
  content: string,
): { titleTokens: string; contentTokens: string; searchTokens: string } {
  const titleTokens = extractDocumentLexicalTokens(title, 400);
  const contentTokens = extractDocumentLexicalTokens(content, 4000);
  const searchTokens = extractLexicalTokens(`${String(title ?? '')} ${String(content ?? '')}`, 512).join(' ');
  return { titleTokens, contentTokens, searchTokens };
}

export function buildSearchTokensText(title: string, content: string): string {
  return extractLexicalTokens(`${String(title ?? '')} ${String(content ?? '')}`, 512).join(' ');
}

export function buildPgTsQuery(raw: string): string {
  const tokens = extractLexicalTokens(raw, 20).filter((t) => /^[a-z0-9\u4e00-\u9fff]{2,}$/u.test(t));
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
export const PG_RAG_TRGM_EXTENSION_SQL = 'CREATE EXTENSION IF NOT EXISTS pg_trgm';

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
  title_tokens TEXT NOT NULL DEFAULT '',
  content_tokens TEXT NOT NULL DEFAULT '',
  search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', search_tokens)) STORED,
  search_weighted_tsv TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', title_tokens), 'A') ||
    setweight(to_tsvector('simple', content_tokens), 'B')
  ) STORED,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS title_tokens TEXT NOT NULL DEFAULT '';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS content_tokens TEXT NOT NULL DEFAULT '';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS search_weighted_tsv TSVECTOR GENERATED ALWAYS AS (
  setweight(to_tsvector('simple', title_tokens), 'A') ||
  setweight(to_tsvector('simple', content_tokens), 'B')
) STORED;
CREATE INDEX IF NOT EXISTS idx_rag_documents_ns ON rag_documents(namespace, doc_type);
CREATE INDEX IF NOT EXISTS idx_rag_documents_tsv ON rag_documents USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_rag_documents_weighted_tsv ON rag_documents USING GIN (search_weighted_tsv);
CREATE INDEX IF NOT EXISTS idx_rag_documents_title_trgm ON rag_documents USING GIN (lower(title) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_rag_documents_content_trgm ON rag_documents USING GIN (lower(content) gin_trgm_ops);
CREATE TABLE IF NOT EXISTS rag_document_vectors (
  doc_rowid BIGINT PRIMARY KEY REFERENCES rag_documents(rowid) ON DELETE CASCADE,
  embedding vector NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rag_vectors_hnsw_1024
  ON rag_document_vectors
  USING hnsw ((embedding::vector(1024)) vector_cosine_ops)
  WHERE vector_dims(embedding) = 1024;
`.trim();

export async function initPgRagSchema(pool: PgQueryable): Promise<void> {
  await pool.query(PG_RAG_EXTENSION_SQL);
  await pool.query(PG_RAG_TRGM_EXTENSION_SQL);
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

export interface HybridCandidateInput {
  id: string;
  namespace: string;
  docType: string;
  title: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: number;
  vectorScore: number;
  vectorRank?: number;
  ftsRank?: number;
  trgmSim?: number;
  lexicalRank?: number;
}

export interface FuseHybridOptions {
  queryText?: string;
  topK?: number;
  minScore?: number;
  minVectorScore?: number;
  vectorWeight?: number;
  textWeight?: number;
  rrfWeight?: number;
  rrfK?: number;
  timeDecayHalfLifeDays?: number;
  nowMs?: number;
  lexicalOnly?: boolean;
  returnAllCandidates?: boolean;
}

function computeQueryTokenCoverage(queryTokens: readonly string[], title: string, content: string): {
  coverage: number;
  titleHits: number;
} {
  if (queryTokens.length === 0) return { coverage: 0, titleHits: 0 };
  const lowerTitle = title.toLowerCase();
  const lowerContent = content.toLowerCase();
  let matched = 0;
  let titleHits = 0;
  for (const tok of queryTokens) {
    const inTitle = lowerTitle.includes(tok);
    if (inTitle) {
      matched += 1;
      titleHits += 1;
    } else if (lowerContent.includes(tok)) {
      matched += 1;
    }
  }
  return {
    coverage: matched / queryTokens.length,
    titleHits,
  };
}

/**
 * Pure dual-branch hybrid fusion (Vector + Weighted FTS/Trigram + RRF) with strict noise gates.
 * Supports normal dual-branch retrieval (including strong-lexical rescue for exact terms/clauses)
 * and lexical-only fallback when the Embedding endpoint is offline.
 */
export function fuseHybridRagCandidates(
  candidates: readonly HybridCandidateInput[],
  options: FuseHybridOptions = {},
): PgRagHit[] {
  const topK = Math.max(1, Math.min(50, Math.round(options.topK ?? DEFAULT_PG_TOP_K)));
  const minScore = options.minScore ?? DEFAULT_PG_MIN_SCORE;
  const minVectorScore = options.minVectorScore ?? DEFAULT_PG_MIN_VECTOR_SCORE;
  const vectorWeight = options.vectorWeight ?? DEFAULT_PG_VECTOR_WEIGHT;
  const textWeight = options.textWeight ?? DEFAULT_PG_TEXT_WEIGHT;
  const rrfWeight = options.rrfWeight ?? DEFAULT_PG_RRF_WEIGHT;
  const rrfK = options.rrfK ?? DEFAULT_PG_RRF_K;
  const halfLifeDays = options.timeDecayHalfLifeDays ?? 0;
  const nowMs = options.nowMs ?? Date.now();
  const lexicalOnly = Boolean(options.lexicalOnly);
  const maxRrf = 2 / (rrfK + 1);
  const queryTokens = extractLexicalTokens(options.queryText ?? '', 20);
  const rescueVecFloor = minVectorScore * DEFAULT_LEXICAL_RESCUE_VEC_RATIO;

  const hits: PgRagHit[] = [];
  for (const c of candidates) {
    const vectorScore = Math.max(0, Number.isFinite(c.vectorScore) ? c.vectorScore : 0);
    const rawFts = Math.max(0, Number.isFinite(c.ftsRank) ? (c.ftsRank as number) : 0);
    const rawTrgm = Math.max(0, Math.min(1, Number.isFinite(c.trgmSim) ? (c.trgmSim as number) : 0));

    // Calibrate PostgreSQL ts_rank_cd(..., 32) + trigram similarity + exact query token coverage into [0, 1].
    const ftsNorm = rawFts > 0 ? rawFts / (rawFts + 0.18) : 0;
    const { coverage, titleHits } = computeQueryTokenCoverage(queryTokens, c.title, c.content);
    const titleBoost = titleHits > 0 ? Math.min(0.18, titleHits * 0.09) : 0;
    const lexicalSignal =
      rawFts > 0 || rawTrgm > 0
        ? Math.min(1, Math.max(ftsNorm, rawTrgm * 0.9, coverage * 0.85) + titleBoost)
        : 0;
    const textScore = Number(lexicalSignal.toFixed(4));

    const rrfRaw =
      (c.vectorRank && c.vectorRank > 0 ? 1 / (rrfK + c.vectorRank) : 0) +
      (c.lexicalRank && c.lexicalRank > 0 ? 1 / (rrfK + c.lexicalRank) : 0);
    const rrfNorm = Math.min(1, rrfRaw / maxRrf);

    let combined: number;
    if (lexicalOnly) {
      if (textScore < DEFAULT_LEXICAL_ONLY_MIN_TEXT) continue;
      combined = textScore * 0.88 + rrfNorm * 0.12;
    } else {
      const vectorAdmitted = vectorScore >= minVectorScore;
      const strongLexicalRescue =
        vectorScore >= rescueVecFloor &&
        textScore >= DEFAULT_LEXICAL_RESCUE_MIN_TEXT &&
        (coverage >= 0.4 || titleHits > 0 || rawTrgm >= 0.35);

      if (!vectorAdmitted && !strongLexicalRescue) continue;

      if (textScore > 0) {
        combined = vectorWeight * vectorScore + textWeight * textScore + rrfWeight * rrfNorm;
        // Ensure dual-branch strong lexical rescue reflects high keyword confidence while keeping score bounded.
        if (!vectorAdmitted && strongLexicalRescue) {
          combined = Math.max(combined, 0.45 * vectorScore + 0.47 * textScore + 0.08 * rrfNorm);
        }
      } else {
        combined = Math.max((vectorWeight + rrfWeight) * vectorScore, vectorScore * 0.92);
      }
    }

    if (halfLifeDays > 0 && c.namespace !== 'canon') {
      const ageDays = Math.max(0, (nowMs - Number(c.createdAt ?? nowMs)) / 86_400_000);
      const decay = Math.pow(0.5, ageDays / halfLifeDays);
      combined *= 0.7 + 0.3 * decay;
    }

    if (combined < minScore) continue;

    hits.push({
      id: c.id,
      namespace: c.namespace,
      docType: c.docType,
      title: c.title,
      content: c.content,
      score: Number(Math.min(1, combined).toFixed(4)),
      vectorScore: Number(vectorScore.toFixed(4)),
      textScore,
      metadata: c.metadata,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.vectorScore - a.vectorScore || b.textScore - a.textScore);
  return options.returnAllCandidates ? hits : hits.slice(0, topK);
}

export interface PgRagSearchParams {
  queryText?: string;
  queryVector?: ArrayLike<number>;
  namespaces: string[];
  docTypes?: string[];
  topK?: number;
  minScore?: number;
  minVectorScore?: number;
  vectorWeight?: number;
  textWeight?: number;
  rrfWeight?: number;
  timeDecayHalfLifeDays?: number;
  nowMs?: number;
  /** When true, return all passing candidates without slicing to topK so caller can rerank first. */
  returnAllCandidates?: boolean;
}

interface RawDocRow {
  rowid: string | number;
  id: string;
  namespace: string;
  doc_type: string;
  title: string;
  content: string;
  metadata_json: string;
  created_at: string | number;
  vector_score?: string | number;
  fts_rank?: string | number;
  trgm_sim?: string | number;
}

/**
 * Single source of truth for PostgreSQL + pgvector dual-branch hybrid RAG storage.
 * Combines independent pgvector cosine recall (`<=>` + partial HNSW) and weighted GIN `tsvector` + `pg_trgm`
 * lexical recall via RRF fusion, while enforcing strict SQL-level namespace isolation (`namespace = ANY(...)`).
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
    const { titleTokens, contentTokens, searchTokens } = buildWeightedLexicalFields(doc.title, doc.content);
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
             metadata_json = $5, content_hash = $6, search_tokens = $7,
             title_tokens = $8, content_tokens = $9, updated_at = $10
         WHERE rowid = $11`,
        [
          doc.namespace,
          docType,
          doc.title,
          doc.content,
          metadataJson,
          contentHash,
          searchTokens,
          titleTokens,
          contentTokens,
          Math.round(nowMs),
          rowid,
        ],
      );
    } else {
      const inserted = await pool.query<{ rowid: string | number }>(
        `INSERT INTO rag_documents (
          id, namespace, doc_type, title, content, metadata_json, content_hash,
          search_tokens, title_tokens, content_tokens, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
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
          titleTokens,
          contentTokens,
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

  /** Backfill `title_tokens` and `content_tokens` for legacy rows migrated before schema v2. */
  async backfillWeightedTokens(): Promise<number> {
    const pool = await this.ensureReady();
    const res = await pool.query<{ rowid: string | number; title: string; content: string }>(
      "SELECT rowid, title, content FROM rag_documents WHERE title_tokens = '' OR content_tokens = ''",
    );
    let updated = 0;
    for (const r of res.rows) {
      const { titleTokens, contentTokens, searchTokens } = buildWeightedLexicalFields(
        String(r.title ?? ''),
        String(r.content ?? ''),
      );
      await pool.query(
        'UPDATE rag_documents SET title_tokens = $1, content_tokens = $2, search_tokens = $3 WHERE rowid = $4',
        [titleTokens, contentTokens, searchTokens, Number(r.rowid)],
      );
      updated += 1;
    }
    if (updated > 0) {
      await this.setMeta('schema_version', PG_RAG_SCHEMA_VERSION);
    }
    return updated;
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

  private async runInReadTransaction<T>(
    pool: PgQueryable,
    fn: (client: PgQueryable, inTransaction: boolean) => Promise<T>,
  ): Promise<T> {
    if (typeof pool.connect === 'function') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN READ ONLY');
        const result = await fn(client, true);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      } finally {
        client.release();
      }
    }
    return fn(pool, false);
  }

  private async queryVectorBranch(
    pool: PgQueryable,
    vecLiteral: string,
    dim: number,
    namespaces: string[],
    docTypes: string[],
    limit: number,
  ): Promise<RawDocRow[]> {
    const values: unknown[] = [vecLiteral, namespaces];
    let docTypeClause = '';
    if (docTypes.length > 0) {
      values.push(docTypes);
      docTypeClause = ` AND d.doc_type = ANY($${values.length}::text[])`;
    }
    values.push(limit);
    const limitParam = values.length;

    // Match the partial HNSW expression index when querying standard 1024-dim bge-m3 vectors.
    const vecExpr =
      dim === 1024
        ? '(v.embedding::vector(1024) <=> $1::vector(1024))'
        : '(v.embedding <=> $1::vector)';
    const dimClause = dim === 1024 ? ' AND vector_dims(v.embedding) = 1024' : '';

    const sql = `
      SELECT d.rowid, d.id, d.namespace, d.doc_type, d.title, d.content, d.metadata_json, d.created_at,
             (1 - ${vecExpr}) AS vector_score
      FROM rag_documents d
      INNER JOIN rag_document_vectors v ON v.doc_rowid = d.rowid
      WHERE d.namespace = ANY($2::text[])${docTypeClause}${dimClause}
      ORDER BY ${vecExpr} ASC
      LIMIT $${limitParam}
    `;
    return this.runInReadTransaction(pool, async (client, inTx) => {
      if (inTx) {
        // Enable pgvector >= 0.8 iterative HNSW scan inside a savepoint so older pgvector versions degrade cleanly.
        await client.query('SAVEPOINT hnsw_scan_cfg');
        try {
          await client.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
          await client.query('RELEASE SAVEPOINT hnsw_scan_cfg');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT hnsw_scan_cfg');
          await client.query('RELEASE SAVEPOINT hnsw_scan_cfg');
        }
      }
      const res = await client.query<RawDocRow>(sql, values);
      return res.rows;
    });
  }

  private async queryLexicalBranch(
    pool: PgQueryable,
    tsQuery: string,
    rawQuery: string,
    namespaces: string[],
    docTypes: string[],
    limit: number,
  ): Promise<RawDocRow[]> {
    const cleanQuery = rawQuery.trim().slice(0, 200);
    if (!tsQuery && cleanQuery.length < 2) return [];

    const values: unknown[] = [tsQuery, cleanQuery, namespaces];
    let docTypeClause = '';
    if (docTypes.length > 0) {
      values.push(docTypes);
      docTypeClause = ` AND d.doc_type = ANY($${values.length}::text[])`;
    }
    values.push(limit);
    const limitParam = values.length;

    // Query both weighted tsvector (title A + content B) and legacy search_tsv fallback plus pg_trgm GIN operators (% / <% ).
    const sql = `
      SELECT d.rowid, d.id, d.namespace, d.doc_type, d.title, d.content, d.metadata_json, d.created_at,
             CASE
               WHEN $1::text <> '' AND d.search_weighted_tsv @@ to_tsquery('simple', $1::text)
                 THEN ts_rank_cd(d.search_weighted_tsv, to_tsquery('simple', $1::text), 32)
               WHEN $1::text <> '' AND d.search_tsv @@ to_tsquery('simple', $1::text)
                 THEN ts_rank_cd(d.search_tsv, to_tsquery('simple', $1::text), 32)
               ELSE 0
             END AS fts_rank,
             GREATEST(
               similarity(lower(d.title), lower($2::text)),
               word_similarity(lower($2::text), lower(d.content))
             ) AS trgm_sim
      FROM rag_documents d
      WHERE d.namespace = ANY($3::text[])${docTypeClause}
        AND (
          ($1::text <> '' AND (d.search_weighted_tsv @@ to_tsquery('simple', $1::text) OR d.search_tsv @@ to_tsquery('simple', $1::text)))
          OR ($2::text <> '' AND (
            lower(d.title) % lower($2::text)
            OR lower($2::text) <% lower(d.content)
          ))
        )
      ORDER BY (
        CASE
          WHEN $1::text <> '' AND d.search_weighted_tsv @@ to_tsquery('simple', $1::text)
            THEN ts_rank_cd(d.search_weighted_tsv, to_tsquery('simple', $1::text), 32)
          WHEN $1::text <> '' AND d.search_tsv @@ to_tsquery('simple', $1::text)
            THEN ts_rank_cd(d.search_tsv, to_tsquery('simple', $1::text), 32)
          ELSE 0
        END * 2.0 + GREATEST(
          similarity(lower(d.title), lower($2::text)),
          word_similarity(lower($2::text), lower(d.content))
        )
      ) DESC
      LIMIT $${limitParam}
    `;
    return this.runInReadTransaction(pool, async (client, inTx) => {
      if (inTx) {
        await client.query('SET LOCAL pg_trgm.similarity_threshold = 0.18');
        await client.query('SET LOCAL pg_trgm.word_similarity_threshold = 0.25');
      }
      const res = await client.query<RawDocRow>(sql, values);
      return res.rows;
    });
  }

  /**
   * True dual-branch hybrid recall: runs independent pgvector semantic recall and weighted GIN tsvector/pg_trgm
   * lexical recall, fetches exact vector similarity for lexical-only rescues, and fuses via pure RRF scoring.
   * When `queryVector` is omitted, executes lexical-only fallback cleanly (Embedding offline resilience).
   */
  async search(params: PgRagSearchParams): Promise<PgRagHit[]> {
    if (!Array.isArray(params.namespaces) || params.namespaces.length === 0) return [];
    const hasVector = Boolean(params.queryVector && params.queryVector.length > 0);
    const queryText = String(params.queryText ?? '').trim();
    if (!hasVector && !queryText) {
      throw new Error('queryVector_or_queryText_required');
    }

    const pool = await this.ensureReady();
    if (hasVector) {
      const storedDim = await this.getMeta('embedding_dim');
      if (storedDim && Number(storedDim) !== params.queryVector!.length) {
        throw new Error(`EMBEDDING_DIM_MISMATCH: index expects ${storedDim}d, got ${params.queryVector!.length}d`);
      }
    }

    const topK = Math.max(1, Math.min(50, Math.round(params.topK ?? DEFAULT_PG_TOP_K)));
    const branchLimit = Math.max(24, topK * 8);
    const docTypes = Array.isArray(params.docTypes) ? params.docTypes.filter(Boolean) : [];
    const tsQuery = buildPgTsQuery(queryText);

    const vecLiteral = hasVector ? formatPgVector(params.queryVector!) : '';
    const vecDim = hasVector ? params.queryVector!.length : 0;

    const [vecRows, lexRows] = await Promise.all([
      hasVector
        ? this.queryVectorBranch(pool, vecLiteral, vecDim, params.namespaces, docTypes, branchLimit)
        : Promise.resolve<RawDocRow[]>([]),
      this.queryLexicalBranch(pool, tsQuery, queryText, params.namespaces, docTypes, branchLimit).catch(
        () => [] as RawDocRow[],
      ),
    ]);

    const byRowid = new Map<number, HybridCandidateInput>();
    const upsertRow = (row: RawDocRow): HybridCandidateInput => {
      const rowid = Number(row.rowid);
      let existing = byRowid.get(rowid);
      if (!existing) {
        existing = {
          id: String(row.id),
          namespace: String(row.namespace),
          docType: String(row.doc_type),
          title: String(row.title),
          content: String(row.content),
          metadata: JSON.parse(String(row.metadata_json || '{}')) as Record<string, unknown>,
          createdAt: Number(row.created_at ?? Date.now()),
          vectorScore: 0,
        };
        byRowid.set(rowid, existing);
      }
      return existing;
    };

    vecRows.forEach((row, idx) => {
      const cand = upsertRow(row);
      cand.vectorScore = Math.max(0, Number(row.vector_score ?? 0));
      cand.vectorRank = idx + 1;
    });

    const lexicalOnlyRowids: number[] = [];
    lexRows.forEach((row, idx) => {
      const rowid = Number(row.rowid);
      const hadVec = byRowid.has(rowid);
      const cand = upsertRow(row);
      cand.ftsRank = Math.max(0, Number(row.fts_rank ?? 0));
      cand.trgmSim = Math.max(0, Number(row.trgm_sim ?? 0));
      cand.lexicalRank = idx + 1;
      if (hasVector && !hadVec) lexicalOnlyRowids.push(rowid);
    });

    // Hydrate exact cosine similarity for lexical-only candidates so RRF + rescue gate use true vector scores.
    if (hasVector && lexicalOnlyRowids.length > 0) {
      try {
        const vecHydrate = await pool.query<{ doc_rowid: string | number; vector_score: string | number }>(
          `SELECT doc_rowid, (1 - (embedding <=> $1::vector)) AS vector_score
           FROM rag_document_vectors
           WHERE doc_rowid = ANY($2::bigint[])`,
          [vecLiteral, lexicalOnlyRowids],
        );
        for (const r of vecHydrate.rows) {
          const cand = byRowid.get(Number(r.doc_rowid));
          if (cand) cand.vectorScore = Math.max(0, Number(r.vector_score ?? 0));
        }
      } catch {
        // Keep vectorScore = 0 if hydration fails; noise gates remain fail-closed.
      }
    }

    return fuseHybridRagCandidates([...byRowid.values()], {
      queryText,
      topK,
      minScore: params.minScore,
      minVectorScore: params.minVectorScore,
      vectorWeight: params.vectorWeight,
      textWeight: params.textWeight,
      rrfWeight: params.rrfWeight,
      timeDecayHalfLifeDays: params.timeDecayHalfLifeDays,
      nowMs: params.nowMs,
      lexicalOnly: !hasVector,
      returnAllCandidates: params.returnAllCandidates,
    });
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
