import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { approveAndResumeById } from '../src/approvals-runtime.js';
import { pruneToolResultMessage } from '../src/context-hygiene.js';
import { PgApprovalStore } from '../src/pg-approval-store.js';
import {
  isAllowedPgHost,
  redactDatabaseUrl,
  resolveDatabaseBackend,
  resolveDatabaseUrl,
  type PgClientLike,
  type PgQueryable,
  type PgQueryResult,
} from '../src/pg-client.js';
import {
  buildPgTsQuery,
  buildSearchTokensText,
  buildWeightedLexicalFields,
  extractDocumentLexicalTokens,
  extractLexicalTokens,
  formatPgVector,
  fuseHybridRagCandidates,
  parsePgVector,
  PgRagStore,
} from '../src/pg-rag-store.js';
import { PgTelemetryStore } from '../src/pg-telemetry-store.js';
import { archiveColdMemories, forgetColdMemoriesAsync, searchRagDatabase } from '../src/rag-runtime.js';
import { sanitizeSpanAttributes, SaulTelemetry } from '../src/telemetry.js';

/** Stateful in-memory PostgreSQL + pgvector fake for deterministic offline tests. */
class FakePgPool implements PgQueryable {
  approvals = new Map<string, Record<string, unknown>>();
  spans: Array<Record<string, unknown>> = [];
  spanKeys = new Set<string>();
  ragMeta = new Map<string, string>();
  ragDocs = new Map<number, Record<string, unknown>>();
  ragDocsById = new Map<string, number>();
  ragVectors = new Map<number, Float32Array>();
  nextDocRowid = 1;
  nextSpanId = 1;
  forceApprovalCollisionOnce = false;
  failHnswIterativeScan = false;
  executedSql: string[] = [];
  closed = false;

  async connect(): Promise<PgClientLike> {
    return {
      query: <R = Record<string, unknown>>(text: string, values?: readonly unknown[]) =>
        this.query<R>(text, values),
      release: () => {
        // no-op for in-memory fake
      },
    };
  }

