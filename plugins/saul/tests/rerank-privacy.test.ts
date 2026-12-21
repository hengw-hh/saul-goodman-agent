import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  archiveColdMemories,
  groupRagNamespace,
  normalizeVector,
  searchRagDatabase,
} from '../src/rag-runtime.js';
import { runRecall } from '../src/recall.js';
import { rerankCanonCandidates, resolveRerankConfig } from '../src/rerank-client.js';

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

function mockEmbed(text: string, dim = 8): number[] {
  const lower = text.toLowerCase();
  const vec = new Array<number>(dim).fill(0.01);
  if (/chicanery|查克|电池|听证会/u.test(lower)) vec[0] = 1.0;
  if (/bagman|沙漠|保释金/u.test(lower)) vec[1] = 1.0;
  if (/owner_secret_canary|私聊绝密/u.test(lower)) vec[2] = 1.0;
  if (/group_secret_canary|群聊绝密/u.test(lower)) vec[3] = 1.0;
  if (/shared_topic|共同关键词/u.test(lower)) vec[4] = 0.9;
  return Array.from(normalizeVector(vec));
}

test('embedded searchRagDatabase and runRecall strictly isolate private:owner & group:* from cloud qwen3-rerank', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-plugin-rerank-privacy-'));
  try {
    const dbPath = join(dir, 'saul-rag.sqlite');
    const groupKey = 'agent:saul:whatsapp:group:strict-privacy@g.us';
    const groupNs = groupRagNamespace(groupKey);
    const ownerCanary = 'OWNER_SECRET_CANARY_777';
    const groupCanary = 'GROUP_SECRET_CANARY_666';

    const rerankPayloads: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const embedFetch: typeof globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string | string[] };
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(
        JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: mockEmbed(t, 8) })) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const combinedFetch: typeof globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/reranks')) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        rerankPayloads.push({ headers, body });
        const docs = (body.documents as string[]) ?? [];
        return new Response(
          JSON.stringify({
            model: 'qwen3-rerank',
            results: docs.map((d, index) => ({ index, relevance_score: d.includes('Chicanery') ? 0.97 : 0.45 })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return embedFetch(url, init);
    };

    const seedCfg = {
      dbPath,
      embeddingBaseUrl: 'http://mock.local/v1',
      embeddingModel: 'bge-m3',
      fetchImpl: embedFetch,
    };

    // Seed canon + private:owner + group:* into the same SQLite DB
    await archiveColdMemories({
      dbPath,
      namespace: 'canon',
      docType: 'group_memory', // Note: use archiveColdMemories with canon then verify docType guard too!
      bullets: [],
      config: seedCfg,
    });
    // Use DatabaseSync directly for authentic canon iconic_scene docTypes
    const { DatabaseSync } = await import('node:sqlite');
    const seedDb = new DatabaseSync(dbPath);
    try {
      seedDb.exec(`
        CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS documents (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, namespace TEXT NOT NULL,
          doc_type TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, metadata_json TEXT NOT NULL,
          content_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(title, content, content='documents', content_rowid='rowid', tokenize='unicode61');
        CREATE TABLE IF NOT EXISTS document_vectors (doc_rowid INTEGER PRIMARY KEY REFERENCES documents(rowid) ON DELETE CASCADE, embedding BLOB NOT NULL);
      `);
      seedDb.prepare('INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)').run('embedding_model', 'bge-m3');
      seedDb.prepare('INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)').run('embedding_dim', '8');
      const insDoc = seedDb.prepare(
        'INSERT INTO documents(id, namespace, doc_type, title, content, metadata_json, content_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const insVec = seedDb.prepare('INSERT INTO document_vectors(doc_rowid, embedding) VALUES (?, ?)');
      const now = Date.now();
      const add = (id: string, ns: string, docType: string, title: string, content: string) => {
        const info = insDoc.run(id, ns, docType, title, content, '{}', id, now, now);
        const f32 = new Float32Array(mockEmbed(content, 8));
        insVec.run(Number(info.lastInsertRowid), new Uint8Array(f32.buffer));
      };
      add('canon:bagman', 'canon', 'iconic_scene', 'Bagman', 'Bagman 沙漠 保释金 shared_topic 共同关键词');
      add('canon:chicanery', 'canon', 'iconic_scene', 'Chicanery', 'Chicanery 查克 电池 听证会 shared_topic 共同关键词');
      add('priv:1', 'private:owner', 'private_memory', 'Owner Private', `${ownerCanary} 私聊绝密 shared_topic 共同关键词`);
      add('grp:1', groupNs, 'group_memory', 'Group Memory', `${groupCanary} 群聊绝密 shared_topic 共同关键词`);
    } finally {
      seedDb.close();
    }

    const ragConfig = {
      dbPath,
      embeddingBaseUrl: 'http://mock.local/v1',
      embeddingModel: 'bge-m3',
      topK: 3,
      minScore: 0.2,
      minVectorScore: 0.2,
      rerankEnabled: true,
      rerankBaseUrl: 'http://127.0.0.1:20131/v1',
      rerankApiKey: 'scoped-bridge-token',
      rerankModel: 'qwen3-rerank',
      fetchImpl: combinedFetch,
    };

    // 1. Owner DM memory-only recall -> 0 cloud rerank calls
    const memOwner = await runRecall(
      { logger: noopLogger },
      { query: `${ownerCanary} 私聊绝密`, source: 'memory' },
      { senderIsOwner: true, sessionKey: 'agent:main:main' },
      { ragConfig },
    );
    assert.equal(memOwner.ok, true);
    if (memOwner.ok) assert.equal(memOwner.hits.length, 1);
    assert.equal(rerankPayloads.length, 0);

    // 2. Group memory-only recall -> 0 cloud rerank calls
    const memGroup = await runRecall(
      { logger: noopLogger },
      { query: `${groupCanary} 群聊绝密`, source: 'memory' },
      { senderIsOwner: true, sessionKey: groupKey },
      { ragConfig },
    );
    assert.equal(memGroup.ok, true);
    if (memGroup.ok) assert.equal(memGroup.hits.length, 1);
    assert.equal(rerankPayloads.length, 0);

    // 3. Mixed Owner DM (source='all' -> ['canon', 'private:owner']) -> ONLY canon hits go to /reranks
    const mixedOwner = await runRecall(
      { logger: noopLogger },
      { query: 'shared_topic 共同关键词', source: 'all' },
      { senderIsOwner: true, sessionKey: 'agent:main:main' },
      { ragConfig },
    );
    assert.equal(mixedOwner.ok, true);
    assert.equal(rerankPayloads.length, 1);
    assert.equal(rerankPayloads[0]!.headers['X-Saul-Rerank-Namespace'], 'canon');
    assert.equal(JSON.stringify(rerankPayloads[0]!.body).includes(ownerCanary), false);
    assert.equal(JSON.stringify(rerankPayloads[0]!.body).includes(groupCanary), false);
    if (mixedOwner.ok) {
      assert.equal(mixedOwner.reranked, true);
      assert.equal(mixedOwner.hits[0]?.id, 'canon:chicanery');
      assert.ok(mixedOwner.hits.some((h) => h.id === 'priv:1'));
    }

    // 4. Mixed Group (source='all' -> ['canon', groupNs]) -> groupCanary 100% absent from /reranks
    const mixedGroup = await runRecall(
      { logger: noopLogger },
      { query: 'shared_topic 共同关键词', source: 'all' },
      { senderIsOwner: false, sessionKey: groupKey },
      { ragConfig },
    );
    assert.equal(mixedGroup.ok, true);
    assert.equal(rerankPayloads.length, 2);
    assert.equal(JSON.stringify(rerankPayloads[1]!.body).includes(groupCanary), false);

    // 5. Mixed Owner DM query that matches ONLY private:owner (0 canon hits) -> 0 cloud rerank calls (not even query leaked!)
    const privQueryOnAll = await searchRagDatabase({
      dbPath,
      queryText: `${ownerCanary} 私聊绝密`,
      namespaces: ['canon', 'private:owner'],
      minScore: 0.45,
      minVectorScore: 0.45,
      config: ragConfig,
    });
    assert.equal(privQueryOnAll.ok, true);
    assert.equal(rerankPayloads.length, 2, 'zero canon candidates must send 0 rerank requests');

    // 6. Fallback when rerank endpoint errors -> local recall still succeeds
    const fallbackRes = await searchRagDatabase({
      dbPath,
      queryText: 'Chicanery 查克 电池',
      namespaces: ['canon'],
      minScore: 0.2,
      minVectorScore: 0.2,
      config: {
        ...ragConfig,
        rerankFetchImpl: async () => new Response('down', { status: 503 }),
      },
    });
    assert.equal(fallbackRes.ok, true);
    if (fallbackRes.ok) {
      assert.equal(fallbackRes.reranked, false);
      assert.equal(fallbackRes.rerankFallbackReason, 'http_error');
      assert.ok(fallbackRes.hits.length >= 1);
    }

    // 7. Native DashScope /text-rerank response shape compatibility
    const nativeRes = await rerankCanonCandidates({
      query: 'Chicanery',
      candidates: [{ id: 'c1', namespace: 'canon', docType: 'iconic_scene', title: 'Chicanery', content: 'Chuck', score: 0.6 }],
      config: resolveRerankConfig({
        rerankEnabled: true,
        rerankBaseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
      }),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: { query?: string; documents?: string[] } };
        assert.equal(body.input?.query, 'Chicanery');
        return new Response(JSON.stringify({ output: { results: [{ index: 0, relevance_score: 0.91 }] } }), { status: 200 });
      },
    });
    assert.equal(nativeRes.applied, true);
    assert.equal(nativeRes.scoresById.get('c1'), 0.91);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
