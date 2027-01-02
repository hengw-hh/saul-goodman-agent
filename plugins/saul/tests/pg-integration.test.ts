import assert from 'node:assert/strict';
import test from 'node:test';
import { createPgPool } from '../src/pg-client.js';
import { initPgApprovalSchema, PgApprovalStore } from '../src/pg-approval-store.js';
import { initPgRagSchema, PgRagStore } from '../src/pg-rag-store.js';
import { initPgTelemetrySchema, PgTelemetryStore } from '../src/pg-telemetry-store.js';

const PG_URL = (process.env.SAUL_PG_INTEGRATION_URL || process.env.DATABASE_URL || '').trim();
const SKIP_REASON = PG_URL
  ? false
  : 'Set SAUL_PG_INTEGRATION_URL or DATABASE_URL to run real PostgreSQL 17 + pgvector integration tests';

function makeNormalized1024Vector(axisWeights: ReadonlyArray<[number, number]>): Float32Array {
  const vec = new Float32Array(1024);
  for (const [idx, val] of axisWeights) {
    vec[idx] = val;
  }
  let norm = 0;
  for (let i = 0; i < vec.length; i += 1) norm += vec[i]! * vec[i]!;
  const inv = norm > 0 ? 1 / Math.sqrt(norm) : 1;
  for (let i = 0; i < vec.length; i += 1) vec[i] = vec[i]! * inv;
  return vec;
}

