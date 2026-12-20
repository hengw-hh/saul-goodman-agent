// Portable SQLite Hybrid RAG Store built on Node 24's built-in `node:sqlite`.
// Zero C++ addon compilation: works identically on Windows host & Linux Docker containers.
// Supports strict namespace isolation, model/dim compatibility checks, incremental upsert,
// full reindex on provider/model migration, and similarity-threshold-first hybrid recall.

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { blobToVector, dotProduct, vectorToBlob } from './embed-client.mjs';

export const RAG_SCHEMA_VERSION = '1';

export const DEFAULT_SEARCH_OPTIONS = {
  topK: 2,
  minScore: 0.46,
  minVectorScore: 0.47,
  vectorWeight: 0.78,
  textWeight: 0.22,
};

export function computeContentHash(doc) {
  const payload = JSON.stringify({
    namespace: doc.namespace,
    doc_type: doc.doc_type,
    title: doc.title,
    content: doc.content,
    metadata: doc.metadata ?? {},
  });
  return createHash('sha256').update(payload).digest('hex');
}

/** Build a safe FTS5 OR-query from arbitrary Chinese/English user input (with CJK bigram tokens). */
export function buildSafeFtsQuery(raw) {
  const cleaned = String(raw ?? '')
    .replace(/["'^*():;{}[\]\\|<>?!.,，。！？、；：“”‘’（）【】《》/+\-=~`@#$%&]+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  const seen = new Set();
  const tokens = [];
  const add = (t) => {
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

export class RagStore {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 3000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.#initSchema();
  }

  #initSchema() {
    this.db.exec(`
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

  close() {
    this.db.close();
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key);
    return row ? row.value : undefined;
  }

  setMeta(key, value) {
    this.db
      .prepare('INSERT INTO index_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  getIndexInfo() {
    return {
      schemaVersion: this.getMeta('schema_version'),
      embeddingModel: this.getMeta('embedding_model'),
      embeddingDim: this.getMeta('embedding_dim') ? Number(this.getMeta('embedding_dim')) : undefined,
      embeddingBaseUrlHint: this.getMeta('embedding_base_url_hint'),
      updatedAt: this.getMeta('updated_at'),
      documentCount: Number(this.db.prepare('SELECT COUNT(*) AS c FROM documents').get().c),
      vectorCount: Number(this.db.prepare('SELECT COUNT(*) AS c FROM document_vectors').get().c),
    };
  }

  /**
   * Guard against silently mixing vectors from different models or dimensions.
   * On first write (empty meta), records the model & dim automatically.
   */
  ensureModelCompatible({ model, dim, baseUrlHint = '' }) {
    const currentModel = this.getMeta('embedding_model');
    const currentDim = this.getMeta('embedding_dim');
    if (currentModel && (currentModel !== model || Number(currentDim) !== dim)) {
      throw new Error(
        `EMBEDDING_MODEL_MISMATCH: index uses ${currentModel} (${currentDim}d), ` +
          `but runtime requested ${model} (${dim}d). Run with --reindex to rebuild vectors.`,
      );
    }
    this.setMeta('schema_version', RAG_SCHEMA_VERSION);
    this.setMeta('embedding_model', model);
    this.setMeta('embedding_dim', String(dim));
    if (baseUrlHint) this.setMeta('embedding_base_url_hint', baseUrlHint);
    this.setMeta('updated_at', new Date().toISOString());
  }

  /** Clear all stored vectors & model metadata before a full --reindex. Preserves documents if desired. */
  resetVectorsForReindex({ model, dim, baseUrlHint = '' }) {
    this.db.exec('DELETE FROM document_vectors;');
    this.setMeta('schema_version', RAG_SCHEMA_VERSION);
    this.setMeta('embedding_model', model);
    this.setMeta('embedding_dim', String(dim));
    if (baseUrlHint) this.setMeta('embedding_base_url_hint', baseUrlHint);
    this.setMeta('updated_at', new Date().toISOString());
  }

  getExistingHashMap(namespace) {
    const rows = namespace
      ? this.db.prepare('SELECT id, rowid, content_hash FROM documents WHERE namespace = ?').all(namespace)
      : this.db.prepare('SELECT id, rowid, content_hash FROM documents').all();
    const map = new Map();
    for (const row of rows) map.set(row.id, { rowid: Number(row.rowid), contentHash: row.content_hash });
    return map;
  }

  hasVector(rowid) {
    const row = this.db.prepare('SELECT 1 AS ok FROM document_vectors WHERE doc_rowid = ?').get(rowid);
    return Boolean(row);
  }

  upsertDocument(doc, vector, nowMs = Date.now()) {
    const contentHash = doc.content_hash ?? computeContentHash(doc);
    const metadataJson = JSON.stringify(doc.metadata ?? {});
    const existing = this.db.prepare('SELECT rowid FROM documents WHERE id = ?').get(doc.id);
    let rowid;
    if (existing) {
      rowid = Number(existing.rowid);
      this.db
        .prepare(
          `UPDATE documents
           SET namespace = ?, doc_type = ?, title = ?, content = ?, metadata_json = ?, content_hash = ?, updated_at = ?
           WHERE rowid = ?`,
        )
        .run(doc.namespace, doc.doc_type, doc.title, doc.content, metadataJson, contentHash, nowMs, rowid);
    } else {
      const info = this.db
        .prepare(
          `INSERT INTO documents(id, namespace, doc_type, title, content, metadata_json, content_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(doc.id, doc.namespace, doc.doc_type, doc.title, doc.content, metadataJson, contentHash, nowMs, nowMs);
      rowid = Number(info.lastInsertRowid);
    }

    if (vector) {
      const blob = vectorToBlob(vector);
      this.db
        .prepare(
          `INSERT INTO document_vectors(doc_rowid, embedding) VALUES (?, ?)
           ON CONFLICT(doc_rowid) DO UPDATE SET embedding = excluded.embedding`,
        )
        .run(rowid, blob);
    }
    return rowid;
  }

  deleteStaleInNamespace(namespace, keepIds) {
    const rows = this.db.prepare('SELECT id FROM documents WHERE namespace = ?').all(namespace);
    let removed = 0;
    const delStmt = this.db.prepare('DELETE FROM documents WHERE id = ?');
    for (const row of rows) {
      if (!keepIds.has(row.id)) {
        delStmt.run(row.id);
        removed += 1;
      }
    }
    return removed;
  }

  listDocuments(namespace) {
    const rows = namespace
      ? this.db
          .prepare('SELECT rowid, id, namespace, doc_type, title, content, metadata_json, content_hash, created_at FROM documents WHERE namespace = ? ORDER BY rowid')
          .all(namespace)
      : this.db
          .prepare('SELECT rowid, id, namespace, doc_type, title, content, metadata_json, content_hash, created_at FROM documents ORDER BY rowid')
          .all();
    return rows.map((r) => ({
      rowid: Number(r.rowid),
      id: r.id,
      namespace: r.namespace,
      doc_type: r.doc_type,
      title: r.title,
      content: r.content,
      metadata: JSON.parse(r.metadata_json),
      content_hash: r.content_hash,
      created_at: Number(r.created_at),
    }));
  }

  /**
   * Similarity-threshold-first hybrid recall with strict namespace isolation.
   * Returns only hits passing both `minVectorScore` and combined `minScore`, capped at `topK`.
   */
  search({
    queryText = '',
    queryVector,
    namespaces = ['canon'],
    docTypes,
    topK = DEFAULT_SEARCH_OPTIONS.topK,
    minScore = DEFAULT_SEARCH_OPTIONS.minScore,
    minVectorScore = DEFAULT_SEARCH_OPTIONS.minVectorScore,
    vectorWeight = DEFAULT_SEARCH_OPTIONS.vectorWeight,
    textWeight = DEFAULT_SEARCH_OPTIONS.textWeight,
    timeDecayHalfLifeDays = 0,
    nowMs = Date.now(),
  }) {
    if (!queryVector) throw new Error('queryVector_required');
    if (!Array.isArray(namespaces) || namespaces.length === 0) return [];

    const storedDim = this.getMeta('embedding_dim');
    if (storedDim && Number(storedDim) !== queryVector.length) {
      throw new Error(`EMBEDDING_DIM_MISMATCH: index expects ${storedDim}d, got ${queryVector.length}d`);
    }

    const nsPlaceholders = namespaces.map(() => '?').join(', ');
    const params = [...namespaces];
    let sql = `
      SELECT d.rowid, d.id, d.namespace, d.doc_type, d.title, d.content, d.metadata_json, d.created_at, v.embedding
      FROM documents d
      INNER JOIN document_vectors v ON v.doc_rowid = d.rowid
      WHERE d.namespace IN (${nsPlaceholders})
    `;
    if (Array.isArray(docTypes) && docTypes.length > 0) {
      sql += ` AND d.doc_type IN (${docTypes.map(() => '?').join(', ')})`;
      params.push(...docTypes);
    }

    const candidates = this.db.prepare(sql).all(...params);
    if (candidates.length === 0) return [];

    // Optional BM25 boost via FTS5, strictly intersected with namespace-filtered rowids.
    const ftsScores = new Map();
    const ftsQuery = buildSafeFtsQuery(queryText);
    if (ftsQuery) {
      try {
        const ftsSql = `
          SELECT d.rowid, bm25(documents_fts) AS rank
          FROM documents_fts
          INNER JOIN documents d ON d.rowid = documents_fts.rowid
          WHERE documents_fts MATCH ? AND d.namespace IN (${nsPlaceholders})
          ORDER BY rank
          LIMIT 50
        `;
        const ftsRows = this.db.prepare(ftsSql).all(ftsQuery, ...namespaces);
        // SQLite bm25() returns negative numbers where more negative = better match.
        for (const r of ftsRows) {
          const raw = Math.abs(Number(r.rank));
          const normalized = raw / (raw + 1);
          ftsScores.set(Number(r.rowid), normalized);
        }
      } catch {
        // Malformed FTS syntax falls back cleanly to pure vector scoring.
      }
    }

    const hits = [];
    for (const row of candidates) {
      const vec = blobToVector(row.embedding);
      const vectorScore = Math.max(0, dotProduct(queryVector, vec));
      if (vectorScore < minVectorScore) continue;

      const textScore = ftsScores.get(Number(row.rowid)) ?? 0;
      let combined = vectorWeight * vectorScore + textWeight * textScore;
      // Preserve pure vector recall even when FTS has no lexical overlap.
      if (textScore === 0) combined = Math.max(combined, vectorScore * 0.92);

      if (timeDecayHalfLifeDays > 0 && row.namespace !== 'canon') {
        const ageDays = Math.max(0, (nowMs - Number(row.created_at)) / 86_400_000);
        const decay = Math.pow(0.5, ageDays / timeDecayHalfLifeDays);
        combined *= 0.7 + 0.3 * decay;
      }

      if (combined < minScore) continue;

      hits.push({
        id: row.id,
        namespace: row.namespace,
        doc_type: row.doc_type,
        title: row.title,
        content: row.content,
        metadata: JSON.parse(row.metadata_json),
        score: Number(combined.toFixed(4)),
        vectorScore: Number(vectorScore.toFixed(4)),
        textScore: Number(textScore.toFixed(4)),
      });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, topK);
  }
}
