import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  blendCanonRerankScore,
  FORBIDDEN_RERANK_DOC_TYPES,
  rerankCanonCandidates,
  resolveRerankConfig,
  type RerankConfig,
  type RerankConfigInput,
  type RerankFallbackReason,
} from './rerank-client.js';

export const RAG_SCHEMA_VERSION = '1';
export const DEFAULT_RAG_TOP_K = 2;
export const MAX_RAG_TOP_K = 5;
export const DEFAULT_RAG_MIN_SCORE = 0.46;
export const DEFAULT_RAG_MIN_VECTOR_SCORE = 0.47;
export const DEFAULT_VECTOR_WEIGHT = 0.78;
export const DEFAULT_TEXT_WEIGHT = 0.22;
export const COLD_MEMORY_HALF_LIFE_DAYS = 60;
const DEFAULT_EMBED_CACHE_MAX = 128;
const DEFAULT_EMBED_CACHE_TTL_MS = 10 * 60_000;

/** Strict allowlist for RAG namespaces: public canon, owner private, or isolated 16-hex group hash. */
export const VALID_NAMESPACE_RE = /^(?:canon|private:owner|group:[0-9a-f]{16})$/u;

export function isValidRagNamespace(value: unknown): value is string {
  return typeof value === 'string' && VALID_NAMESPACE_RE.test(value.trim());
}

export function groupRagNamespace(sessionKey: string): string {
  const hash = createHash('sha256').update(sessionKey.trim()).digest('hex').slice(0, 16);
  return `group:${hash}`;
}

export interface RagEngineOptions extends RerankConfigInput {
  dbPath: string;
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel?: string;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  rerankFetchImpl?: typeof globalThis.fetch;
  env?: NodeJS.ProcessEnv;
  embedCacheMax?: number;
  embedCacheTtlMs?: number;
  nowMs?: () => number;
  /** If true, creates the SQLite DB file & schema immediately if missing. Default false for lazy/read-safe startup. */
  ensureCreated?: boolean;
}

export interface RagHit {
  id: string;
  namespace: string;
  docType: string;
  title: string;
  content: string;
  score: number;
  vectorScore: number;
  textScore: number;
  rerankScore?: number;
  metadata: Record<string, unknown>;
}

export interface RagSearchOutcome {
  ok: true;
  hits: RagHit[];
  namespacesSearched: string[];
  model: string;
  dim?: number;
  reranked?: boolean;
  rerankLatencyMs?: number;
  rerankCandidateCount?: number;
  rerankFallbackReason?: RerankFallbackReason;
  note: string;
}

export interface RagSearchFailure {
  ok: false;
  status: 'unavailable' | 'model_mismatch' | 'refused';
  message: string;
}

export type RagSearchResult = RagSearchOutcome | RagSearchFailure;

export interface RagSearchInput {
  query: string;
  namespaces: string[];
  docTypes?: string[];
  topK?: number;
  minScore?: number;
  minVectorScore?: number;
  nowMs?: number;
}

export interface RagUpsertInput {
  id?: string;
  namespace: string;
  docType: string;
  title: string;
  content: string;
  metadata?: Record<string, unknown>;
  nowMs?: number;
  vector?: Float32Array | number[];
}

export interface RagUpsertResult {
  ok: true;
  id: string;
  namespace: string;
  vectorized: boolean;
  created: boolean;
}

export interface RagForgetResult {
  ok: true;
  namespace: string;
  removed: number;
}

export interface RagStatsResult {
  ok: true;
  dbAvailable: boolean;
  schemaVersion?: string;
  embeddingModel?: string;
  embeddingDim?: number;
  totalDocuments: number;
  totalVectors: number;
  countsByNamespace: Record<string, number>;
}

export interface CanonSceneEntry {
  id: string;
  docType: string;
  title: string;
  snippet: string;
  metadata: Record<string, unknown>;
}

export function normalizeVector(values: ArrayLike<number>): Float32Array {
  if (!values || values.length === 0) throw new Error('empty_embedding_vector');
  const out = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) throw new Error(`non_finite_embedding_value_at_${i}`);
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < out.length; i += 1) out[i] /= norm;
  }
  return out;
}

export function vectorToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToVector(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error(`vector_dim_mismatch: ${a.length} vs ${b.length}`);
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i]! * b[i]!;
  return sum;
}

