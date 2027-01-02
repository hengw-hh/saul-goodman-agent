import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createLoopbackMcpHttpServer } from '../src/http-transport.js';
import {
  RagEngine,
  groupRagNamespace,
  type PgRagStoreLike,
} from '../src/rag-engine.js';
import { createSaulRagMcpServer } from '../src/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');

function deterministicEmbed(text: string, dim = 64): number[] {
  const vec = new Float32Array(dim);
  const clean = String(text ?? '').toLowerCase();
  const addFeat = (f: string, w = 1) => {
    const h = createHash('sha256').update(f).digest();
    const idx = h.readUInt16BE(0) % dim;
    const sign = (h[2]! & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * w;
  };
  for (const m of clean.matchAll(/[a-z0-9]{2,}/gu)) addFeat(`w:${m[0]}`, 2);
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const run = m[0];
    for (let i = 0; i <= run.length - 2; i += 1) addFeat(`zh:${run.slice(i, i + 2)}`, 2);
  }
  let sumSq = 0;
  for (let i = 0; i < dim; i += 1) sumSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sumSq);
  if (norm > 0) for (let i = 0; i < dim; i += 1) vec[i] = vec[i]! / norm;
  return Array.from(vec);
}

const mockEmbedFetch: typeof globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string | string[] };
  const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
  return new Response(
    JSON.stringify({
      data: inputs.map((t, index) => ({ index, embedding: deterministicEmbed(t, 64) })),
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
};

function parseToolJson(result: unknown): Record<string, unknown> {
  const obj = (result && typeof result === 'object' ? result : {}) as {
    content?: unknown;
    structuredContent?: unknown;
  };
  if (obj.structuredContent && typeof obj.structuredContent === 'object') {
    return obj.structuredContent as Record<string, unknown>;
  }
  const items = Array.isArray(obj.content) ? obj.content : [];
  const first = items[0] as { text?: string } | undefined;
  return JSON.parse(String(first?.text ?? '{}')) as Record<string, unknown>;
}

test('canon_readonly MCP server hides write tools, blocks private/group leaks, and serves canon resources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-readonly-'));
  const dbPath = join(dir, 'saul-rag.sqlite');
  const engine = new RagEngine({
    dbPath,
    embeddingModel: 'test-embed-64',
    fetchImpl: mockEmbedFetch,
    ensureCreated: true,
  });

  try {
    const groupNs = groupRagNamespace('agent:saul:whatsapp:group:albuquerque@g.us');
    await engine.upsert({
      id: 'canon:chicanery',
      namespace: 'canon',
      docType: 'iconic_scene',
      title: 'Chicanery 听证会电池陷阱',
      content: 'Jimmy McGill planted a battery in Chuck McGill pocket during the bar hearing Chicanery.',
      metadata: { code: 'S03E05' },
    });
    await engine.upsert({
      id: 'private:secret-note',
      namespace: 'private:owner',
      docType: 'private_memory',
      title: 'Owner 机密备忘',
      content: 'Owner 私聊机密财务安排绝不能在只读模式暴露',
    });
    await engine.upsert({
      id: 'group:note',
      namespace: groupNs,
      docType: 'group_memory',
      title: '群聊记忆',
      content: '某群聊内部讨论记录绝不能在 canon_readonly 暴露',
    });

    const server = createSaulRagMcpServer({ engine, scopeMode: 'canon_readonly' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-readonly-client', version: '0.1.0' });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. tools/list must ONLY expose rag_search & rag_stats (hide rag_upsert & rag_forget)
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, ['rag_search', 'rag_stats']);

      // 2. rag_search on canon works
      const canonRes = await client.callTool({
        name: 'rag_search',
        arguments: { query: 'Chicanery bar hearing battery Chuck McGill', minScore: 0.2, minVectorScore: 0.1 },
      });
      assert.equal(canonRes.isError, false);
      const canonJson = parseToolJson(canonRes);
      assert.equal(canonJson.ok, true);
      assert.equal(Array.isArray(canonJson.hits) && canonJson.hits.length, 1);

      // 3. Attempting to read private:owner or group:* MUST be refused at protocol level!
      for (const forbiddenNs of ['private:owner', groupNs]) {
        const denied = await client.callTool({
          name: 'rag_search',
          arguments: { query: '机密', namespaces: [forbiddenNs], minScore: 0.0, minVectorScore: 0.0 },
        });
        assert.equal(denied.isError, true);
        const deniedJson = parseToolJson(denied);
        assert.equal(deniedJson.error, 'scope_denied');
      }

      // 4. Attempting to call hidden rag_upsert or rag_forget MUST fail (either protocol error or isError:true) and NEVER mutate DB
      for (const hiddenCall of [
        { name: 'rag_upsert', arguments: { namespace: 'canon', docType: 'x', title: 'x', content: 'should not write' } },
        { name: 'rag_forget', arguments: { namespace: 'private:owner', query: '机密' } },
      ]) {
        let failed = false;
        try {
          const res = await client.callTool(hiddenCall);
          failed = res.isError === true;
        } catch {
          failed = true;
        }
        assert.equal(failed, true, `hidden tool ${hiddenCall.name} must be rejected in canon_readonly`);
      }
      assert.equal(engine.stats().totalDocuments, 3);

      // 5. rag_stats in canon_readonly MUST NOT leak private:owner or group:* existence/counts
      const statsRes = await client.callTool({ name: 'rag_stats', arguments: {} });
      const statsJson = parseToolJson(statsRes);
      assert.equal(statsJson.totalDocuments, 1);
      assert.deepEqual(statsJson.countsByNamespace, { canon: 1 });

      // 6. Resources expose ONLY canon scenes and safe metadata
      const metaRes = await client.readResource({ uri: 'saul-rag://meta' });
      const metaText = 'text' in metaRes.contents[0]! ? metaRes.contents[0]!.text : '';
      const meta = JSON.parse(metaText) as Record<string, unknown>;
      assert.equal(meta.scopeMode, 'canon_readonly');
      assert.equal(meta.totalDocuments, 1);

      const scenesRes = await client.readResource({ uri: 'saul-rag://canon/scenes' });
      const scenesText = 'text' in scenesRes.contents[0]! ? scenesRes.contents[0]!.text : '';
      assert.equal(scenesText.includes('Chicanery'), true);
      assert.equal(scenesText.includes('私聊机密'), false);
      assert.equal(scenesText.includes('某群聊内部'), false);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Loopback Streamable HTTP enforces host/origin/token security and handles 20 concurrent reads + 5 concurrent writes with zero SQLITE_BUSY', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-http-stress-'));
  const dbPath = join(dir, 'saul-rag.sqlite');
  const secretToken = 'saul-mcp-test-token-123456';
  const engine = new RagEngine({
    dbPath,
    embeddingModel: 'test-embed-64',
    fetchImpl: mockEmbedFetch,
    ensureCreated: true,
  });

  // Security startup guards: non-loopback host & missing token must throw
  assert.throws(
    () => createLoopbackMcpHttpServer({ engine, host: '0.0.0.0', port: 0, token: secretToken }),
    /refusing_non_loopback_bind/,
  );
  assert.throws(
    () => createLoopbackMcpHttpServer({ engine, host: '127.0.0.1', port: 0, token: '' }),
    /mcp_http_token_required/,
  );

  const { server } = createLoopbackMcpHttpServer({
    engine,
    scopeMode: 'scoped_full',
    host: '127.0.0.1',
    port: 0,
    token: secretToken,
  });

  try {
    await engine.upsert({
      id: 'canon:bagman',
      namespace: 'canon',
      docType: 'iconic_scene',
      title: 'Bagman 沙漠七百万保释金',
      content: 'Jimmy McGill and Mike Ehrmantraut survive the desert ambush carrying seven million bail money.',
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const mcpUrl = `${baseUrl}/mcp`;

    // 1. Healthz works
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean; scopeMode: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.scopeMode, 'scoped_full');

    // 2. Missing token -> 401; wrong token -> 401; cross-origin -> 403
    const noAuth = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer wrong-token-999999',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(badAuth.status, 401);

    const badOrigin = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${secretToken}`,
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Official StreamableHTTPClientTransport handshake + CRUD + canon forget block
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${secretToken}`,
        },
      },
    });
    const client = new Client({ name: 'test-http-client', version: '0.1.0' });
    await client.connect(transport);

    try {
      const listed = await client.listTools();
      assert.deepEqual(
        listed.tools.map((t) => t.name).sort(),
        ['rag_forget', 'rag_search', 'rag_stats', 'rag_upsert'],
      );

      // Cannot forget canon
      const canonForget = await client.callTool({
        name: 'rag_forget',
        arguments: { namespace: 'canon', query: 'Bagman' },
      });
      assert.equal(canonForget.isError, true);
      assert.equal(parseToolJson(canonForget).error, 'cannot_forget_canon');

      // 4. Concurrency stress test: 20 concurrent reads + 5 concurrent writes -> ZERO SQLITE_BUSY!
      const readPromises = Array.from({ length: 20 }, (_, i) =>
        client.callTool({
          name: 'rag_search',
          arguments: {
            query: `Bagman desert seven million bail money query ${i}`,
            namespaces: ['canon'],
            minScore: 0.15,
            minVectorScore: 0.1,
          },
        }),
      );
      const writePromises = Array.from({ length: 5 }, (_, i) =>
        client.callTool({
          name: 'rag_upsert',
          arguments: {
            id: `private:stress:${i}`,
            namespace: 'private:owner',
            docType: 'private_memory',
            title: `并发写入条目 ${i}`,
            content: `并发写入验证记录第 ${i} 条，确保单写者队列零 SQLITE_BUSY`,
          },
        }),
      );

      const allResults = await Promise.all([...readPromises, ...writePromises]);
      for (const r of allResults) {
        assert.equal(r.isError, false, `unexpected error during concurrent load: ${JSON.stringify(r)}`);
        const parsed = parseToolJson(r);
        assert.equal(parsed.ok, true);
      }

      const statsRes = await client.callTool({ name: 'rag_stats', arguments: {} });
      const stats = parseToolJson(statsRes) as { countsByNamespace: Record<string, number> };
      assert.equal(stats.countsByNamespace.canon, 1);
      assert.equal(stats.countsByNamespace['private:owner'], 5);

      // Forget one private entry cleanly
      const forgot = await client.callTool({
        name: 'rag_forget',
        arguments: { namespace: 'private:owner', query: '并发写入验证记录第 3 条' },
      });
      assert.equal(forgot.isError, false);
      assert.equal(parseToolJson(forgot).removed, 1);
    } finally {
      await client.close();
      await transport.close();
    }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stdio MCP transport initializes, lists tools, reads resources, and enforces canon_readonly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-stdio-'));
  const dbPath = join(dir, 'saul-rag.sqlite');
  const seedEngine = new RagEngine({
    dbPath,
    embeddingModel: 'test-embed-64',
    fetchImpl: mockEmbedFetch,
    ensureCreated: true,
  });
  await seedEngine.upsert({
    id: 'canon:sandpiper',
    namespace: 'canon',
    docType: 'iconic_scene',
    title: 'Sandpiper Crossing 养老院集体诉讼',
    content: 'Jimmy discovered Sandpiper Crossing overbilling elderly residents in shredded trash.',
  });
  await seedEngine.upsert({
    id: 'private:owner:only',
    namespace: 'private:owner',
    docType: 'private_memory',
    title: 'Owner 私密条款',
    content: 'Owner private note hidden from stdio canon_readonly',
  });
  seedEngine.close();

  const cliEntry = join(PKG_ROOT, 'dist', 'cli.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, '--transport', 'stdio', '--db', dbPath, '--scope-mode', 'canon_readonly'],
    env: {
      ...process.env,
      SAUL_EMBEDDING_MODEL: 'test-embed-64',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-stdio-client', version: '0.1.0' });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((t) => t.name).sort(),
      ['rag_search', 'rag_stats'],
    );

    const stats = parseToolJson(await client.callTool({ name: 'rag_stats', arguments: {} }));
    assert.equal(stats.totalDocuments, 1);
    assert.deepEqual(stats.countsByNamespace, { canon: 1 });

    const blocked = await client.callTool({
      name: 'rag_search',
      arguments: { query: 'private', namespaces: ['private:owner'] },
    });
    assert.equal(blocked.isError, true);
    assert.equal(parseToolJson(blocked).error, 'scope_denied');

    const scenesRes = await client.readResource({ uri: 'saul-rag://canon/scenes' });
    const scenesText = 'text' in scenesRes.contents[0]! ? scenesRes.contents[0]!.text : '';
    assert.equal(scenesText.includes('Sandpiper Crossing'), true);
    assert.equal(scenesText.includes('Owner private note'), false);
  } finally {
    await client.close();
    await transport.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('RagEngine.upsert persists text safely even when Embedding endpoint is offline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-offline-embed-'));
  const dbPath = join(dir, 'saul-rag.sqlite');
  const failingFetch: typeof globalThis.fetch = async () => new Response('service unavailable', { status: 503 });
  const engine = new RagEngine({
    dbPath,
    embeddingModel: 'bge-m3',
    fetchImpl: failingFetch,
    ensureCreated: true,
  });

  try {
    const res = await engine.upsert({
      id: 'private:fallback-1',
      namespace: 'private:owner',
      docType: 'private_memory',
      title: '离线保底测试',
      content: '即使 Embedding 服务临时离线也要安全落盘文本行',
    });
    assert.equal(res.ok, true);
    assert.equal(res.vectorized, false);
    const stats = engine.stats();
    assert.equal(stats.totalDocuments, 1);
    assert.equal(stats.totalVectors, 0);
  } finally {
    engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2: SQLite MCP RagEngine degrades gracefully to FTS5/lexical recall when Embedding endpoint is offline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-sqlite-lex-'));
  const dbPath = join(dir, 'saul-rag.sqlite');
  let embedOnline = true;
  const toggleFetch: typeof globalThis.fetch = async (url, init) => {
    if (!embedOnline) throw new Error('ECONNREFUSED');
    return mockEmbedFetch(url, init);
  };
  const engine = new RagEngine({
    dbPath,
    embeddingModel: 'test-embed-64',
    fetchImpl: toggleFetch,
    ensureCreated: true,
  });

  try {
    await engine.upsert({
      id: 'canon:chicanery',
      namespace: 'canon',
      docType: 'iconic_scene',
      title: 'Chicanery 听证会电池陷阱',
      content: 'Jimmy McGill planted a phone battery in Chuck pocket at the 1216 Magna Carta bar hearing.',
    });
    await engine.upsert({
      id: 'private:hotpot',
      namespace: 'private:owner',
      docType: 'private_memory',
      title: 'Owner 周五聚餐',
      content: '阿尔法群约定周五去吃火锅复盘合同条款',
    });

    // Cut Embedding service offline
    embedOnline = false;

    const engRes = await engine.search({
      query: 'Chicanery 1216 Magna Carta',
      namespaces: ['canon'],
    });
    assert.equal(engRes.ok, true);
    if (engRes.ok) {
      assert.equal(engRes.fallbackReason, 'embedding_offline_lexical');
      assert.equal(engRes.hits.length, 1);
      assert.equal(engRes.hits[0]!.id, 'canon:chicanery');
      assert.equal(engRes.hits[0]!.vectorScore, 0);
      assert.ok(engRes.hits[0]!.textScore >= 0.55);
    }

    // Unspaced CJK recall in private:owner must work and stay isolated from canon
    const cjkRes = await engine.search({
      query: '周五 火锅 合同条款',
      namespaces: ['private:owner'],
    });
    assert.equal(cjkRes.ok, true);
    if (cjkRes.ok) {
      assert.equal(cjkRes.fallbackReason, 'embedding_offline_lexical');
      assert.equal(cjkRes.hits.length, 1);
      assert.equal(cjkRes.hits[0]!.id, 'private:hotpot');
    }

    // Unrelated query returns 0 hits even offline
    const unrelated = await engine.search({
      query: '火星太空电梯建造时间表',
      namespaces: ['canon', 'private:owner'],
    });
    assert.equal(unrelated.ok, true);
    if (unrelated.ok) {
      assert.equal(unrelated.fallbackReason, 'embedding_offline_lexical');
      assert.equal(unrelated.hits.length, 0);
    }
  } finally {
    engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2: MCP RagEngine routes to PostgreSQL when SAUL_DB_BACKEND=postgres is configured and falls back to SQLite when unconfigured', async () => {
  // 1. SAUL_DB_BACKEND=postgres without valid PG URL falls back cleanly to SQLite
  const fallbackEngine = new RagEngine({
    dbPath: ':memory:',
    env: { SAUL_DB_BACKEND: 'postgres' },
  });
  assert.equal(fallbackEngine.backend, 'sqlite');
  fallbackEngine.close();

  // 2. SAUL_DB_BACKEND=postgres + valid URL loads PG store via runtime loader and serves all MCP operations
  const pgDocs = new Map<
    string,
    {
      rowid: number;
      id: string;
      namespace: string;
      doc_type: string;
      title: string;
      content: string;
      metadata: Record<string, unknown>;
      hasVector: boolean;
    }
  >();
  const pgMeta = new Map<string, string>();
  let nextRowid = 1;
  let capturedUrl = '';
  let lastSearchHadVector: boolean | undefined;

  class MockPgRagStore implements PgRagStoreLike {
    constructor(opts: { databaseUrl: string }) {
      capturedUrl = opts.databaseUrl;
    }
    async getMeta(key: string) {
      return pgMeta.get(key);
    }
    async getIndexInfo() {
      const docs = [...pgDocs.values()];
      return {
        schemaVersion: '2',
        embeddingModel: pgMeta.get('embedding_model'),
        embeddingDim: pgMeta.get('embedding_dim') ? Number(pgMeta.get('embedding_dim')) : undefined,
        documentCount: docs.length,
        vectorCount: docs.filter((d) => d.hasVector).length,
      };
    }
    async ensureModelCompatible(params: { model: string; dim: number }) {
      pgMeta.set('embedding_model', params.model);
      pgMeta.set('embedding_dim', String(params.dim));
    }
    async getExistingHashMap(namespace?: string) {
      const out = new Map<string, { rowid: number; contentHash: string; hasVector: boolean }>();
      for (const doc of pgDocs.values()) {
        if (namespace && doc.namespace !== namespace) continue;
        out.set(doc.id, { rowid: doc.rowid, contentHash: 'h', hasVector: doc.hasVector });
      }
      return out;
    }
    async upsertDocument(
      doc: { id: string; namespace: string; docType: string; title: string; content: string; metadata?: Record<string, unknown> },
      vector?: ArrayLike<number> | null,
    ) {
      const existing = pgDocs.get(doc.id);
      const rowid = existing?.rowid ?? nextRowid++;
      pgDocs.set(doc.id, {
        rowid,
        id: doc.id,
        namespace: doc.namespace,
        doc_type: doc.docType,
        title: doc.title,
        content: doc.content,
        metadata: doc.metadata ?? {},
        hasVector: Boolean(vector && vector.length > 0),
      });
      return { rowid, created: !existing, vectorized: Boolean(vector && vector.length > 0) };
    }
    async search(params: { queryText?: string; queryVector?: ArrayLike<number>; namespaces: string[] }) {
      lastSearchHadVector = Boolean(params.queryVector && params.queryVector.length > 0);
      const q = String(params.queryText ?? '').toLowerCase();
      return [...pgDocs.values()]
        .filter((d) => params.namespaces.includes(d.namespace))
        .filter((d) => d.title.toLowerCase().includes(q) || d.content.toLowerCase().includes(q))
        .map((d) => ({
          id: d.id,
          namespace: d.namespace,
          docType: d.doc_type,
          title: d.title,
          content: d.content,
          score: 0.88,
          vectorScore: lastSearchHadVector ? 0.9 : 0,
          textScore: 0.8,
          metadata: d.metadata,
        }));
    }
    async forget(params: { namespace: string; query: string }) {
      let removed = 0;
      for (const [id, doc] of pgDocs.entries()) {
        if (doc.namespace === params.namespace && doc.content.includes(params.query)) {
          pgDocs.delete(id);
          removed += 1;
        }
      }
      return removed;
    }
    async listDocuments(namespace?: string) {
      return [...pgDocs.values()].filter((d) => !namespace || d.namespace === namespace);
    }
    async close() {
      // no-op
    }
  }

  let embedOnline = true;
  const engine = new RagEngine({
    dbPath: ':memory:',
    embeddingModel: 'test-embed-64',
    env: {
      SAUL_DB_BACKEND: 'postgres',
      SAUL_DATABASE_URL: 'postgresql://saul:secret@127.0.0.1:54329/saul',
    },
    pgRuntimeLoader: async () => ({ PgRagStore: MockPgRagStore }),
    fetchImpl: async (url, init) => {
      if (!embedOnline) throw new Error('ECONNREFUSED');
      return mockEmbedFetch(url, init);
    },
  });
  assert.equal(engine.backend, 'postgres');

  const server = createSaulRagMcpServer({ engine, scopeMode: 'scoped_full' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-pg-mcp-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const upCanon = parseToolJson(
      await client.callTool({
        name: 'rag_upsert',
        arguments: {
          id: 'canon:pg-1',
          namespace: 'canon',
          docType: 'episode',
          title: 'PG Sandpiper',
          content: 'Sandpiper Crossing unified PostgreSQL canon entry',
        },
      }),
    );
    assert.equal(upCanon.ok, true);
    assert.equal(upCanon.vectorized, true);
    assert.equal(capturedUrl, 'postgresql://saul:secret@127.0.0.1:54329/saul');

    await client.callTool({
      name: 'rag_upsert',
      arguments: {
        id: 'private:pg-1',
        namespace: 'private:owner',
        docType: 'private_memory',
        title: 'PG Owner Note',
        content: 'Owner unified PG private note',
      },
    });

    // Search with embedding offline -> routes to PG lexical fallback cleanly
    embedOnline = false;
    const searchRes = parseToolJson(
      await client.callTool({
        name: 'rag_search',
        arguments: { query: 'Sandpiper', namespaces: ['canon'] },
      }),
    );
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.fallbackReason, 'embedding_offline_lexical');
    assert.equal(lastSearchHadVector, false);
    assert.equal((searchRes.hits as unknown[]).length, 1);

    // Stats & Resources reflect PG store
    const statsJson = parseToolJson(await client.callTool({ name: 'rag_stats', arguments: { namespace: 'canon' } }));
    assert.equal(statsJson.backend, 'postgres');
    assert.equal(statsJson.totalDocuments, 1);
    assert.equal(statsJson.totalVectors, 1);

    const metaRes = await client.readResource({ uri: 'saul-rag://meta' });
    const meta = JSON.parse('text' in metaRes.contents[0]! ? metaRes.contents[0]!.text : '{}') as Record<string, unknown>;
    assert.equal(meta.backend, 'postgres');
    assert.equal(meta.totalDocuments, 2);

    const scenesRes = await client.readResource({ uri: 'saul-rag://canon/scenes' });
    const scenesText = 'text' in scenesRes.contents[0]! ? scenesRes.contents[0]!.text : '';
    assert.match(scenesText, /PG Sandpiper/u);
    assert.doesNotMatch(scenesText, /PG Owner Note/u);

    // Forget private entry via PG
    const forgot = parseToolJson(
      await client.callTool({
        name: 'rag_forget',
        arguments: { namespace: 'private:owner', query: 'Owner unified PG' },
      }),
    );
    assert.equal(forgot.ok, true);
    assert.equal(forgot.removed, 1);
  } finally {
    await client.close();
    await server.close();
    engine.close();
  }
});
