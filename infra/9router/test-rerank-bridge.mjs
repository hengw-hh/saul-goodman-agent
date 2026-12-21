import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import {
  CACHE_MAX,
  COMPATIBLE_RERANK_PATH,
  NATIVE_RERANK_PATH,
  createRerankServer,
  isAllowedRerankEndpoint,
} from './rerank-bridge.mjs';

const BRIDGE_KEY = 'rerank-bridge-secret-value-long-enough-12345';
const UPSTREAM_KEY = 'dashscope-upstream-secret-value-long-enough-99999';

async function startFixture(options = {}) {
  const server = createRerankServer({
    bridgeKey: BRIDGE_KEY,
    upstreamKey: UPSTREAM_KEY,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          model: 'qwen3-rerank',
          results: [
            { index: 1, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.42 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    log: () => {},
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, close: () => new Promise((resolve) => server.close(resolve)) };
}

function postRerank(base, { key = BRIDGE_KEY, namespace = 'canon', body, headers = {} } = {}) {
  const reqHeaders = { 'content-type': 'application/json', ...headers };
  if (key !== null) reqHeaders.authorization = `Bearer ${key}`;
  if (namespace !== null) reqHeaders['x-saul-rerank-namespace'] = namespace;
  return fetch(`${base}/v1/reranks`, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(
      body ?? {
        model: 'qwen3-rerank',
        query: 'Chicanery bar hearing battery',
        documents: ['Desert bagman scene', 'Chuck McGill bar hearing battery pocket'],
        top_n: 2,
      },
    ),
  });
}

test('SSRF endpoint allowlist permits only approved DashScope HTTPS rerank endpoints', () => {
  assert.ok(isAllowedRerankEndpoint(`https://dashscope.aliyuncs.com${COMPATIBLE_RERANK_PATH}`));
  assert.ok(isAllowedRerankEndpoint(`https://dashscope-intl.aliyuncs.com${COMPATIBLE_RERANK_PATH}`));
  assert.ok(isAllowedRerankEndpoint(`https://dashscope.aliyuncs.com${NATIVE_RERANK_PATH}`));
  assert.ok(isAllowedRerankEndpoint(`https://maas.qianwenaiapi.com${COMPATIBLE_RERANK_PATH}`));
  assert.ok(isAllowedRerankEndpoint(`https://tenant.maas.aliyuncs.com${COMPATIBLE_RERANK_PATH}`));

  assert.equal(isAllowedRerankEndpoint(`http://dashscope.aliyuncs.com${COMPATIBLE_RERANK_PATH}`), null);
  assert.equal(isAllowedRerankEndpoint(`https://evil.example.com${COMPATIBLE_RERANK_PATH}`), null);
  assert.equal(isAllowedRerankEndpoint('https://127.0.0.1:8080/compatible-api/v1/reranks'), null);
  assert.equal(isAllowedRerankEndpoint('https://dashscope.aliyuncs.com/other/path'), null);
  assert.equal(isAllowedRerankEndpoint(`https://user:pass@dashscope.aliyuncs.com${COMPATIBLE_RERANK_PATH}`), null);
  assert.equal(isAllowedRerankEndpoint(`https://dashscope.aliyuncs.com:8443${COMPATIBLE_RERANK_PATH}`), null);
  assert.equal(isAllowedRerankEndpoint(`https://dashscope.aliyuncs.com${COMPATIBLE_RERANK_PATH}?key=leak`), null);
  assert.equal(isAllowedRerankEndpoint(`https://dashscope.aliyuncs.com${COMPATIBLE_RERANK_PATH}#frag`), null);

  assert.throws(
    () =>
      createRerankServer({
        bridgeKey: BRIDGE_KEY,
        upstreamKey: UPSTREAM_KEY,
        upstreamUrl: 'https://evil.example.com/compatible-api/v1/reranks',
      }),
    /invalid_rerank_endpoint/,
  );
});

test('auth guard, hard canon namespace 403, payload validation, and zero-plaintext logging', async () => {
  const logs = [];
  let upstreamCalls = 0;
  const fixture = await startFixture({
    log: (line) => logs.push(line),
    fetchFn: async (_url, init) => {
      upstreamCalls += 1;
      const sent = JSON.parse(String(init?.body ?? '{}'));
      assert.equal(sent.return_documents, false);
      assert.equal(init.redirect, 'error');
      return new Response(
        JSON.stringify({
          model: 'qwen3-rerank',
          results: [
            { index: 1, relevance_score: 0.94 },
            { index: 0, relevance_score: 0.25 },
          ],
        }),
        { status: 200 },
      );
    },
  });
  try {
    assert.equal((await postRerank(fixture.base, { key: 'wrong-key' })).status, 401);
    assert.equal((await postRerank(fixture.base, { key: null })).status, 401);

    // Privacy hard guard: missing or non-canon namespace MUST return 403 and make 0 upstream calls.
    for (const badNs of [null, '', 'private:owner', 'group:0123456789abcdef', 'CANON', 'canon,private:owner']) {
      const r = await postRerank(fixture.base, { namespace: badNs });
      assert.equal(r.status, 403, `namespace=${badNs} should be denied`);
      const body = await r.json();
      assert.equal(body.error.type, 'scope_denied');
    }
    assert.equal(upstreamCalls, 0);

    // Payload cap (> 128 KiB) -> 413
    const huge = await postRerank(fixture.base, {
      body: {
        query: 'x'.repeat(200),
        documents: Array.from({ length: 16 }, () => 'a'.repeat(4000)),
        padding: 'z'.repeat(100_000),
      },
    });
    assert.equal(huge.status, 413);

    // Invalid schema -> 400
    assert.equal((await postRerank(fixture.base, { body: { query: '', documents: ['a'] } })).status, 400);
    assert.equal((await postRerank(fixture.base, { body: { query: 'q', documents: [] } })).status, 400);
    assert.equal((await postRerank(fixture.base, { body: { query: 'q', documents: Array(17).fill('a') } })).status, 400);
    assert.equal((await postRerank(fixture.base, { body: { query: 'q', documents: ['a'], model: 'other' } })).status, 400);

    // Valid canon request -> 200
    const secretQuery = 'Chicanery UNIQUE_QUERY_TEXT_CANARY_777';
    const secretDoc = 'Chuck McGill UNIQUE_DOC_TEXT_CANARY_888';
    const ok = await postRerank(fixture.base, {
      body: { query: secretQuery, documents: ['other doc', secretDoc], top_n: 2 },
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.model, 'qwen3-rerank');
    assert.deepEqual(data.results, [
      { index: 1, relevance_score: 0.94 },
      { index: 0, relevance_score: 0.25 },
    ]);
    assert.equal(upstreamCalls, 1);

    // Verify logs never contain secrets, queries, or documents.
    for (const line of logs) {
      assert.ok(!line.includes(BRIDGE_KEY));
      assert.ok(!line.includes(UPSTREAM_KEY));
      assert.ok(!line.includes('UNIQUE_QUERY_TEXT_CANARY_777'));
      assert.ok(!line.includes('UNIQUE_DOC_TEXT_CANARY_888'));
    }

    const health = await (await fetch(`${fixture.base}/healthz`)).json();
    assert.equal(health.status, 'ready');
    assert.equal(health.metrics.deniedNamespaceTotal, 6);
    assert.equal(health.metrics.okTotal, 1);
  } finally {
    await fixture.close();
  }
});

test('supports native DashScope text-rerank path and normalizes output.results', async () => {
  let capturedBody;
  const fixture = await startFixture({
    upstreamUrl: `https://dashscope.aliyuncs.com${NATIVE_RERANK_PATH}`,
    fetchFn: async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          output: {
            results: [
              { index: 0, relevance_score: 0.12 },
              { index: 1, relevance_score: 0.88 },
            ],
          },
        }),
        { status: 200 },
      );
    },
  });
  try {
    const res = await postRerank(fixture.base, {
      body: { query: 'Sandpiper RICO', documents: ['doc A', 'doc B'], top_n: 2 },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(capturedBody, {
      model: 'qwen3-rerank',
      input: { query: 'Sandpiper RICO', documents: ['doc A', 'doc B'] },
      parameters: { return_documents: false, top_n: 2 },
    });
    const data = await res.json();
    assert.deepEqual(data.results, [
      { index: 1, relevance_score: 0.88 },
      { index: 0, relevance_score: 0.12 },
    ]);
  } finally {
    await fixture.close();
  }
});

test('LRU cache hit, in-flight coalescing, concurrency cap, and timeout 504', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fixture = await startFixture({
    fetchFn: async () => {
      calls += 1;
      await gate;
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.77 }] }), { status: 200 });
    },
  });
  try {
    const reqBody = { query: 'Bagman', documents: ['desert bail money'], top_n: 1 };
    const p1 = postRerank(fixture.base, { body: reqBody });
    const p2 = postRerank(fixture.base, { body: reqBody });
    await new Promise((r) => setTimeout(r, 25));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(calls, 1);

    // Subsequent identical request hits cache
    const r3 = await postRerank(fixture.base, { body: reqBody });
    assert.equal(r3.status, 200);
    assert.equal(calls, 1);

    const health = await (await fetch(`${fixture.base}/healthz`)).json();
    assert.equal(health.metrics.cacheHits, 1);
    assert.equal(health.metrics.cacheCoalesced, 1);
    assert.equal(health.metrics.cacheMisses, 1);
    assert.ok(health.cacheSize <= CACHE_MAX);
  } finally {
    release?.();
    await fixture.close();
  }

  // Timeout -> 504
  const slowFixture = await startFixture({
    timeoutMs: 250,
    fetchFn: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'TimeoutError';
          reject(err);
        });
      }),
  });
  try {
    const res = await postRerank(slowFixture.base);
    assert.equal(res.status, 504);
    assert.equal((await res.json()).error.type, 'timeout');
  } finally {
    await slowFixture.close();
  }
});

test('concurrency limit caps unique upstream requests at 8', async () => {
  let unblock;
  let markReady;
  const gate = new Promise((r) => {
    unblock = r;
  });
  const eightReady = new Promise((r) => {
    markReady = r;
  });
  let started = 0;
  const fixture = await startFixture({
    fetchFn: async () => {
      started += 1;
      if (started === 8) markReady();
      await gate;
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.5 }] }), { status: 200 });
    },
  });
  try {
    const pending = Array.from({ length: 9 }, (_, i) =>
      postRerank(fixture.base, { body: { query: `unique-query-${i}`, documents: [`doc-${i}`], top_n: 1 } }),
    );
    await eightReady;
    await new Promise((r) => setTimeout(r, 25));
    unblock();
    const responses = await Promise.all(pending);
    assert.equal(responses.filter((r) => r.status === 503).length, 1);
    assert.equal(responses.filter((r) => r.status === 200).length, 8);
    assert.equal(started, 8);
  } finally {
    unblock?.();
    await fixture.close();
  }
});