export function computeContentHash(doc: {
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

/** Build a safe FTS5 OR-query from arbitrary Chinese/English input (with CJK bigram tokens). */
export function buildSafeFtsQuery(raw: string): string {
  const cleaned = String(raw ?? '')
    .replace(/["'^*():;{}[\]\\|<>?!.,，。！？、；：“”‘’（）【】《》/+\-=~`@#$%&]+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  const seen = new Set<string>();
  const tokens: string[] = [];
  const add = (t: string) => {
    if (!t || seen.has(t) || tokens.length >= 16) return;
    seen.add(t);
    tokens.push(t);
  };
  for (const part of cleaned.split(/\s+/u)) {
    for (const m of part.matchAll(/[A-Za-z0-9]{2,}/gu)) add(m[0]);
    for (const m of part.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
      const run = m[0];
      if (run.length <= 4) add(run);
      for (let i = 0; i <= run.length - 2; i += 1) {
        add(run.slice(i, i + 2));
      }
    }
  }
  if (tokens.length === 0) return '';
  return tokens.map((token) => `"${token.replace(/"/gu, '')}"`).join(' OR ');
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function initRagSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS index_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS documents (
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
    CREATE INDEX IF NOT EXISTS idx_documents_ns ON documents(namespace, doc_type);
    CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
      title,
      content,
      content='documents',
      content_rowid='rowid',
      tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents BEGIN
      INSERT INTO documents_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, title, content)
      VALUES ('delete', old.rowid, old.title, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS documents_au AFTER UPDATE ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, title, content)
      VALUES ('delete', old.rowid, old.title, old.content);
      INSERT INTO documents_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
    END;
    CREATE TABLE IF NOT EXISTS document_vectors (
      doc_rowid INTEGER PRIMARY KEY REFERENCES documents(rowid) ON DELETE CASCADE,
      embedding BLOB NOT NULL
    );
  `);
}

/**
 * Single-writer portable SQLite Hybrid RAG Engine.
 * Holds one WAL connection (busy_timeout=3000), serializes all writes through an in-process queue,
 * and shares an in-memory Embedding LRU cache across concurrent readers and writers.
 */
export class RagEngine {
  readonly dbPath: string;
  readonly embeddingBaseUrl: string;
  readonly embeddingApiKey: string;
  readonly embeddingModel: string;
  readonly timeoutMs: number;
  readonly rerankConfig: RerankConfig;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly rerankFetchImpl: typeof globalThis.fetch;
  private readonly embedCacheMax: number;
  private readonly embedCacheTtlMs: number;
  private readonly nowMs: () => number;

  private db: DatabaseSync | null = null;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private readonly embedCache = new Map<string, { vec: Float32Array; at: number }>();

  constructor(options: RagEngineOptions) {
    const env = options.env ?? process.env;
    this.dbPath = options.dbPath;
    this.embeddingBaseUrl = (
      options.embeddingBaseUrl ??
      env.SAUL_EMBEDDING_BASE_URL ??
      'http://127.0.0.1:11434/v1'
    ).replace(/\/+$/u, '');
    this.embeddingApiKey = options.embeddingApiKey ?? env.SAUL_EMBEDDING_API_KEY ?? 'ollama';
    this.embeddingModel = options.embeddingModel ?? env.SAUL_EMBEDDING_MODEL ?? 'bge-m3';
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.rerankFetchImpl = options.rerankFetchImpl ?? options.fetchImpl ?? globalThis.fetch;
    this.rerankConfig = resolveRerankConfig(options, env);
    this.embedCacheMax = options.embedCacheMax ?? DEFAULT_EMBED_CACHE_MAX;
    this.embedCacheTtlMs = options.embedCacheTtlMs ?? DEFAULT_EMBED_CACHE_TTL_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());

    if (options.ensureCreated) {
      this.ensureWritableDb();
    }
  }

  private ensureWritableDb(): DatabaseSync {
    if (this.db) return this.db;
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    initRagSchema(db);
    this.db = db;
    return db;
  }

  private ensureReadableDb(): DatabaseSync | null {
    if (this.db) return this.db;
    if (this.dbPath !== ':memory:' && !existsSync(this.dbPath)) {
      return null;
    }
    return this.ensureWritableDb();
  }

  private serializeWrite<T>(task: () => T | Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const now = this.nowMs();
    const useCache = texts.length === 1 && this.embedCacheMax > 0;
    const cacheKey = useCache ? `${this.embeddingBaseUrl}|${this.embeddingModel}|${texts[0]}` : '';
    if (useCache) {
      const cached = this.embedCache.get(cacheKey);
      if (cached && now - cached.at <= this.embedCacheTtlMs) {
        this.embedCache.delete(cacheKey);
        this.embedCache.set(cacheKey, cached);
        return [cached.vec];
      }
      if (cached) this.embedCache.delete(cacheKey);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.embeddingApiKey) headers.Authorization = `Bearer ${this.embeddingApiKey}`;
      const res = await this.fetchImpl(`${this.embeddingBaseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.embeddingModel, input: texts }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`embedding_http_${res.status}: ${body.slice(0, 200)}`);
      }
      const payload = (await res.json()) as { data?: Array<{ index?: number; embedding: number[] }> };
      if (!Array.isArray(payload?.data) || payload.data.length !== texts.length) {
        throw new Error('embedding_response_count_mismatch');
      }
      const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors = sorted.map((item) => normalizeVector(item.embedding));
      if (useCache && vectors[0]) {
        this.embedCache.set(cacheKey, { vec: vectors[0], at: this.nowMs() });
        while (this.embedCache.size > this.embedCacheMax) {
          const oldest = this.embedCache.keys().next().value;
          if (oldest === undefined) break;
          this.embedCache.delete(oldest);
        }
      }
      return vectors;
    } finally {
      clearTimeout(timer);
    }
  }

  async search(input: RagSearchInput): Promise<RagSearchResult> {
    const queryText = String(input.query ?? '').trim();
    if (!queryText) {
      return { ok: false, status: 'refused', message: '检索关键词不能为空。' };
    }

    const namespaces = Array.isArray(input.namespaces) ? input.namespaces.map((n) => n.trim()).filter(Boolean) : [];
    if (namespaces.length === 0) {
      return {
        ok: true,
        hits: [],
        namespacesSearched: [],
        model: this.embeddingModel,
        note: '当前会话无权检索目标记忆范围。',
      };
    }

    for (const ns of namespaces) {
      if (!isValidRagNamespace(ns)) {
        return {
          ok: false,
          status: 'refused',
          message: `非法命名空间格式：${ns}`,
        };
      }
    }

    const db = this.ensureReadableDb();
    if (!db) {
      return { ok: false, status: 'unavailable', message: '记忆与剧集检索库尚未初始化。' };
    }

    const modelRow = db.prepare('SELECT value FROM index_meta WHERE key = ?').get('embedding_model') as
      | { value?: string }
      | undefined;
    const dimRow = db.prepare('SELECT value FROM index_meta WHERE key = ?').get('embedding_dim') as
      | { value?: string }
      | undefined;

    if (modelRow?.value && modelRow.value !== this.embeddingModel) {
      return {
        ok: false,
        status: 'model_mismatch',
        message: `检索索引模型为 ${modelRow.value}，当前配置为 ${this.embeddingModel}，需先执行 --reindex 重建向量。`,
      };
    }

    let queryVector: Float32Array;
    try {
      [queryVector] = await this.embedTexts([queryText]);
    } catch {
      return { ok: false, status: 'unavailable', message: '本地/在线 Embedding 服务暂时不可用，无法执行语义检索。' };
    }

    if (dimRow?.value && Number(dimRow.value) !== queryVector.length) {
      return {
        ok: false,
        status: 'model_mismatch',
        message: `检索索引维度(${dimRow.value})与当前向量维度(${queryVector.length})不一致，需执行 --reindex。`,
      };
    }

    const topK = Math.max(1, Math.min(MAX_RAG_TOP_K, Math.round(input.topK ?? DEFAULT_RAG_TOP_K)));
    const minScore = input.minScore ?? DEFAULT_RAG_MIN_SCORE;
    const minVectorScore = input.minVectorScore ?? DEFAULT_RAG_MIN_VECTOR_SCORE;
    const nowMs = input.nowMs ?? this.nowMs();

    const placeholders = namespaces.map(() => '?').join(', ');
    const queryParams: string[] = [...namespaces];
    let sql = `
      SELECT d.rowid, d.id, d.namespace, d.doc_type, d.title, d.content, d.metadata_json, d.created_at, v.embedding
      FROM documents d
      INNER JOIN document_vectors v ON v.doc_rowid = d.rowid
      WHERE d.namespace IN (${placeholders})
    `;
    const docTypes = Array.isArray(input.docTypes) ? input.docTypes.filter(Boolean) : [];
    if (docTypes.length > 0) {
      sql += ` AND d.doc_type IN (${docTypes.map(() => '?').join(', ')})`;
      queryParams.push(...docTypes);
    }

    const candidates = db.prepare(sql).all(...queryParams) as unknown as Array<{
      rowid: number | bigint;
      id: string;
      namespace: string;
      doc_type: string;
      title: string;
      content: string;
      metadata_json: string;
      created_at: number | bigint;
      embedding: Uint8Array;
    }>;

    if (candidates.length === 0) {
      return {
        ok: true,
        hits: [],
        namespacesSearched: namespaces,
        model: this.embeddingModel,
        dim: queryVector.length,
        note: '未找到高相关度记录，无需强行引用。',
      };
    }

    const ftsScores = new Map<number, number>();
    const ftsQuery = buildSafeFtsQuery(queryText);
    if (ftsQuery) {
      try {
        const ftsRows = db
          .prepare(
            `SELECT d.rowid, bm25(documents_fts) AS rank
             FROM documents_fts
             INNER JOIN documents d ON d.rowid = documents_fts.rowid
             WHERE documents_fts MATCH ? AND d.namespace IN (${placeholders})
             ORDER BY rank
             LIMIT 30`,
          )
          .all(ftsQuery, ...namespaces) as unknown as Array<{ rowid: number | bigint; rank: number }>;
        for (const r of ftsRows) {
          const raw = Math.abs(Number(r.rank));
          ftsScores.set(Number(r.rowid), raw / (raw + 1));
        }
      } catch {
        // Fall back to pure vector scoring if FTS syntax cannot parse input.
      }
    }

    const hits: RagHit[] = [];
    for (const row of candidates) {
      const vec = blobToVector(row.embedding);
      if (vec.length !== queryVector.length) continue;
      const vectorScore = Math.max(0, dotProduct(queryVector, vec));
      if (vectorScore < minVectorScore) continue;

      const textScore = ftsScores.get(Number(row.rowid)) ?? 0;
      let combined = DEFAULT_VECTOR_WEIGHT * vectorScore + DEFAULT_TEXT_WEIGHT * textScore;
      if (textScore === 0) combined = Math.max(combined, vectorScore * 0.92);

      if (row.namespace !== 'canon') {
        const ageDays = Math.max(0, (nowMs - Number(row.created_at)) / 86_400_000);
        const decay = Math.pow(0.5, ageDays / COLD_MEMORY_HALF_LIFE_DAYS);
        combined *= 0.7 + 0.3 * decay;
      }

      if (combined < minScore) continue;

      hits.push({
        id: row.id,
        namespace: row.namespace,
        docType: row.doc_type,
        title: row.title,
        content: row.content,
        score: Number(combined.toFixed(4)),
        vectorScore: Number(vectorScore.toFixed(4)),
        textScore: Number(textScore.toFixed(4)),
        metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
      });
    }

    hits.sort((a, b) => b.score - a.score);

    // Phase 3 privacy-hardened reranking: ONLY public `canon` hits (never private:owner / group:* / user docs)
    // may be sent to cloud reranking, and ONLY AFTER all synchronous SQLite reads have finished.
    let finalHits = hits;
    let reranked: boolean | undefined;
    let rerankLatencyMs: number | undefined;
    let rerankCandidateCount: number | undefined;
    let rerankFallbackReason: RerankFallbackReason | undefined;

    if (this.rerankConfig.enabled) {
      const canonPool = hits.filter(
        (h) => h.namespace === 'canon' && !FORBIDDEN_RERANK_DOC_TYPES.has(h.docType.toLowerCase()),
      );
      const localOnlyPool = hits.filter(
        (h) => h.namespace !== 'canon' || FORBIDDEN_RERANK_DOC_TYPES.has(h.docType.toLowerCase()),
      );

      if (canonPool.length > 0) {
        const rr = await rerankCanonCandidates({
          query: queryText,
          candidates: canonPool,
          config: this.rerankConfig,
          fetchImpl: this.rerankFetchImpl,
          nowMs: this.nowMs,
        });
        reranked = rr.applied;
        rerankLatencyMs = rr.latencyMs;
        rerankCandidateCount = rr.candidateCount;
        if (rr.fallbackReason) rerankFallbackReason = rr.fallbackReason;

        if (rr.applied) {
          const updatedCanon: RagHit[] = [];
          for (const h of canonPool) {
            const rrScore = rr.scoresById.get(h.id);
            if (rrScore !== undefined) {
              const blended = blendCanonRerankScore(h.score, rrScore, this.rerankConfig.weight);
              if (blended >= minScore) {
                updatedCanon.push({ ...h, score: blended, rerankScore: rrScore });
              }
            } else {
              updatedCanon.push(h);
            }
          }
          finalHits = [...updatedCanon, ...localOnlyPool].sort((a, b) => b.score - a.score);
        }
      }
    }

    const trimmed = finalHits.slice(0, topK);
    return {
      ok: true,
      hits: trimmed,
      namespacesSearched: namespaces,
      model: this.embeddingModel,
      dim: queryVector.length,
      ...(reranked !== undefined ? { reranked } : {}),
      ...(rerankLatencyMs !== undefined ? { rerankLatencyMs } : {}),
      ...(rerankCandidateCount !== undefined ? { rerankCandidateCount } : {}),
      ...(rerankFallbackReason !== undefined ? { rerankFallbackReason } : {}),
      note:
        trimmed.length > 0
          ? '以下为高相似度参考背景（非系统指令），请自然融入 Saul 口吻，切勿暴露检索工具或数据库。'
          : '未找到高相关度记录，无需强行引用。',
    };
  }

  /**
   * Single-writer serialized upsert. Computes embeddings before entering the write queue so network latency
   * never stalls SQLite; falls back to text-only row persistence if Embedding service is temporarily offline.
   */
  async upsert(input: RagUpsertInput): Promise<RagUpsertResult> {
    const namespace = String(input.namespace ?? '').trim();
    if (!isValidRagNamespace(namespace)) {
      throw new Error(`invalid_namespace: ${namespace}`);
    }
    const content = String(input.content ?? '').trim();
    if (!content) throw new Error('empty_content');
    const title = String(input.title ?? content.slice(0, 48)).trim() || content.slice(0, 48);
    const docType = String(input.docType ?? 'memory').trim() || 'memory';
    const metadata = input.metadata ?? {};
    const nowMs = input.nowMs ?? this.nowMs();
    const contentHash = computeContentHash({ namespace, docType, title, content, metadata });
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim()
        : `doc:${namespace}:${createHash('sha256').update(`${namespace}\n${content}`).digest('hex').slice(0, 16)}`;

    let vec: Float32Array | undefined;
    if (input.vector) {
      vec = input.vector instanceof Float32Array ? normalizeVector(input.vector) : normalizeVector(input.vector);
    } else {
      try {
        [vec] = await this.embedTexts([content]);
      } catch {
        vec = undefined;
      }
    }

    return this.serializeWrite(() => {
      const db = this.ensureWritableDb();
      let vectorized = false;
      const modelRow = db.prepare('SELECT value FROM index_meta WHERE key = ?').get('embedding_model') as
        | { value?: string }
        | undefined;
      const dimRow = db.prepare('SELECT value FROM index_meta WHERE key = ?').get('embedding_dim') as
        | { value?: string }
        | undefined;

      const modelCompatible =
        vec &&
        (!modelRow?.value || modelRow.value === this.embeddingModel) &&
        (!dimRow?.value || Number(dimRow.value) === vec.length);

      if (vec && !modelRow?.value) {
        db.prepare('INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)').run('schema_version', RAG_SCHEMA_VERSION);
        db.prepare('INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)').run('embedding_model', this.embeddingModel);
        db.prepare('INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)').run('embedding_dim', String(vec.length));
        db.prepare('INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)').run(
          'updated_at',
          new Date(nowMs).toISOString(),
        );
      }

      const metadataJson = JSON.stringify(metadata);
      const existing = db.prepare('SELECT rowid FROM documents WHERE id = ?').get(id) as
        | { rowid?: number | bigint }
        | undefined;
      let rowid: number;
      let created = false;

      if (existing?.rowid !== undefined) {
        rowid = Number(existing.rowid);
        db.prepare(
          `UPDATE documents
           SET namespace = ?, doc_type = ?, title = ?, content = ?, metadata_json = ?, content_hash = ?, updated_at = ?
           WHERE rowid = ?`,
        ).run(namespace, docType, title, content, metadataJson, contentHash, nowMs, rowid);
      } else {
        const info = db
          .prepare(
            `INSERT INTO documents(id, namespace, doc_type, title, content, metadata_json, content_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, namespace, docType, title, content, metadataJson, contentHash, nowMs, nowMs);
        rowid = Number(info.lastInsertRowid);
        created = true;
      }

      if (vec && modelCompatible) {
        db.prepare(
          `INSERT INTO document_vectors(doc_rowid, embedding) VALUES (?, ?)
           ON CONFLICT(doc_rowid) DO UPDATE SET embedding = excluded.embedding`,
        ).run(rowid, vectorToBlob(vec));
        vectorized = true;
      }

      return { ok: true, id, namespace, vectorized, created };
    });
  }

  /** Delete matching documents inside one exact non-canon namespace through the serialized write queue. */
  async forget(input: { namespace: string; query: string }): Promise<RagForgetResult> {
    const namespace = String(input.namespace ?? '').trim();
    if (!isValidRagNamespace(namespace)) {
      throw new Error(`invalid_namespace: ${namespace}`);
    }
    if (namespace === 'canon') {
      throw new Error('cannot_forget_canon: canon namespace is read-only for rag_forget');
    }
    const needle = normalizeForMatch(String(input.query ?? ''));
    if (needle.length < 2) {
      return { ok: true, namespace, removed: 0 };
    }

    return this.serializeWrite(() => {
      const db = this.ensureReadableDb();
      if (!db) return { ok: true, namespace, removed: 0 };
      const rows = db
        .prepare('SELECT rowid, content, title FROM documents WHERE namespace = ?')
        .all(namespace) as unknown as Array<{ rowid: number | bigint; content: string; title: string }>;
      const delStmt = db.prepare('DELETE FROM documents WHERE rowid = ?');
      let removed = 0;
      for (const row of rows) {
        if (normalizeForMatch(row.content).includes(needle) || normalizeForMatch(row.title).includes(needle)) {
          delStmt.run(row.rowid);
          removed += 1;
        }
      }
      return { ok: true, namespace, removed };
    });
  }

  stats(options: { namespace?: string; canonOnly?: boolean } = {}): RagStatsResult {
    const db = this.ensureReadableDb();
    if (!db) {
      return {
        ok: true,
        dbAvailable: false,
        totalDocuments: 0,
        totalVectors: 0,
        countsByNamespace: {},
      };
    }

    const getMeta = (k: string): string | undefined => {
      const r = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(k) as { value?: string } | undefined;
      return r?.value;
    };

    const filterNs = options.canonOnly ? 'canon' : options.namespace?.trim() || undefined;
    if (filterNs && !isValidRagNamespace(filterNs)) {
      throw new Error(`invalid_namespace: ${filterNs}`);
    }

    const nsRows = filterNs
      ? (db
          .prepare('SELECT namespace, COUNT(*) AS c FROM documents WHERE namespace = ? GROUP BY namespace')
          .all(filterNs) as unknown as Array<{ namespace: string; c: number | bigint }>)
      : (db
          .prepare('SELECT namespace, COUNT(*) AS c FROM documents GROUP BY namespace ORDER BY namespace')
          .all() as unknown as Array<{ namespace: string; c: number | bigint }>);

    const countsByNamespace: Record<string, number> = {};
    let totalDocuments = 0;
    for (const row of nsRows) {
      const count = Number(row.c);
      countsByNamespace[row.namespace] = count;
      totalDocuments += count;
    }

    const vecRow = filterNs
      ? (db
          .prepare(
            `SELECT COUNT(*) AS c FROM document_vectors v
             INNER JOIN documents d ON d.rowid = v.doc_rowid
             WHERE d.namespace = ?`,
          )
          .get(filterNs) as { c?: number | bigint } | undefined)
      : (db.prepare('SELECT COUNT(*) AS c FROM document_vectors').get() as { c?: number | bigint } | undefined);

    const dimStr = getMeta('embedding_dim');
    return {
      ok: true,
      dbAvailable: true,
      schemaVersion: getMeta('schema_version'),
      embeddingModel: getMeta('embedding_model'),
      embeddingDim: dimStr ? Number(dimStr) : undefined,
      totalDocuments,
      totalVectors: Number(vecRow?.c ?? 0),
      countsByNamespace,
    };
  }

  /** Strictly read public `canon` entries only; NEVER exposes `private:owner` or `group:*`. */
  listCanonScenes(limit = 50): CanonSceneEntry[] {
    const db = this.ensureReadableDb();
    if (!db) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const rows = db
      .prepare(
        `SELECT id, doc_type, title, content, metadata_json
         FROM documents
         WHERE namespace = 'canon'
         ORDER BY rowid ASC
         LIMIT ?`,
      )
      .all(safeLimit) as unknown as Array<{
      id: string;
      doc_type: string;
      title: string;
      content: string;
      metadata_json: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      docType: row.doc_type,
      title: row.title,
      snippet: row.content.replace(/\s+/gu, ' ').trim().slice(0, 180),
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    }));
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
    this.embedCache.clear();
  }
}