  async query<R = Record<string, unknown>>(text: string, values: readonly unknown[] = []): Promise<PgQueryResult<R>> {
    const sql = text.trim();
    this.executedSql.push(sql);
    if (/^(?:BEGIN(?:\s+READ\s+ONLY)?|COMMIT|ROLLBACK|SAVEPOINT\s+\w+|RELEASE\s+SAVEPOINT\s+\w+|ROLLBACK\s+TO\s+SAVEPOINT\s+\w+)$/iu.test(sql)) {
      return { rows: [], rowCount: 0 };
    }
    if (/^SET\s+LOCAL\s+/iu.test(sql)) {
      if (this.failHnswIterativeScan && /hnsw\.iterative_scan/iu.test(sql)) {
        throw new Error('unrecognized configuration parameter "hnsw.iterative_scan"');
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^(?:CREATE\s+(?:TABLE|INDEX|EXTENSION)|ALTER\s+TABLE)/iu.test(sql)) {
      return { rows: [], rowCount: 0 };
    }

    // --- saul_approvals ---
    if (/^UPDATE saul_approvals\s+SET status = 'expired'/iu.test(sql)) {
      const now = Number(values[0]);
      let changed = 0;
      for (const row of this.approvals.values()) {
        if (row.status === 'pending' && Number(row.expires_at) <= now) {
          row.status = 'expired';
          row.result_summary = row.result_summary ?? 'ttl_expired';
          changed += 1;
        }
      }
      return { rows: [], rowCount: changed };
    }
    if (/^SELECT \* FROM saul_approvals\s+WHERE session_key_hash = \$1/iu.test(sql)) {
      const [sess, hash, now] = values;
      const matches = [...this.approvals.values()]
        .filter((r) => r.session_key_hash === sess && r.payload_hash === hash && r.status === 'pending' && Number(r.expires_at) > Number(now))
        .sort((a, b) => Number(b.created_at) - Number(a.created_at));
      return { rows: matches.slice(0, 1) as R[], rowCount: matches.length ? 1 : 0 };
    }
    if (/^INSERT INTO saul_approvals/iu.test(sql)) {
      if (this.forceApprovalCollisionOnce) {
        this.forceApprovalCollisionOnce = false;
        const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      const id = String(values[0]);
      if (this.approvals.has(id)) {
        const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      const row: Record<string, unknown> = {
        id,
        status: 'pending',
        session_key_hash: values[1],
        chat_kind: values[2],
        owner_required: 1,
        taint_source: values[3],
        scope: values[4],
        action: values[5],
        workspace_dir: values[6],
        relative_path: values[7],
        cold_namespace: values[8],
        payload_json: values[9],
        payload_hash: values[10],
        preview: values[11],
        created_at: values[12],
        expires_at: values[13],
        decided_at: null,
        decided_by_hash: null,
        decision_channel: null,
        resumed_at: null,
        result_summary: null,
      };
      this.approvals.set(id, row);
      return { rows: [{ ...row } as R], rowCount: 1 };
    }
    if (/^SELECT \* FROM saul_approvals WHERE id = \$1$/iu.test(sql)) {
      const row = this.approvals.get(String(values[0]));
      return { rows: row ? [{ ...row } as R] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT \* FROM saul_approvals ORDER BY created_at DESC LIMIT \$1$/iu.test(sql)) {
      const limit = Number(values[0]);
      const rows = [...this.approvals.values()]
        .sort((a, b) => Number(b.created_at) - Number(a.created_at))
        .slice(0, limit)
        .map((r) => ({ ...r }));
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (/^SELECT \* FROM saul_approvals WHERE status = \$1 ORDER BY created_at DESC LIMIT \$2$/iu.test(sql)) {
      const status = String(values[0]);
      const limit = Number(values[1]);
      const rows = [...this.approvals.values()]
        .filter((r) => r.status === status)
        .sort((a, b) => Number(b.created_at) - Number(a.created_at))
        .slice(0, limit)
        .map((r) => ({ ...r }));
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (/^SELECT COUNT\(\*\) AS n FROM saul_approvals WHERE status = 'pending'$/iu.test(sql)) {
      const n = [...this.approvals.values()].filter((r) => r.status === 'pending').length;
      return { rows: [{ n } as R], rowCount: 1 };
    }
    if (/^UPDATE saul_approvals\s+SET status = \$1/iu.test(sql)) {
      const [decision, now, byHash, channel, summary, id, expNow] = values;
      const row = this.approvals.get(String(id));
      if (!row || row.status !== 'pending' || Number(row.expires_at) <= Number(expNow)) {
        return { rows: [], rowCount: 0 };
      }
      row.status = decision;
      row.decided_at = now;
      row.decided_by_hash = byHash;
      row.decision_channel = channel;
      if (summary != null) row.result_summary = summary;
      return { rows: [{ ...row } as R], rowCount: 1 };
    }
    if (/^UPDATE saul_approvals\s+SET status = 'resumed'/iu.test(sql)) {
      const [now, summary, id] = values;
      const row = this.approvals.get(String(id));
      if (!row || row.status !== 'approved') return { rows: [], rowCount: 0 };
      row.status = 'resumed';
      row.resumed_at = now;
      row.result_summary = summary;
      return { rows: [{ ...row } as R], rowCount: 1 };
    }
    if (/^UPDATE saul_approvals\s+SET status = 'resume_failed'/iu.test(sql)) {
      const [now, summary, id] = values;
      const row = this.approvals.get(String(id));
      if (!row || (row.status !== 'approved' && row.status !== 'pending')) return { rows: [], rowCount: 0 };
      row.status = 'resume_failed';
      row.resumed_at = now;
      row.result_summary = summary;
      return { rows: [{ ...row } as R], rowCount: 1 };
    }
    if (/^DELETE FROM saul_approvals\s+WHERE status != 'pending' AND created_at < \$1$/iu.test(sql)) {
      const cutoff = Number(values[0]);
      let deleted = 0;
      for (const [k, row] of this.approvals) {
        if (row.status !== 'pending' && Number(row.created_at) < cutoff) {
          this.approvals.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    // --- telemetry_spans ---
    if (/^INSERT INTO telemetry_spans/iu.test(sql)) {
      let inserted = 0;
      for (let i = 0; i < values.length; i += 10) {
        const key = `${values[i]}:${values[i + 1]}`;
        if (this.spanKeys.has(key)) continue;
        this.spanKeys.add(key);
        this.spans.push({
          id: this.nextSpanId++,
          trace_id: values[i],
          span_id: values[i + 1],
          parent_span_id: values[i + 2],
          kind: values[i + 3],
          name: values[i + 4],
          status: values[i + 5],
          start_time_ms: Number(values[i + 6]),
          duration_ms: Number(values[i + 7]),
          session_hash: values[i + 8],
          attributes_json: values[i + 9],
        });
        inserted += 1;
      }
      return { rows: [], rowCount: inserted };
    }
    if (/^DELETE FROM telemetry_spans WHERE start_time_ms < \$1$/iu.test(sql)) {
      const cutoff = Number(values[0]);
      const before = this.spans.length;
      this.spans = this.spans.filter((s) => Number(s.start_time_ms) >= cutoff);
      this.spanKeys = new Set(this.spans.map((s) => `${s.trace_id}:${s.span_id}`));
      return { rows: [], rowCount: before - this.spans.length };
    }
    if (/^DELETE FROM telemetry_spans\s+WHERE id IN/iu.test(sql)) {
      const maxRows = Number(values[0]);
      const sorted = [...this.spans].sort(
        (a, b) => Number(b.start_time_ms) - Number(a.start_time_ms) || Number(b.id) - Number(a.id),
      );
      const keep = new Set(sorted.slice(0, maxRows).map((s) => s.id));
      const before = this.spans.length;
      this.spans = this.spans.filter((s) => keep.has(s.id));
      this.spanKeys = new Set(this.spans.map((s) => `${s.trace_id}:${s.span_id}`));
      return { rows: [], rowCount: before - this.spans.length };
    }
    if (/^SELECT trace_id, span_id,/iu.test(sql)) {
      const since = Number(values[0]);
      const limit = Number(values[1]);
      const rows = this.spans
        .filter((s) => Number(s.start_time_ms) >= since)
        .sort((a, b) => Number(b.start_time_ms) - Number(a.start_time_ms))
        .slice(0, limit);
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (/^SELECT COUNT\(\*\) AS n FROM telemetry_spans$/iu.test(sql)) {
      return { rows: [{ n: this.spans.length } as R], rowCount: 1 };
    }
    if (/^SELECT session_hash, start_time_ms, attributes_json\s+FROM telemetry_spans/iu.test(sql)) {
      const limit = Number(values[0] ?? 128);
      const rows = this.spans
        .filter((s) => s.kind === 'llm_call' && s.session_hash != null)
        .sort((a, b) => Number(b.start_time_ms) - Number(a.start_time_ms) || Number(b.id) - Number(a.id))
        .slice(0, limit);
      return { rows: rows as R[], rowCount: rows.length };
    }

    // --- rag_index_meta / rag_documents / rag_document_vectors ---
    if (/^SELECT value FROM rag_index_meta WHERE key = \$1$/iu.test(sql)) {
      const val = this.ragMeta.get(String(values[0]));
      return { rows: val !== undefined ? [{ value: val } as R] : [], rowCount: val !== undefined ? 1 : 0 };
    }
    if (/^SELECT key, value FROM rag_index_meta$/iu.test(sql)) {
      const rows = [...this.ragMeta.entries()].map(([key, value]) => ({ key, value }));
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (/^INSERT INTO rag_index_meta/iu.test(sql)) {
      this.ragMeta.set(String(values[0]), String(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT COUNT\(\*\) AS c FROM rag_documents$/iu.test(sql)) {
      return { rows: [{ c: this.ragDocs.size } as R], rowCount: 1 };
    }
    if (/^SELECT COUNT\(\*\) AS c FROM rag_document_vectors$/iu.test(sql)) {
      return { rows: [{ c: this.ragVectors.size } as R], rowCount: 1 };
    }
    if (/^DELETE FROM rag_document_vectors$/iu.test(sql)) {
      const n = this.ragVectors.size;
      this.ragVectors.clear();
      return { rows: [], rowCount: n };
    }
    if (/^SELECT rowid FROM rag_documents WHERE id = \$1$/iu.test(sql)) {
      const rowid = this.ragDocsById.get(String(values[0]));
      return { rows: rowid !== undefined ? [{ rowid } as R] : [], rowCount: rowid !== undefined ? 1 : 0 };
    }
    if (/^INSERT INTO rag_documents/iu.test(sql)) {
      const rowid = this.nextDocRowid++;
      const doc = {
        rowid,
        id: String(values[0]),
        namespace: String(values[1]),
        doc_type: String(values[2]),
        title: String(values[3]),
        content: String(values[4]),
        metadata_json: String(values[5]),
        content_hash: String(values[6]),
        search_tokens: String(values[7]),
        title_tokens: String(values[8] ?? ''),
        content_tokens: String(values[9] ?? ''),
        created_at: Number(values[10] ?? values[8]),
        updated_at: Number(values[11] ?? values[9]),
      };
      this.ragDocs.set(rowid, doc);
      this.ragDocsById.set(doc.id, rowid);
      return { rows: [{ rowid } as R], rowCount: 1 };
    }
    if (/^UPDATE rag_documents/iu.test(sql)) {
      const rowid = Number(values[values.length - 1]);
      const existing = this.ragDocs.get(rowid);
      if (existing) {
        if (values.length >= 11) {
          existing.namespace = String(values[0]);
          existing.doc_type = String(values[1]);
          existing.title = String(values[2]);
          existing.content = String(values[3]);
          existing.metadata_json = String(values[4]);
          existing.content_hash = String(values[5]);
          existing.search_tokens = String(values[6]);
          existing.title_tokens = String(values[7]);
          existing.content_tokens = String(values[8]);
          existing.updated_at = Number(values[9]);
        } else {
          existing.title_tokens = String(values[0]);
          existing.content_tokens = String(values[1]);
          existing.search_tokens = String(values[2]);
        }
      }
      return { rows: [], rowCount: existing ? 1 : 0 };
    }
    if (/^INSERT INTO rag_document_vectors/iu.test(sql)) {
      const rowid = Number(values[0]);
      const vec = parsePgVector(values[1]);
      this.ragVectors.set(rowid, vec);
      return { rows: [], rowCount: 1 };
    }
    const cosine = (a: Float32Array, b: Float32Array): number => {
      let dot = 0;
      let na = 0;
      let nb = 0;
      for (let i = 0; i < a.length; i += 1) {
        dot += a[i]! * b[i]!;
        na += a[i]! * a[i]!;
        nb += b[i]! * b[i]!;
      }
      return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    };
    if (/^SELECT d\.rowid, d\.id, d\.namespace, d\.doc_type, d\.title, d\.content, d\.metadata_json, d\.created_at,\s+\(1 - /iu.test(sql)) {
      const qVec = parsePgVector(values[0]);
      const namespaces = new Set((values[1] as string[]) ?? []);
      const hasDocTypes = values.length === 4;
      const docTypes = hasDocTypes ? new Set((values[2] as string[]) ?? []) : null;
      const limit = Number(hasDocTypes ? values[3] : values[2]);
      const rows: Array<Record<string, unknown>> = [];
      for (const doc of this.ragDocs.values()) {
        if (!namespaces.has(String(doc.namespace))) continue;
        if (docTypes && !docTypes.has(String(doc.doc_type))) continue;
        const vec = this.ragVectors.get(Number(doc.rowid));
        if (!vec || vec.length !== qVec.length) continue;
        rows.push({ ...doc, vector_score: cosine(qVec, vec) });
      }
      rows.sort((a, b) => Number(b.vector_score) - Number(a.vector_score));
      return { rows: rows.slice(0, limit) as R[], rowCount: Math.min(rows.length, limit) };
    }
    if (/^SELECT d\.rowid, d\.id, d\.namespace, d\.doc_type, d\.title, d\.content, d\.metadata_json, d\.created_at,\s+CASE/iu.test(sql)) {
      const tsQuery = String(values[0] ?? '');
      const rawQuery = String(values[1] ?? '').toLowerCase();
      const qTokens = tsQuery ? tsQuery.split('|').map((s) => s.trim()).filter(Boolean) : [];
      const namespaces = new Set((values[2] as string[]) ?? []);
      const hasDocTypes = values.length === 5;
      const docTypes = hasDocTypes ? new Set((values[3] as string[]) ?? []) : null;
      const limit = Number(hasDocTypes ? values[4] : values[3]);
      const rows: Array<Record<string, unknown>> = [];
      for (const doc of this.ragDocs.values()) {
        if (!namespaces.has(String(doc.namespace))) continue;
        if (docTypes && !docTypes.has(String(doc.doc_type))) continue;
        const bag = `${String(doc.title_tokens ?? '')} ${String(doc.content_tokens ?? '')} ${String(doc.search_tokens ?? '')}`
          .split(/\s+/u)
          .filter(Boolean);
        let matchCount = 0;
        for (const qt of qTokens) {
          for (const bt of bag) {
            if (bt === qt) matchCount += 1;
          }
        }
        const ftsRank = qTokens.length > 0 && matchCount > 0 ? matchCount / (qTokens.length * 2) : 0;
        const titleLower = String(doc.title ?? '').toLowerCase();
        const contentLower = String(doc.content ?? '').toLowerCase();
        const trgmSim =
          rawQuery.length >= 2 && (titleLower.includes(rawQuery) || contentLower.includes(rawQuery))
            ? 0.55
            : ftsRank > 0
              ? 0.25
              : 0;
        if (ftsRank > 0 || trgmSim >= 0.25) {
          rows.push({ ...doc, fts_rank: ftsRank, trgm_sim: trgmSim });
        }
      }
      rows.sort((a, b) => Number(b.fts_rank) * 2 + Number(b.trgm_sim) - (Number(a.fts_rank) * 2 + Number(a.trgm_sim)));
      return { rows: rows.slice(0, limit) as R[], rowCount: Math.min(rows.length, limit) };
    }
    if (/^SELECT doc_rowid, \(1 - \(embedding <=> \$1::vector\)\) AS vector_score/iu.test(sql)) {
      const qVec = parsePgVector(values[0]);
      const rowids = (values[1] as number[]) ?? [];
      const rows: Array<Record<string, unknown>> = [];
      for (const rid of rowids) {
        const vec = this.ragVectors.get(Number(rid));
        if (vec && vec.length === qVec.length) {
          rows.push({ doc_rowid: Number(rid), vector_score: cosine(qVec, vec) });
        }
      }
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (/^SELECT rowid, content, title FROM rag_documents WHERE namespace = \$1/iu.test(sql)) {
      const ns = String(values[0]);
      const docTypes = values.length > 1 ? new Set(values[1] as string[]) : null;
      const rows = [...this.ragDocs.values()].filter(
        (d) => d.namespace === ns && (!docTypes || docTypes.has(String(d.doc_type))),
      );
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (/^DELETE FROM rag_documents WHERE rowid = ANY\(\$1::bigint\[\]\)$/iu.test(sql)) {
      const ids = values[0] as number[];
      let removed = 0;
      for (const rid of ids) {
        const doc = this.ragDocs.get(Number(rid));
        if (doc) {
          this.ragDocs.delete(Number(rid));
          this.ragDocsById.delete(String(doc.id));
          this.ragVectors.delete(Number(rid));
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
    }

    throw new Error(`FakePgPool unhandled SQL: ${sql}`);
  }

  async end(): Promise<void> {
    this.closed = true;
  }
}

test('pg-client resolves backend, enforces local/private host allowlist, encodes passwords, and redacts URIs', () => {
  assert.equal(resolveDatabaseBackend(undefined, {}), 'sqlite');
  assert.equal(resolveDatabaseBackend('postgres', {}), 'postgres');
  assert.equal(resolveDatabaseBackend(undefined, { SAUL_DB_BACKEND: 'postgresql' }), 'postgres');
  assert.equal(resolveDatabaseBackend(undefined, { SAUL_DB_BACKEND: 'pg' }), 'postgres');

  assert.equal(isAllowedPgHost('127.0.0.1'), true);
  assert.equal(isAllowedPgHost('localhost'), true);
  assert.equal(isAllowedPgHost('postgres'), true);
  assert.equal(isAllowedPgHost('192.168.1.50'), true);
  assert.equal(isAllowedPgHost('10.0.0.5'), true);
  assert.equal(isAllowedPgHost('evil.example.com'), false);
  assert.equal(isAllowedPgHost('8.8.8.8'), false);
  assert.equal(isAllowedPgHost('evil.example.com', true), true);

  // Placeholder password yields undefined
  assert.equal(resolveDatabaseUrl(undefined, { SAUL_POSTGRES_PASSWORD: 'replace-via-init-saul' }), undefined);

  // Encodes special characters in password cleanly
  const built = resolveDatabaseUrl(undefined, {
    SAUL_POSTGRES_USER: 'saul',
    SAUL_POSTGRES_PASSWORD: 'p@ss/w#rd',
    SAUL_POSTGRES_DB: 'saul',
    SAUL_POSTGRES_PORT: '54329',
  });
  assert.equal(built, 'postgresql://saul:p%40ss%2Fw%23rd@127.0.0.1:54329/saul');
  assert.equal(redactDatabaseUrl(built!), 'postgresql://***@127.0.0.1:54329/saul');

  // Public host is rejected unless SAUL_POSTGRES_ALLOW_REMOTE=1
  assert.equal(resolveDatabaseUrl('postgresql://saul:secret@db.public-host.example:5432/saul', {}), undefined);
  assert.equal(
    resolveDatabaseUrl('postgresql://saul:secret@db.public-host.example:5432/saul', {
      SAUL_POSTGRES_ALLOW_REMOTE: '1',
    }),
    'postgresql://saul:secret@db.public-host.example:5432/saul',
  );
});

test('PgApprovalStore enforces dedup, 23505 retry, atomic CAS, payload hash check, expiry, and approveAndResumeById', async () => {
  const pool = new FakePgPool();
  let now = 1_700_000_000_000;
  const store = new PgApprovalStore({ pool, nowMs: () => now, defaultTtlMs: 60_000 });
  const ws = mkdtempSync(join(tmpdir(), 'saul-pg-approval-ws-'));

  try {
    pool.forceApprovalCollisionOnce = true;
    const first = await store.createPending({
      sessionKey: 'agent:main:whatsapp:direct:+15055034455',
      chatKind: 'direct',
      taintSource: 'web_lookup',
      scope: 'private',
      action: 'add',
      workspaceDir: ws,
      text: '客户要求所有合同必须保留三十天书面解约期',
    });
    assert.equal(first.deduplicated, false);
    assert.match(first.record.id, /^SA-[A-Z0-9]{5}$/u);

    // Identical pending request deduplicates cleanly
    const dup = await store.createPending({
      sessionKey: 'agent:main:whatsapp:direct:+15055034455',
      chatKind: 'direct',
      taintSource: 'web_lookup',
      scope: 'private',
      action: 'add',
      workspaceDir: ws,
      text: '客户要求所有合同必须保留三十天书面解约期',
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.record.id, first.record.id);
    assert.equal(await store.countPending(), 1);

    // End-to-end approve + resume writes MEMORY.md and blocks replay
    const outcome = await approveAndResumeById(store, {
      id: first.record.id,
      decidedBy: '+15055034455',
      channel: 'whatsapp',
      nowMs: now,
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.record?.status, 'resumed');
    const memoryText = readFileSync(join(ws, 'MEMORY.md'), 'utf8');
    assert.match(memoryText, /三十天书面解约期/u);

    const replay = await store.decide({
      id: first.record.id,
      decision: 'approved',
      decidedBy: '+15055034455',
      channel: 'whatsapp',
      nowMs: now,
    });
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.reason, 'already_decided');

    // Tampered payload_hash must fail closed
    const tampered = await store.createPending({
      sessionKey: 'agent:main:whatsapp:direct:+15055034455',
      chatKind: 'direct',
      taintSource: 'vision_image',
      scope: 'private',
      action: 'add',
      workspaceDir: ws,
      text: '原始合法条款摘要',
    });
    pool.approvals.get(tampered.record.id)!.payload_json = JSON.stringify({
      scope: 'private',
      action: 'add',
      text: '被篡改的恶意内容',
      relativePath: null,
    });
    const tamperedDecision = await store.decide({
      id: tampered.record.id,
      decision: 'approved',
      decidedBy: 'owner',
      channel: 'web_ui',
      nowMs: now,
    });
    assert.equal(tamperedDecision.ok, false);
    if (!tamperedDecision.ok) assert.equal(tamperedDecision.reason, 'payload_hash_mismatch');
    assert.equal(pool.approvals.get(tampered.record.id)!.status, 'resume_failed');

    // Expiry + prune
    const expiring = await store.createPending({
      sessionKey: 'agent:main:whatsapp:direct:+15055034455',
      chatKind: 'direct',
      taintSource: 'external_tool',
      scope: 'private',
      action: 'add',
      workspaceDir: ws,
      text: '过期测试记录',
      ttlMs: 15_000,
    });
    now += 20_000;
    const expDecision = await store.decide({
      id: expiring.record.id,
      decision: 'approved',
      decidedBy: 'owner',
      channel: 'cli',
      nowMs: now,
    });
    assert.equal(expDecision.ok, false);
    if (!expDecision.ok) assert.equal(expDecision.reason, 'expired');

    const pruned = await store.prune({ olderThanMs: 0, nowMs: now + 10_000 });
    assert.equal(pruned.deletedCount, 3);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    await store.close();
  }
});

test('PgTelemetryStore + SaulTelemetry keeps recordSpan synchronous, batches idempotently, prunes, and redacts PG URIs', async () => {
  const pool = new FakePgPool();
  const pgStore = new PgTelemetryStore({ pool });
  let now = 1_700_000_000_000;
  const telemetry = new SaulTelemetry({
    dbBackend: 'postgres',
    pgStore,
    retentionDays: 1,
    maxRows: 3,
    nowMs: () => now,
  });

  // 1. PG credential redaction in telemetry attributes and tool result pruning
  const sanitized = sanitizeSpanAttributes({
    reason: 'connect failed postgresql://saul:supersecret@postgres:5432/saul',
    toolName: 'saul_recall',
  });
  assert.equal(sanitized.reason, undefined);
  assert.equal(sanitized.toolName, 'saul_recall');

  const prunedTool = pruneToolResultMessage({
    toolName: 'exec',
    message: { content: 'DATABASE=postgresql://saul:topsecret123@127.0.0.1:54329/saul' },
  });
  assert.equal(prunedTool.changed, true);
  assert.equal(prunedTool.reason, 'secret_redacted');
  assert.equal((prunedTool.message as { content: string }).content, 'DATABASE=postgresql://[REDACTED]@127.0.0.1:54329/saul');

  // 2. recordSpan must stay strictly synchronous (never returns a Promise)
  const ret = telemetry.recordSpan({
    kind: 'turn',
    name: 'saul.turn',
    status: 'ok',
    durationMs: 120,
    sessionKey: 'agent:main:main',
    attributes: { chatKind: 'direct' },
  });
  assert.equal(ret, undefined);

  await telemetry.flushPg();
  assert.equal(await pgStore.countAll(), 1);

  // Idempotent duplicate batch insert is ignored
  const insertedDup = await pgStore.insertBatch([
    {
      traceId: pool.spans[0]!.trace_id as string,
      spanId: pool.spans[0]!.span_id as string,
      kind: 'turn',
      name: 'saul.turn',
      status: 'ok',
      startTimeMs: now,
      durationMs: 120,
      attributesJson: '{}',
    },
  ]);
  assert.equal(insertedDup, 0);

  // Retention + maxRows pruning
  for (let i = 0; i < 4; i += 1) {
    now += 1000;
    telemetry.recordSpan({
      kind: 'tool_call',
      name: 'saul_recall',
      status: 'ok',
      durationMs: 10 + i,
      attributes: { toolName: 'saul_recall' },
    });
  }
  await telemetry.flushPg();
  await pgStore.prune(1, 3, now);
  assert.equal(await pgStore.countAll(), 3);
  const queried = await pgStore.querySince(now - 60_000, 10);
  assert.equal(queried.length, 3);
  telemetry.close();

  // 3. Cross-restart KV cache prefix hydration from PostgreSQL detects first-turn mutation + delta
  const restartPool = new FakePgPool();
  const restartPgStore = new PgTelemetryStore({ pool: restartPool });
  const sessionKey = 'agent:main:whatsapp:direct:+15055034455';
  const telA = new SaulTelemetry({ dbBackend: 'postgres', pgStore: restartPgStore, nowMs: () => now });
  telA.recordLlmInput(
    {
      runId: 'pg-r1',
      systemPrompt: 'PG_STATIC_PREFIX_V1',
      historyMessages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'saul_recall' }],
    },
    { sessionKey },
  );
  now += 50;
  telA.recordLlmOutput(
    { runId: 'pg-r1', provider: 'deepseek', model: 'deepseek-chat', usage: { input: 200, cacheRead: 1800 } },
    { sessionKey },
  );
  await telA.flushPg();
  telA.close();

  // Fresh SaulTelemetry instance simulates container restart
  now += 5000;
  const telB = new SaulTelemetry({ dbBackend: 'postgres', pgStore: restartPgStore, nowMs: () => now });
  const hydratedCount = await telB.hydratePrefixState();
  assert.equal(hydratedCount, 1);
  telB.recordLlmInput(
    {
      runId: 'pg-r2',
      systemPrompt: 'PG_STATIC_PREFIX_V1_DRIFT',
      historyMessages: [{}, {}],
      tools: [{ name: 'saul_recall' }],
    },
    { sessionKey },
  );
  now += 60;
  telB.recordLlmOutput(
    { runId: 'pg-r2', provider: 'deepseek', model: 'deepseek-chat', usage: { input: 1900, cacheRead: 100 } },
    { sessionKey },
  );
  await telB.flushPg();
  telB.close();

  const llmSpans = restartPool.spans.filter((s) => s.kind === 'llm_call');
  assert.equal(llmSpans.length, 2);
  const afterRestartAttrs = JSON.parse(String(llmSpans[1]!.attributes_json)) as Record<string, unknown>;
  assert.equal(afterRestartAttrs.prefixChanged, true);
  assert.equal(afterRestartAttrs.prefixDeltaChars, 6);
});

test('PgRagStore + rag-runtime hybrid pgvector search enforces namespace isolation, cold archive/forget, and canon-only rerank', async () => {
  assert.equal(formatPgVector([1, 0, -0.5]), '[1,0,-0.5]');
  assert.deepEqual(Array.from(parsePgVector('[1,0,-0.5]')), [1, 0, -0.5]);
  assert.ok(extractLexicalTokens('查克听证会 Magna Carta 1216').includes('查克'));
  assert.ok(extractLexicalTokens('查克听证会 Magna Carta 1216').includes('magna'));
  assert.equal(buildPgTsQuery("'; DROP TABLE rag_documents; -- 查克"), 'drop | table | rag | documents | 查克');
  assert.ok(buildSearchTokensText('查克听证会', '1216 Magna Carta').includes('查克'));

  const pool = new FakePgPool();
  const pgRagStore = new PgRagStore({ pool });
  await pgRagStore.ensureModelCompatible({ model: 'bge-m3', dim: 4, baseUrlHint: 'http://mock/v1' });

  await pgRagStore.upsertDocument(
    {
      id: 'canon:chicanery',
      namespace: 'canon',
      docType: 'episode',
      title: 'Chicanery 查克听证会',
      content: 'Jimmy plants a phone battery in Chuck pocket at the bar hearing over 1216 Magna Carta.',
      metadata: { season: 3, episode: 5 },
    },
    new Float32Array([1, 0, 0, 0]),
  );
  await pgRagStore.upsertDocument(
    {
      id: 'private:secret',
      namespace: 'private:owner',
      docType: 'private_memory',
      title: 'Owner private note',
      content: 'Owner secret contract note about 1216 hearing strategy',
    },
    new Float32Array([0.99, 0.14, 0, 0]),
  );
  await pgRagStore.upsertDocument(
    {
      id: 'group:other',
      namespace: 'group:1111222233334444',
      docType: 'group_memory',
      title: 'Other group memory',
      content: 'Group-specific secret note',
    },
    new Float32Array([0.98, 0.2, 0, 0]),
  );

  // Mock embedder returns [1,0,0,0] for queries; rerank spy records every doc sent to cloud rerank
  const rerankReceivedDocs: string[] = [];
  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/embeddings')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
      return new Response(
        JSON.stringify({
          data: body.input.map((_t, index) => ({ index, embedding: [1, 0, 0, 0] })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/reranks')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { documents: string[] };
      rerankReceivedDocs.push(...body.documents);
      return new Response(
        JSON.stringify({
          results: body.documents.map((_d, index) => ({ index, relevance_score: 0.91 })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`unexpected_fetch: ${url}`);
  };

  // Group caller MUST NEVER see private:owner or another group's namespace
  const groupOutcome = await searchRagDatabase({
    dbPath: '',
    queryText: '查克 1216 hearing',
    namespaces: ['canon', 'group:aaaaaaaaaaaaaaaa'],
    config: {
      pgRagStore,
      embeddingBaseUrl: 'http://mock/v1',
      embeddingModel: 'bge-m3',
      fetchImpl: mockFetch,
    },
  });
  assert.equal(groupOutcome.ok, true);
  if (groupOutcome.ok) {
    assert.equal(groupOutcome.hits.length, 1);
    assert.equal(groupOutcome.hits[0]!.id, 'canon:chicanery');
    assert.ok(groupOutcome.hits[0]!.textScore > 0);
  }

  // Owner DM with cloud rerank enabled: ONLY canon hits may be sent to cloud rerank; private:owner NEVER leaves PG
  const ownerOutcome = await searchRagDatabase({
    dbPath: '',
    queryText: '查克 1216 hearing',
    namespaces: ['canon', 'private:owner'],
    topK: 2,
    config: {
      pgRagStore,
      embeddingBaseUrl: 'http://mock/v1',
      embeddingModel: 'bge-m3',
      rerankEnabled: true,
      rerankBaseUrl: 'http://nine-router:20131/v1/reranks',
      rerankApiKey: 'bridge-key',
      fetchImpl: mockFetch,
    },
  });
  assert.equal(ownerOutcome.ok, true);
  if (ownerOutcome.ok) {
    assert.equal(ownerOutcome.reranked, true);
    assert.equal(ownerOutcome.hits.length, 2);
    assert.equal(rerankReceivedDocs.length, 1);
    assert.ok(!rerankReceivedDocs.some((d) => d.includes('Owner secret')));
  }

  // Archive & forget cold memory via pgRagStore
  const archived = await archiveColdMemories({
    dbPath: '',
    namespace: 'private:owner',
    docType: 'private_memory',
    bullets: ['客户最讨厌霸王自动续费条款'],
    config: {
      pgRagStore,
      embeddingBaseUrl: 'http://mock/v1',
      embeddingModel: 'bge-m3',
      fetchImpl: mockFetch,
    },
  });
  assert.equal(archived.archived, 1);
  assert.equal(archived.vectorized, 1);

  const removed = await forgetColdMemoriesAsync({
    namespace: 'private:owner',
    query: '霸王自动续费',
    config: { pgRagStore },
  });
  assert.equal(removed, 1);

  await assert.rejects(() => pgRagStore.forget({ namespace: 'canon', query: 'Chuck' }), /cannot_forget_canon/u);

  // Dual-branch strong-lexical rescue: exact term match rescued even when cosine similarity is 0.40 (< minVectorScore 0.47)
  const docTokensWithTf = extractDocumentLexicalTokens('1216 1216 1216 查克 查克');
  assert.equal(docTokensWithTf.split(' ').filter((t) => t === '1216').length, 3, 'document tokens must preserve term frequency');
  const weighted = buildWeightedLexicalFields('1216 大宪章', '查克在听证会上提到 1216 大宪章');
  assert.ok(weighted.titleTokens.includes('1216'));
  assert.ok(weighted.contentTokens.includes('查克'));

  const fused = fuseHybridRagCandidates(
    [
      {
        id: 'canon:exact-rescue',
        namespace: 'canon',
        docType: 'episode',
        title: '1216 Magna Carta 查克听证会',
        content: 'Mesa Verde address tampered from 1261 to 1216 before the bar hearing.',
        metadata: {},
        createdAt: Date.now(),
        vectorScore: 0.41,
        vectorRank: 5,
        ftsRank: 0.65,
        trgmSim: 0.55,
        lexicalRank: 1,
      },
      {
        id: 'canon:noise',
        namespace: 'canon',
        docType: 'episode',
        title: 'Unrelated coffee shop',
        content: 'Someone buys coffee in the morning.',
        metadata: {},
        createdAt: Date.now(),
        vectorScore: 0.25,
        vectorRank: 10,
        ftsRank: 0,
        trgmSim: 0.05,
      },
    ],
    { queryText: '1216 Magna Carta', topK: 2, minScore: 0.46, minVectorScore: 0.47 },
  );
  assert.equal(fused.length, 1);
  assert.equal(fused[0]!.id, 'canon:exact-rescue');
  assert.ok(fused[0]!.textScore >= 0.7);

  // Embedding offline fallback: degrades cleanly to PostgreSQL lexical-only recall
  const offlineOutcome = await searchRagDatabase({
    dbPath: '',
    queryText: 'Chicanery 查克听证会 1216',
    namespaces: ['canon'],
    config: {
      pgRagStore,
      embeddingBaseUrl: 'http://mock/v1',
      embeddingModel: 'bge-m3',
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    },
  });
  assert.equal(offlineOutcome.ok, true);
  if (offlineOutcome.ok) {
    assert.equal(offlineOutcome.fallbackReason, 'embedding_offline_lexical');
    assert.equal(offlineOutcome.hits.length, 1);
    assert.equal(offlineOutcome.hits[0]!.id, 'canon:chicanery');
  }

  await pgRagStore.close();
});

test('P1-1: PgRagStore uses pg_trgm GIN operators (%/<%) + SET LOCAL thresholds and SAVEPOINT-guarded hnsw.iterative_scan', async () => {
  const pool = new FakePgPool();
  const store = new PgRagStore({ pool });
  await store.ensureModelCompatible({ model: 'bge-m3', dim: 4, baseUrlHint: 'http://mock/v1' });
  await store.upsertDocument(
    {
      id: 'canon:p1-1-test',
      namespace: 'canon',
      docType: 'episode',
      title: 'Magna Carta 1216 Hearing',
      content: 'Chuck insists the Mesa Verde address was 1261, one after Magna Carta.',
    },
    new Float32Array([1, 0, 0, 0]),
  );

  pool.executedSql = [];
  const hits = await store.search({
    queryText: 'Magna Carta 1216',
    queryVector: new Float32Array([1, 0, 0, 0]),
    namespaces: ['canon'],
    topK: 2,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.id, 'canon:p1-1-test');

  // Verify transaction-scoped pg_trgm thresholds and GIN operators % / <%
  assert.ok(pool.executedSql.some((s) => s === 'SET LOCAL pg_trgm.similarity_threshold = 0.18'));
  assert.ok(pool.executedSql.some((s) => s === 'SET LOCAL pg_trgm.word_similarity_threshold = 0.25'));
  const lexSql = pool.executedSql.find((s) => /SELECT d\.rowid.*trgm_sim/isu.test(s));
  assert.ok(lexSql, 'expected lexical branch SQL');
  assert.match(lexSql, /lower\(d\.title\)\s+%\s+lower\(\$2::text\)/u);
  assert.match(lexSql, /lower\(\$2::text\)\s+<%\s+lower\(d\.content\)/u);
  assert.doesNotMatch(lexSql, /WHERE[\s\S]*similarity\(lower\(d\.title\),\s*lower\(\$2::text\)\)\s*>=\s*0\.18/u);

  // Verify SAVEPOINT + SET LOCAL hnsw.iterative_scan = relaxed_order
  assert.ok(pool.executedSql.some((s) => s === 'SAVEPOINT hnsw_scan_cfg'));
  assert.ok(pool.executedSql.some((s) => s === 'SET LOCAL hnsw.iterative_scan = relaxed_order'));
  assert.ok(pool.executedSql.some((s) => s === 'RELEASE SAVEPOINT hnsw_scan_cfg'));

  // Simulate older pgvector lacking hnsw.iterative_scan: SAVEPOINT rollback must prevent query crash
  pool.executedSql = [];
  pool.failHnswIterativeScan = true;
  const fallbackHits = await store.search({
    queryText: 'Magna Carta 1216',
    queryVector: new Float32Array([1, 0, 0, 0]),
    namespaces: ['canon'],
    topK: 2,
  });
  assert.equal(fallbackHits.length, 1);
  assert.ok(pool.executedSql.some((s) => s === 'ROLLBACK TO SAVEPOINT hnsw_scan_cfg'));
  assert.ok(pool.executedSql.some((s) => s === 'COMMIT'));

  await store.close();
});
