import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  blendCanonRerankScore,
  groupRagNamespace,
  RagEngine,
  rerankCanonCandidates,
  resolveRerankConfig,
} from '../src/index.js';
import { createSaulRagMcpServer } from '../src/server.js';

function makeVec(seed: string, dim = 16): number[] {
  const v = new Float32Array(dim);
  const lower = seed.toLowerCase();
  if (/chicanery|chuck|查克|听证会|电池|1216/u.test(lower)) v[0] = 1;
  if (/bagman|desert|沙漠|保释金|lalo|拉洛/u.test(lower)) v[1] = 1;
  if (/owner|私聊|canary_owner/u.test(lower)) v[2] = 1;
  if (/group|群聊|canary_group/u.test(lower)) v[3] = 1;
  // Shared semantic overlap so mixed searches hit both canon & private/group
  if (/contract|deal|方案|争议|协议/u.test(lower)) v[4] = 0.85;
  for (let i = 5; i < dim; i += 1) {
    const h = createHash('sha256').update(`${lower}:${i}`).digest();
    v[i] = (h[0]! / 255) * 0.05;
  }
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) normSq += v[i]! * v[i]!;
  const norm = Math.sqrt(normSq) || 1;
  return Array.from(v, (x) => x / norm);
}

test('MCP RagEngine enforces ironclad canon-only cloud rerank privacy across private:owner, group:*, and mixed requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-rerank-privacy-'));
  const dbPath = join(dir, 'saul-rag.sqlite');
  const groupNs = groupRagNamespace('agent:saul:whatsapp:group:privacy-test@g.us');
  const ownerCanary = 'OWNER_PRIVATE_CANARY_999';
  const groupCanary = 'GROUP_PRIVATE_CANARY_888';

  const rerankRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];

  const mockEmbedFetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string | string[] };
    const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
    return new Response(
      JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: makeVec(t, 16) })) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const mockRerankFetch: typeof globalThis.fetch = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    rerankRequests.push({ url: String(url), headers, body });
    const docs = Array.isArray(body.documents) ? (body.documents as string[]) : [];
    // Boost the Chicanery doc to rank #1 and demote Bagman
    const results = docs.map((d, index) => ({
      index,
      relevance_score: d.includes('Chicanery') ? 0.96 : 0.42,
    }));
    return new Response(JSON.stringify({ model: 'qwen3-rerank', results }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const engine = new RagEngine({
    dbPath,
    embeddingModel: 'test-embed-16',
    fetchImpl: mockEmbedFetch,
    rerankFetchImpl: mockRerankFetch,
    rerankEnabled: true,
    rerankBaseUrl: 'http://127.0.0.1:20131/v1',
    rerankApiKey: 'bridge-test-key',
    rerankModel: 'qwen3-rerank',
    ensureCreated: true,
  });

  try {
    await engine.upsert({
      id: 'canon:bagman',
      namespace: 'canon',
      docType: 'iconic_scene',
      title: 'Bagman 沙漠争议方案',
      content: 'Bagman desert bail money contract deal 争议 协议 Lalo.',
    });
    await engine.upsert({
      id: 'canon:chicanery',
      namespace: 'canon',
      docType: 'iconic_scene',
      title: 'Chicanery 听证会电池',
      content: 'Chicanery bar hearing battery Chuck McGill 1216 contract deal 争议 协议.',
    });
    await engine.upsert({
      id: 'private:owner:1',
      namespace: 'private:owner',
      docType: 'private_memory',
      title: 'Owner 机密',
      content: `${ownerCanary} contract deal 争议 协议 owner 私聊记录。`,
    });
    await engine.upsert({
      id: 'group:1',
      namespace: groupNs,
      docType: 'group_memory',
      title: '群聊记录',
      content: `${groupCanary} contract deal 争议 协议 群聊讨论。`,
    });

    // 1. private:owner ONLY -> ABSOLUTELY ZERO cloud rerank requests!
    const privOnly = await engine.search({
      query: `${ownerCanary} contract deal 争议`,
      namespaces: ['private:owner'],
      topK: 2,
      minScore: 0.2,
      minVectorScore: 0.2,
    });
    assert.equal(privOnly.ok, true);
    if (privOnly.ok) assert.equal(privOnly.hits.length, 1);
    assert.equal(rerankRequests.length, 0, 'private:owner search must trigger 0 cloud rerank calls');

    // 2. group:* ONLY -> ABSOLUTELY ZERO cloud rerank requests!
    const groupOnly = await engine.search({
      query: `${groupCanary} contract deal 争议`,
      namespaces: [groupNs],
      topK: 2,
      minScore: 0.2,
      minVectorScore: 0.2,
    });
    assert.equal(groupOnly.ok, true);
    if (groupOnly.ok) assert.equal(groupOnly.hits.length, 1);
    assert.equal(rerankRequests.length, 0, 'group:* search must trigger 0 cloud rerank calls');

    // 3. Mixed ['canon', 'private:owner'] -> ONLY canon docs enter cloud rerank; ownerCanary 100% absent!
    const mixedOwner = await engine.search({
      query: 'contract deal 争议 协议',
      namespaces: ['canon', 'private:owner'],
      topK: 5,
      minScore: 0.2,
      minVectorScore: 0.2,
    });
    assert.equal(mixedOwner.ok, true);
    assert.equal(rerankRequests.length, 1);
    const req1 = rerankRequests[0]!;
    assert.equal(req1.headers['X-Saul-Rerank-Namespace'], 'canon');
    assert.equal(JSON.stringify(req1.body).includes(ownerCanary), false, 'private:owner text must NEVER enter rerank body');
    assert.equal(JSON.stringify(req1.body).includes(groupCanary), false, 'group:* text must NEVER enter rerank body');
    if (mixedOwner.ok) {
      assert.equal(mixedOwner.reranked, true);
      assert.equal(mixedOwner.hits[0]?.id, 'canon:chicanery', 'reranker should promote Chicanery to #1');
      assert.ok(mixedOwner.hits.some((h) => h.id === 'private:owner:1'), 'local private:owner hit must still be merged');
    }

    // 4. Mixed ['canon', groupNs] -> groupCanary 100% absent from rerank body!
    const mixedGroup = await engine.search({
      query: 'contract deal 争议 协议',
      namespaces: ['canon', groupNs],
      topK: 5,
      minScore: 0.2,
      minVectorScore: 0.2,
    });
    assert.equal(mixedGroup.ok, true);
    assert.equal(rerankRequests.length, 2);
    const req2 = rerankRequests[1]!;
    assert.equal(JSON.stringify(req2.body).includes(groupCanary), false, 'group:* text must NEVER enter rerank body');
    assert.equal(JSON.stringify(req2.body).includes(ownerCanary), false);

    // 5. Direct defense-in-depth check: passing non-canon or user_document candidate refuses with 0 fetches
    const callsBefore = rerankRequests.length;
    const refusedNs = await rerankCanonCandidates({
      query: 'test',
      candidates: [
        { id: 'x', namespace: 'private:owner', docType: 'private_memory', title: 't', content: ownerCanary, score: 0.8 },
      ],
      config: resolveRerankConfig({ rerankEnabled: true, rerankBaseUrl: 'http://127.0.0.1:20131/v1' }),
      fetchImpl: mockRerankFetch,
    });
    assert.equal(refusedNs.applied, false);
    assert.equal(refusedNs.fallbackReason, 'privacy_refused');
    const refusedDocType = await rerankCanonCandidates({
      query: 'test',
      candidates: [
        { id: 'u', namespace: 'canon', docType: 'user_document', title: 'contract', content: 'NDA', score: 0.8 },
      ],
      config: resolveRerankConfig({ rerankEnabled: true, rerankBaseUrl: 'http://127.0.0.1:20131/v1' }),
      fetchImpl: mockRerankFetch,
    });
    assert.equal(refusedDocType.applied, false);
    assert.equal(refusedDocType.fallbackReason, 'privacy_refused');
    assert.equal(rerankRequests.length, callsBefore, 'privacy_refused must perform 0 fetch calls');

    // 6. MCP resource saul-rag://meta reports non-sensitive rerank status
    const server = createSaulRagMcpServer({ engine, scopeMode: 'canon_readonly' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-rerank-meta', version: '0.1.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const metaRes = await client.readResource({ uri: 'saul-rag://meta' });
      const metaText = 'text' in metaRes.contents[0]! ? metaRes.contents[0]!.text : '';
      const meta = JSON.parse(metaText) as Record<string, unknown>;
      assert.equal(meta.rerankEnabled, true);
      assert.equal(meta.rerankModel, 'qwen3-rerank');
      assert.equal(meta.rerankScope, 'canon_only');
      assert.equal(metaText.includes('bridge-test-key'), false);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('MCP RagEngine gracefully falls back to local hybrid scores on rerank timeout, HTTP 500, and malformed JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-rerank-fallback-'));
  const dbPath = join(dir, 'saul-rag.sqlite');

  const mockEmbedFetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string | string[] };
    const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
    return new Response(
      JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: makeVec(t, 16) })) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  let mode: 'timeout' | 'http500' | 'badjson' = 'http500';
  const flakyRerankFetch: typeof globalThis.fetch = async (_url, init) => {
    if (mode === 'timeout') {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    if (mode === 'http500') {
      return new Response('upstream unavailable', { status: 500 });
    }
    return new Response('not-json', { status: 200 });
  };

  const engine = new RagEngine({
    dbPath,
    embeddingModel: 'test-embed-16',
    fetchImpl: mockEmbedFetch,
    rerankFetchImpl: flakyRerankFetch,
    rerankEnabled: true,
    rerankBaseUrl: 'http://127.0.0.1:20131/v1',
    rerankTimeoutMs: 500,
    ensureCreated: true,
  });

  try {
    await engine.upsert({
      id: 'canon:chicanery',
      namespace: 'canon',
      docType: 'iconic_scene',
      title: 'Chicanery',
      content: 'Chuck McGill battery hearing Chicanery 1216.',
    });

    mode = 'http500';
    const r500 = await engine.search({ query: 'Chuck battery Chicanery', namespaces: ['canon'], minScore: 0.2, minVectorScore: 0.2 });
    assert.equal(r500.ok, true);
    if (r500.ok) {
      assert.equal(r500.hits.length, 1);
      assert.equal(r500.reranked, false);
      assert.equal(r500.rerankFallbackReason, 'http_error');
    }

    mode = 'badjson';
    const rBad = await engine.search({ query: 'Chuck battery Chicanery', namespaces: ['canon'], minScore: 0.2, minVectorScore: 0.2 });
    assert.equal(rBad.ok, true);
    if (rBad.ok) {
      assert.equal(rBad.hits.length, 1);
      assert.equal(rBad.reranked, false);
      assert.equal(rBad.rerankFallbackReason, 'invalid_response');
    }

    mode = 'timeout';
    const rTo = await engine.search({ query: 'Chuck battery Chicanery', namespaces: ['canon'], minScore: 0.2, minVectorScore: 0.2 });
    assert.equal(rTo.ok, true);
    if (rTo.ok) {
      assert.equal(rTo.hits.length, 1);
      assert.equal(rTo.reranked, false);
      assert.equal(rTo.rerankFallbackReason, 'timeout');
    }

    assert.equal(blendCanonRerankScore(0.6, 0.9, 0.65), 0.795);
  } finally {
    engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