test('Real PG17 + pgvector: DDL, pg_trgm + tsvector + HNSW hybrid recall, small-namespace iterative_scan, approvals & telemetry', { skip: SKIP_REASON }, async () => {
  const pool = createPgPool(PG_URL, { max: 4, statementTimeoutMs: 15_000 });
  const runId = `it-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const smallNs = 'group:a1b2c3d4e5f60718';
  const createdDocIds: string[] = [];
  const createdApprovalIds: string[] = [];
  const createdTraceIds: string[] = [];

  try {
    // 1. Real DDL creation & extension/index verification
    await initPgRagSchema(pool);
    await initPgApprovalSchema(pool);
    await initPgTelemetrySchema(pool);

    const extRes = await pool.query<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname IN ('vector', 'pg_trgm') ORDER BY extname",
    );
    assert.deepEqual(
      extRes.rows.map((r) => r.extname),
      ['pg_trgm', 'vector'],
    );

    const idxRes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE tablename IN ('rag_documents', 'rag_document_vectors')
         AND indexname IN (
           'idx_rag_documents_weighted_tsv',
           'idx_rag_documents_title_trgm',
           'idx_rag_documents_content_trgm',
           'idx_rag_vectors_hnsw_1024'
         )`,
    );
    assert.equal(idxRes.rows.length, 4, 'expected weighted tsvector, pg_trgm GIN, and HNSW 1024 indexes');

    // 2. PgRagStore hybrid recall + large canon vs small namespace HNSW post-filtering
    const ragStore = new PgRagStore({ pool });
    await ragStore.ensureModelCompatible({ model: 'bge-m3', dim: 1024, baseUrlHint: 'http://pg-it/v1' });

    // Seed 160 canon docs tightly clustered near axis 0 to saturate default HNSW ef_search (~40)
    for (let i = 0; i < 160; i += 1) {
      const id = `canon:${runId}:bulk-${i}`;
      createdDocIds.push(id);
      const vec = makeNormalized1024Vector([
        [0, 0.99],
        [1 + (i % 20), 0.05 + (i % 7) * 0.01],
      ]);
      await ragStore.upsertDocument(
        {
          id,
          namespace: 'canon',
          docType: 'episode',
          title: `Bulk Canon Scene ${i}`,
          content: `Albuquerque courthouse docket entry number ${i} discussing general procedural motions.`,
          metadata: { runId, bulk: i },
        },
        vec,
      );
    }

    // Seed target canon doc with exact CJK + English terminology for pg_trgm + tsvector hybrid recall
    const canonTargetId = `canon:${runId}:chicanery`;
    createdDocIds.push(canonTargetId);
    await ragStore.upsertDocument(
      {
        id: canonTargetId,
        namespace: 'canon',
        docType: 'episode',
        title: 'Chicanery 查克听证会 Magna Carta',
        content: 'Jimmy plants a phone battery on Chuck during the bar hearing regarding 1216 Magna Carta.',
        metadata: { runId, season: 3, episode: 5 },
      },
      makeNormalized1024Vector([
        [0, 0.3],
        [100, 0.95],
      ]),
    );

    // Seed 2 small-namespace docs with moderate cosine similarity on axis 0 (would be dropped by HNSW without iterative_scan)
    const groupDoc1 = `group:${runId}:clause12`;
    const groupDoc2 = `group:${runId}:escrow`;
    createdDocIds.push(groupDoc1, groupDoc2);
    await ragStore.upsertDocument(
      {
        id: groupDoc1,
        namespace: smallNs,
        docType: 'group_memory',
        title: 'Group Clause 12 Indemnification',
        content: 'Client requested capping indemnification at twelve months of service fees.',
        metadata: { runId },
      },
      makeNormalized1024Vector([
        [0, 0.72],
        [200, 0.69],
      ]),
    );
    await ragStore.upsertDocument(
      {
        id: groupDoc2,
        namespace: smallNs,
        docType: 'group_memory',
        title: 'Group Escrow Milestone',
        content: 'Escrow release requires mutual written signoff within ten business days.',
        metadata: { runId },
      },
      makeNormalized1024Vector([
        [0, 0.68],
        [201, 0.73],
      ]),
    );

    // Seed private doc that must NEVER leak into group queries
    const privateDocId = `private:${runId}:secret`;
    createdDocIds.push(privateDocId);
    await ragStore.upsertDocument(
      {
        id: privateDocId,
        namespace: 'private:owner',
        docType: 'private_memory',
        title: 'Owner Confidential Settlement',
        content: 'Owner private floor is 500k USD for Sandpiper settlement.',
        metadata: { runId },
      },
      makeNormalized1024Vector([[0, 1]]),
    );

    // 2a. Small-namespace HNSW post-filtering recall under large canon corpus
    const smallNsHits = await ragStore.search({
      queryText: 'unrelated semantic probe',
      queryVector: makeNormalized1024Vector([[0, 1]]),
      namespaces: [smallNs],
      topK: 5,
      minScore: 0.45,
      minVectorScore: 0.45,
    });
    const smallIds = new Set(smallNsHits.map((h) => h.id));
    assert.ok(smallIds.has(groupDoc1), 'HNSW iterative_scan must recall small-namespace doc 1 despite 160 closer canon docs');
    assert.ok(smallIds.has(groupDoc2), 'HNSW iterative_scan must recall small-namespace doc 2 despite 160 closer canon docs');
    assert.ok(!smallIds.has(privateDocId), 'private:owner must never leak into group namespace');

    // 2b. Hybrid tsvector + pg_trgm + pgvector search on canon target (including typo/fuzzy trgm match)
    const hybridHits = await ragStore.search({
      queryText: 'Chicanery 查克听证会 Magna Carta',
      queryVector: makeNormalized1024Vector([
        [0, 0.3],
        [100, 0.95],
      ]),
      namespaces: ['canon'],
      topK: 3,
    });
    assert.ok(hybridHits.some((h) => h.id === canonTargetId), 'expected canon target in hybrid search');
    const targetHit = hybridHits.find((h) => h.id === canonTargetId)!;
    assert.ok(targetHit.vectorScore > 0.9);
    assert.ok(targetHit.textScore > 0.5);

    // 2c. Lexical-only fallback (embedding offline) using pg_trgm % / <% and weighted tsvector
    const lexicalHits = await ragStore.search({
      queryText: 'Chicanery 查克听证会',
      namespaces: ['canon'],
      topK: 3,
    });
    assert.ok(lexicalHits.some((h) => h.id === canonTargetId), 'expected lexical-only fallback to recall canon target');

    // 3. PgApprovalStore real DB read/write lifecycle
    const approvalStore = new PgApprovalStore({ pool });
    const created = await approvalStore.createPending({
      sessionKey: `agent:main:whatsapp:direct:+1505503${runId.slice(-4)}`,
      chatKind: 'direct',
      taintSource: 'web_lookup',
      scope: 'private',
      action: 'add',
      workspaceDir: '/tmp/saul-pg-it',
      text: `Real PG17 integration approval test ${runId}`,
    });
    createdApprovalIds.push(created.record.id);
    assert.equal(created.deduplicated, false);

    const dedup = await approvalStore.createPending({
      sessionKey: `agent:main:whatsapp:direct:+1505503${runId.slice(-4)}`,
      chatKind: 'direct',
      taintSource: 'web_lookup',
      scope: 'private',
      action: 'add',
      workspaceDir: '/tmp/saul-pg-it',
      text: `Real PG17 integration approval test ${runId}`,
    });
    assert.equal(dedup.deduplicated, true);
    assert.equal(dedup.record.id, created.record.id);

    const decided = await approvalStore.decide({
      id: created.record.id,
      decision: 'approved',
      decidedBy: 'owner',
      channel: 'cli',
    });
    assert.equal(decided.ok, true);
    const resumed = await approvalStore.markResumed(created.record.id, 'pg_integration_ok');
    assert.equal(resumed?.status, 'resumed');

    // 4. PgTelemetryStore real DB write, idempotent duplicate, querySince, and prefix hydration
    const telemetryStore = new PgTelemetryStore({ pool });
    const traceId = runId.replace(/[^a-f0-9]/giu, '').padEnd(32, '0').slice(0, 32);
    createdTraceIds.push(traceId);
    const now = Date.now();
    const inserted = await telemetryStore.insertBatch([
      {
        traceId,
        spanId: '1111222233334444',
        kind: 'llm_call',
        name: 'llm.chat',
        status: 'ok',
        startTimeMs: now,
        durationMs: 123,
        sessionHash: `sess_${runId}`,
        attributesJson: JSON.stringify({
          systemPromptHash: 'abc123def456',
          toolsHash: 'toolhash1',
          systemPromptChars: 1024,
        }),
      },
    ]);
    assert.equal(inserted, 1);

    const dupInserted = await telemetryStore.insertBatch([
      {
        traceId,
        spanId: '1111222233334444',
        kind: 'llm_call',
        name: 'llm.chat',
        status: 'ok',
        startTimeMs: now,
        durationMs: 123,
        sessionHash: `sess_${runId}`,
        attributesJson: '{}',
      },
    ]);
    assert.equal(dupInserted, 0, 'ON CONFLICT (trace_id, span_id) DO NOTHING must stay idempotent');

    const recent = await telemetryStore.querySince(now - 60_000, 100);
    assert.ok(recent.some((s) => s.trace_id === traceId && s.span_id === '1111222233334444'));

    const prefixes = await telemetryStore.loadRecentLlmPrefixes(64);
    assert.equal(prefixes.get(`sess_${runId}`)?.systemPromptHash, 'abc123def456');
  } finally {
    if (createdDocIds.length > 0) {
      await pool.query('DELETE FROM rag_documents WHERE id = ANY($1::text[])', [createdDocIds]).catch(() => undefined);
    }
    if (createdApprovalIds.length > 0) {
      await pool.query('DELETE FROM saul_approvals WHERE id = ANY($1::text[])', [createdApprovalIds]).catch(() => undefined);
    }
    if (createdTraceIds.length > 0) {
      await pool.query('DELETE FROM telemetry_spans WHERE trace_id = ANY($1::text[])', [createdTraceIds]).catch(() => undefined);
    }
    await pool.end?.();
  }
});
