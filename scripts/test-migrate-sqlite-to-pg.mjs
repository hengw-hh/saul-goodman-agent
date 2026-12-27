import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSaulWebServer, redact } from '../apps/saul-web/server.mjs';
import { migrateSqliteToPg, parseMigrateArgs } from './migrate-sqlite-to-pg.mjs';
import { runApprovalsCli } from './saul-approvals.mjs';
import { runIngest } from './rag/ingest.mjs';
import { runQuery } from './rag/query-test.mjs';
import { EmbeddingClient, normalizeVector } from './rag/embed-client.mjs';

function makeFakeMigrationPool() {
  const approvals = new Map();
  const spans = new Map();
  const ragMeta = new Map();
  const ragDocs = new Map();
  const ragDocsById = new Map();
  const ragVectors = new Map();
  let nextDocRowid = 1;

  return {
    approvals,
    spans,
    ragMeta,
    ragDocs,
    ragVectors,
    async query(text, values = []) {
      const sql = text.trim();
      if (/^(?:CREATE\s+(?:TABLE|INDEX|EXTENSION)|ALTER\s+TABLE)/iu.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^INSERT INTO saul_approvals/iu.test(sql)) {
        const id = String(values[0]);
        if (approvals.has(id)) return { rows: [], rowCount: 0 };
        approvals.set(id, { id, status: values[1], preview: values[12] });
        return { rows: [], rowCount: 1 };
      }
      if (/^SELECT COUNT\(\*\) AS n FROM saul_approvals$/iu.test(sql)) {
        return { rows: [{ n: approvals.size }], rowCount: 1 };
      }
      if (/^INSERT INTO telemetry_spans/iu.test(sql)) {
        let inserted = 0;
        for (let i = 0; i < values.length; i += 10) {
          const key = `${values[i]}:${values[i + 1]}`;
          if (spans.has(key)) continue;
          spans.set(key, { trace_id: values[i], span_id: values[i + 1], kind: values[3] });
          inserted += 1;
        }
        return { rows: [], rowCount: inserted };
      }
      if (/^SELECT COUNT\(\*\) AS n FROM telemetry_spans$/iu.test(sql)) {
        return { rows: [{ n: spans.size }], rowCount: 1 };
      }
      if (/^INSERT INTO rag_index_meta/iu.test(sql)) {
        ragMeta.set(String(values[0]), String(values[1]));
        return { rows: [], rowCount: 1 };
      }
      if (/^INSERT INTO rag_documents/iu.test(sql)) {
        const id = String(values[0]);
        if (ragDocsById.has(id)) return { rows: [], rowCount: 0 };
        const rowid = nextDocRowid++;
        ragDocsById.set(id, rowid);
        ragDocs.set(rowid, {
          rowid,
          id,
          namespace: String(values[1]),
          doc_type: String(values[2]),
          title: String(values[3]),
          content: String(values[4]),
          search_tokens: String(values[7]),
          title_tokens: String(values[8] ?? ''),
          content_tokens: String(values[9] ?? ''),
        });
        return { rows: [{ rowid }], rowCount: 1 };
      }
      if (/^UPDATE rag_documents/iu.test(sql)) {
        const rowid = Number(values[3]);
        const doc = ragDocs.get(rowid);
        if (doc && (!doc.title_tokens || !doc.content_tokens)) {
          doc.title_tokens = String(values[0]);
          doc.content_tokens = String(values[1]);
          doc.search_tokens = String(values[2]);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (/^SELECT rowid FROM rag_documents WHERE id = \$1$/iu.test(sql)) {
        const rowid = ragDocsById.get(String(values[0]));
        return { rows: rowid !== undefined ? [{ rowid }] : [], rowCount: rowid !== undefined ? 1 : 0 };
      }
      if (/^INSERT INTO rag_document_vectors/iu.test(sql)) {
        const rowid = Number(values[0]);
        if (ragVectors.has(rowid)) return { rows: [], rowCount: 0 };
        ragVectors.set(rowid, String(values[1]));
        return { rows: [], rowCount: 1 };
      }
      if (/^SELECT COUNT\(\*\) AS n FROM rag_documents$/iu.test(sql)) {
        return { rows: [{ n: ragDocs.size }], rowCount: 1 };
      }
      if (/^SELECT COUNT\(\*\) AS n FROM rag_document_vectors$/iu.test(sql)) {
        return { rows: [{ n: ragVectors.size }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in fake migration pool: ${sql}`);
    },
  };
}

function seedTempSqliteDatabases(dir) {
  const approvalsDb = join(dir, 'saul-approvals.sqlite');
  const telemetryDb = join(dir, 'saul-telemetry.sqlite');
  const ragDb = join(dir, 'saul-rag.sqlite');

  // 1. Approvals SQLite
  const adb = new DatabaseSync(approvalsDb);
  adb.exec(`
    CREATE TABLE saul_approvals (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, session_key_hash TEXT NOT NULL, chat_kind TEXT NOT NULL,
      owner_required INTEGER NOT NULL DEFAULT 1, taint_source TEXT NOT NULL, scope TEXT NOT NULL, action TEXT NOT NULL,
      workspace_dir TEXT NOT NULL, relative_path TEXT, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
      preview TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER,
      decided_by_hash TEXT, decision_channel TEXT, resumed_at INTEGER, result_summary TEXT
    );
  `);
  const payloadJson = JSON.stringify({ scope: 'private', action: 'add', text: '客户偏好记录', relativePath: null });
  const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
  adb
    .prepare(
      `INSERT INTO saul_approvals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'SA-MIG01',
      'pending',
      'sesshash1234',
      'direct',
      1,
      'web_lookup',
      'private',
      'add',
      '/ws',
      null,
      payloadJson,
      payloadHash,
      '客户偏好记录',
      1700000000000,
      1700000900000,
      null,
      null,
      null,
      null,
      null,
    );
  adb.close();

  // 2. Telemetry SQLite
  const tdb = new DatabaseSync(telemetryDb);
  tdb.exec(`
    CREATE TABLE telemetry_spans (
      id INTEGER PRIMARY KEY AUTOINCREMENT, trace_id TEXT NOT NULL, span_id TEXT NOT NULL,
      parent_span_id TEXT, kind TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
      start_time_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL, session_hash TEXT, attributes_json TEXT NOT NULL
    );
  `);
  const tStmt = tdb.prepare(
    'INSERT INTO telemetry_spans (trace_id, span_id, parent_span_id, kind, name, status, start_time_ms, duration_ms, session_hash, attributes_json) VALUES (?,?,?,?,?,?,?,?,?,?)',
  );
  tStmt.run('trace-1', 'span-1', null, 'turn', 'saul.turn', 'ok', 1700000001000, 120, 'h1', '{"chatKind":"direct"}');
  tStmt.run('trace-1', 'span-2', 'span-1', 'rag_recall', 'saul_recall', 'ok', 1700000001050, 25, 'h1', '{"hitCount":1}');
  tdb.close();

  // 3. RAG SQLite (with Float32Array BLOB vectors)
  const rdb = new DatabaseSync(ragDb);
  rdb.exec(`
    CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE documents (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, namespace TEXT NOT NULL,
      doc_type TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, metadata_json TEXT NOT NULL,
      content_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE document_vectors (
      doc_rowid INTEGER PRIMARY KEY REFERENCES documents(rowid) ON DELETE CASCADE,
      embedding BLOB NOT NULL
    );
  `);
  rdb.prepare('INSERT INTO index_meta VALUES (?, ?)').run('embedding_model', 'bge-m3');
  rdb.prepare('INSERT INTO index_meta VALUES (?, ?)').run('embedding_dim', '4');
  const vec = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  const blob = new Uint8Array(vec.buffer);
  const info = rdb
    .prepare(
      'INSERT INTO documents (id, namespace, doc_type, title, content, metadata_json, content_hash, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    )
    .run('canon:s03e05', 'canon', 'episode', 'Chicanery 查克听证会', '1216 Magna Carta hearing', '{}', 'hash-1', 1700000000000, 1700000000000);
  rdb.prepare('INSERT INTO document_vectors (doc_rowid, embedding) VALUES (?, ?)').run(Number(info.lastInsertRowid), blob);
  rdb.close();

  return { approvalsDb, telemetryDb, ragDb };
}

test('migrateSqliteToPg supports dry-run, migrates approvals + telemetry + RAG vectors, and is 100% idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'saul-migrate-pg-'));
  try {
    const { approvalsDb, telemetryDb, ragDb } = seedTempSqliteDatabases(dir);

    const parsed = parseMigrateArgs(['--dry-run', '--json', '--approvals-db', approvalsDb]);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.json, true);

    // 1. Dry-run reads counts without writing
    const dry = await migrateSqliteToPg({
      approvalsDbPath: approvalsDb,
      telemetryDbPath: telemetryDb,
      ragDbPath: ragDb,
      dryRun: true,
      envFile: null,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.approvals.source, 1);
    assert.equal(dry.approvals.inserted, 0);
    assert.equal(dry.telemetry.source, 2);
    assert.equal(dry.rag.documentsSource, 1);
    assert.equal(dry.rag.vectorsSource, 1);

    // 2. First migration inserts all records + pgvector literal + CJK search_tokens
    const pool = makeFakeMigrationPool();
    const run1 = await migrateSqliteToPg({
      approvalsDbPath: approvalsDb,
      telemetryDbPath: telemetryDb,
      ragDbPath: ragDb,
      pool,
      envFile: null,
    });
    assert.equal(run1.approvals.inserted, 1);
    assert.equal(run1.approvals.pgTotal, 1);
    assert.equal(run1.telemetry.inserted, 2);
    assert.equal(run1.telemetry.pgTotal, 2);
    assert.equal(run1.rag.metaKeys, 2);
    assert.equal(run1.rag.documentsInserted, 1);
    assert.equal(run1.rag.vectorsInserted, 1);
    assert.equal(run1.rag.pgDocumentsTotal, 1);
    assert.equal(run1.rag.pgVectorsTotal, 1);
    assert.equal(pool.ragMeta.get('embedding_model'), 'bge-m3');
    assert.equal(pool.ragVectors.get(1), '[0.5,0.5,0.5,0.5]');
    assert.ok(pool.ragDocs.get(1).search_tokens.includes('查克'));

    // 3. Second run is completely idempotent (0 inserted, all skipped)
    const run2 = await migrateSqliteToPg({
      approvalsDbPath: approvalsDb,
      telemetryDbPath: telemetryDb,
      ragDbPath: ragDb,
      pool,
      envFile: null,
    });
    assert.equal(run2.approvals.inserted, 0);
    assert.equal(run2.approvals.skipped, 1);
    assert.equal(run2.telemetry.inserted, 0);
    assert.equal(run2.telemetry.skipped, 2);
    assert.equal(run2.rag.documentsInserted, 0);
    assert.equal(run2.rag.documentsSkipped, 1);
    assert.equal(run2.rag.vectorsInserted, 0);

    // 4. Missing SQLite files are handled gracefully
    const emptyRun = await migrateSqliteToPg({
      approvalsDbPath: join(dir, 'missing-a.sqlite'),
      telemetryDbPath: join(dir, 'missing-t.sqlite'),
      ragDbPath: join(dir, 'missing-r.sqlite'),
      pool,
      envFile: null,
    });
    assert.equal(emptyRun.approvals.present, false);
    assert.equal(emptyRun.telemetry.present, false);
    assert.equal(emptyRun.rag.present, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saul-web, saul-approvals CLI, and RAG ingest/query integrate cleanly with injected PG stores', async () => {
  assert.equal(
    redact('err postgresql://saul:mysecret99@127.0.0.1:54329/saul', []),
    'err postgresql://[REDACTED]@127.0.0.1:54329/saul',
  );

  // Stub PG stores for saul-web & CLI integration
  const now = Date.now();
  const sampleRecord = {
    id: 'SA-PG001',
    status: 'pending',
    sessionKeyHash: 'hash1',
    chatKind: 'direct',
    ownerRequired: true,
    taintSource: 'web_lookup',
    scope: 'private',
    action: 'add',
    workspaceDir: '/ws',
    relativePath: null,
    payloadJson: '{}',
    payloadHash: 'abc',
    preview: 'PG approval preview',
    createdAt: now - 1000,
    expiresAt: now + 60_000,
    decidedAt: null,
    decidedByHash: null,
    decisionChannel: null,
    resumedAt: null,
    resultSummary: null,
  };

  const fakeApprovalStore = {
    async expireStale() {
      return 0;
    },
    async list() {
      return [sampleRecord];
    },
    async countPending() {
      return sampleRecord.status === 'pending' ? 1 : 0;
    },
    async decide({ decision }) {
      sampleRecord.status = decision;
      sampleRecord.decidedAt = now;
      return { ok: true, record: { ...sampleRecord } };
    },
    async markResumed(_id, summary) {
      sampleRecord.status = 'resumed';
      sampleRecord.resultSummary = summary;
      return { ...sampleRecord };
    },
    async markResumeFailed(_id, summary) {
      sampleRecord.status = 'resume_failed';
      sampleRecord.resultSummary = summary;
      return { ...sampleRecord };
    },
    async prune() {
      return { expiredCount: 0, deletedCount: 1 };
    },
  };

  const fakeTelemetryStore = {
    async querySince() {
      return [
        {
          trace_id: 'abcdef1234567890',
          span_id: '11223344',
          parent_span_id: null,
          kind: 'turn',
          name: 'saul.turn',
          status: 'ok',
          start_time_ms: now - 500,
          duration_ms: 88,
          session_hash: 'sess1',
          attributes_json: '{"chatKind":"direct"}',
        },
      ];
    },
  };

  // 1. saul-web metrics & approvals over PG stores
  const token = 'test-pg-web-token-123456';
  const server = createSaulWebServer({
    token,
    envFile: null,
    pgApprovalStore: fakeApprovalStore,
    pgTelemetryStore: fakeTelemetryStore,
    resumeApproval: async () => ({ ok: true, summary: 'saved:MEMORY.md' }),
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    const port = server.address().port;
    const mRes = await fetch(`http://127.0.0.1:${port}/api/metrics`);
    const metrics = await mRes.json();
    assert.equal(mRes.status, 200);
    assert.equal(metrics.dbAvailable, true);
    assert.equal(metrics.turns.count, 1);

    const aRes = await fetch(`http://127.0.0.1:${port}/api/approvals`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const approvalsJson = await aRes.json();
    assert.equal(aRes.status, 200);
    assert.equal(approvalsJson.items[0].id, 'SA-PG001');

    const apRes = await fetch(`http://127.0.0.1:${port}/api/approvals/SA-PG001/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const apJson = await apRes.json();
    assert.equal(apRes.status, 200);
    assert.equal(apJson.approval.status, 'resumed');
  } finally {
    await new Promise((res) => server.close(res));
  }

  // 2. CLI list/prune via injected pgStore
  let cliOut = '';
  const code = await runApprovalsCli(['list', '--json'], {
    pgStore: fakeApprovalStore,
    envFile: null,
    stdout: (m) => {
      cliOut = m;
    },
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(cliOut).items[0].id, 'SA-PG001');

  // 3. RAG ingest + query via injected pgStore
  const ragDocs = new Map();
  const fakePgRag = {
    async getExistingHashMap() {
      return new Map();
    },
    async getIndexInfo() {
      return { embeddingModel: 'bge-m3', embeddingDim: 4, documentCount: ragDocs.size, vectorCount: ragDocs.size };
    },
    async ensureModelCompatible() {},
    async upsertDocument(doc, vec) {
      ragDocs.set(doc.id, { doc, vec });
      return { rowid: ragDocs.size, created: true, vectorized: true };
    },
    async search() {
      return [
        {
          id: 'canon:1',
          namespace: 'canon',
          docType: 'canon',
          title: 'Test',
          content: 'Jimmy McGill hearing',
          score: 0.92,
          vectorScore: 0.95,
          textScore: 0.8,
          metadata: {},
        },
      ];
    },
  };
  const mockEmbed = new EmbeddingClient({
    baseUrl: 'http://mock/v1',
    apiKey: 'mock',
    model: 'bge-m3',
    fetchImpl: async (_u, init) => {
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(
        JSON.stringify({
          data: inputs.map((_t, index) => ({ index, embedding: Array.from(normalizeVector([1, 0, 0, 0])) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  const tmpClean = mkdtempSync(join(tmpdir(), 'saul-pg-ingest-'));
  try {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(tmpClean, 'canon-chunks.jsonl'),
      `${JSON.stringify({ id: 'canon:1', namespace: 'canon', doc_type: 'canon', title: 'Test', content: 'Jimmy McGill hearing', metadata: {} })}\n`,
    );
    const ing = await runIngest({
      cleanDir: tmpClean,
      pgStore: fakePgRag,
      client: mockEmbed,
      envFile: null,
      log: () => {},
    });
    assert.equal(ing.backend, 'postgres');
    assert.equal(ing.inserted, 1);

    const hits = await runQuery(
      { query: 'hearing', topK: 2, minScore: 0.46, minVectorScore: 0.47, namespaces: ['canon'] },
      { pgStore: fakePgRag, client: mockEmbed, envFile: null, log: () => {} },
    );
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, 'canon:1');
  } finally {
    rmSync(tmpClean, { recursive: true, force: true });
  }
});
