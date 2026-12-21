#!/usr/bin/env node
// Isolated zero-dependency cloud rerank bridge for DashScope qwen3-rerank.
// Strictly restricted to the public `canon` namespace via X-Saul-Rerank-Namespace: canon.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_BODY_BYTES = 128 * 1024;
export const MAX_QUERY_CHARS = 500;
export const MAX_DOCUMENTS = 16;
export const MAX_DOCUMENT_CHARS = 4000;
export const DEFAULT_TIMEOUT_MS = 1800;
export const CACHE_TTL_MS = 5 * 60_000;
export const CACHE_MAX = 128;
export const MAX_CONCURRENCY = 8;
export const DEFAULT_MODEL = 'qwen3-rerank';
export const COMPATIBLE_RERANK_PATH = '/compatible-api/v1/reranks';
export const NATIVE_RERANK_PATH = '/api/v1/services/rerank/text-rerank/text-rerank';
export const DEFAULT_RERANK_URL = `https://dashscope.aliyuncs.com${COMPATIBLE_RERANK_PATH}`;

function errorBody(type, message = type) {
  return { error: { type, message } };
}

function keyDigest(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest();
}

function isAuthorized(authHeader, bridgeKey) {
  if (!bridgeKey) return false;
  const actual = keyDigest(authHeader ?? '');
  const expected = keyDigest(`Bearer ${bridgeKey}`);
  return timingSafeEqual(actual, expected);
}

function readSecret(name) {
  if (process.env[name]) return process.env[name];
  const filePath = process.env[`${name}_FILE`];
  if (filePath) {
    try {
      return readFileSync(filePath, 'utf8').trim();
    } catch {
      return '';
    }
  }
  return '';
}

function hostAllowed(hostname) {
  const host = String(hostname ?? '').toLowerCase();
  return (
    host === 'dashscope.aliyuncs.com' ||
    host === 'dashscope-intl.aliyuncs.com' ||
    host === 'maas.qianwenaiapi.com' ||
    (host.endsWith('.maas.aliyuncs.com') && host.length > '.maas.aliyuncs.com'.length)
  );
}

/** Validate upstream rerank URL against HTTPS, hostname allowlist, and supported DashScope paths. */
export function isAllowedRerankEndpoint(rawUrl) {
  let endpoint;
  try {
    endpoint = new URL(String(rawUrl ?? ''));
  } catch {
    return null;
  }
  if (endpoint.protocol !== 'https:') return null;
  if (endpoint.username || endpoint.password) return null;
  if ((endpoint.port && endpoint.port !== '443') || endpoint.search || endpoint.hash) return null;
  if (!hostAllowed(endpoint.hostname)) return null;
  if (endpoint.pathname !== COMPATIBLE_RERANK_PATH && endpoint.pathname !== NATIVE_RERANK_PATH) {
    return null;
  }
  return endpoint;
}

function readBounded(req, limit) {
  return new Promise((resolveBuf, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        settled = true;
        reject(new Error('too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBuf(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function latencySummary(samples) {
  if (!samples.length) return { p50: 0, p95: 0, max: 0, sampleCount: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  return { p50: pick(50), p95: pick(95), max: sorted[sorted.length - 1], sampleCount: sorted.length };
}

/** Normalize OpenAI-compatible or native DashScope rerank responses into bounded results. */
export function normalizeRerankResults(payload, docCount, topN) {
  const rawResults = Array.isArray(payload?.output?.results)
    ? payload.output.results
    : Array.isArray(payload?.results)
      ? payload.results
      : null;
  if (!rawResults) return null;

  const seen = new Set();
  const normalized = [];
  for (const item of rawResults) {
    if (!item || typeof item !== 'object') return null;
    const index = item.index;
    const score = item.relevance_score;
    if (!Number.isInteger(index) || index < 0 || index >= docCount) return null;
    if (typeof score !== 'number' || !Number.isFinite(score)) return null;
    if (seen.has(index)) continue;
    seen.add(index);
    const clampedScore = Math.max(0, Math.min(1, Number(score.toFixed(6))));
    normalized.push({ index, relevance_score: clampedScore });
  }
  if (!normalized.length) return null;
  normalized.sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
  return normalized.slice(0, topN);
}

function validateRequestBody(raw, defaultModel) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'invalid_request_body' };
  }
  const reqModel = raw.model === undefined ? defaultModel : raw.model;
  if (typeof reqModel !== 'string' || !reqModel.trim() || reqModel.trim().length > 80) {
    return { error: 'invalid_model' };
  }
  const model = reqModel.trim();
  if (model !== defaultModel) {
    return { error: 'unknown_model' };
  }
  if (typeof raw.query !== 'string') return { error: 'invalid_query' };
  const query = raw.query.trim();
  if (query.length < 1 || query.length > MAX_QUERY_CHARS) {
    return { error: 'invalid_query_length' };
  }
  if (!Array.isArray(raw.documents) || raw.documents.length < 1 || raw.documents.length > MAX_DOCUMENTS) {
    return { error: 'invalid_documents' };
  }
  const documents = [];
  for (const doc of raw.documents) {
    if (typeof doc !== 'string' || doc.length > MAX_DOCUMENT_CHARS) {
      return { error: 'invalid_document_entry' };
    }
    documents.push(doc);
  }
  let topN = documents.length;
  if (raw.top_n !== undefined) {
    if (!Number.isInteger(raw.top_n) || raw.top_n < 1) {
      return { error: 'invalid_top_n' };
    }
    topN = Math.min(raw.top_n, documents.length);
  }
  return { model, query, documents, topN };
}

function buildUpstreamPayload(endpoint, { model, query, documents, topN }) {
  if (endpoint.pathname === NATIVE_RERANK_PATH) {
    return {
      model,
      input: { query, documents },
      parameters: { return_documents: false, top_n: topN },
    };
  }
  return {
    model,
    query,
    documents,
    top_n: topN,
    return_documents: false,
  };
}

/** Create the isolated canon-only rerank HTTP server. */
export function createRerankServer({
  bridgeKey,
  upstreamKey,
  upstreamUrl = process.env.SAUL_DASHSCOPE_RERANK_URL || DEFAULT_RERANK_URL,
  model = process.env.SAUL_RERANK_MODEL || DEFAULT_MODEL,
  timeoutMs = Number(process.env.SAUL_RERANK_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
  fetchFn = fetch,
  nowFn = () => Date.now(),
  log = console.info,
} = {}) {
  const endpoint = isAllowedRerankEndpoint(upstreamUrl);
  if (!endpoint) throw new Error('invalid_rerank_endpoint');
  if (!bridgeKey) throw new Error('missing_bridge_key');
  if (!upstreamKey) throw new Error('missing_upstream_key');

  const safeTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(200, Math.min(15_000, Math.round(timeoutMs))) : DEFAULT_TIMEOUT_MS;
  const cache = new Map();
  const inFlight = new Map();
  const latencies = [];
  const stats = {
    requestsTotal: 0,
    okTotal: 0,
    errorTotal: 0,
    deniedNamespaceTotal: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheCoalesced: 0,
    errorBuckets: {},
  };

  function recordMetric(status, outcome, cacheState, ms) {
    stats.requestsTotal += 1;
    if (status === 200) stats.okTotal += 1;
    else {
      stats.errorTotal += 1;
      const bucket = String(outcome || 'error');
      stats.errorBuckets[bucket] = (stats.errorBuckets[bucket] || 0) + 1;
    }
    if (cacheState === 'hit') stats.cacheHits += 1;
    else if (cacheState === 'miss') stats.cacheMisses += 1;
    else if (cacheState === 'coalesced') stats.cacheCoalesced += 1;
    latencies.push(Math.max(0, ms));
    if (latencies.length > 256) latencies.shift();
  }

  return createServer(async (req, res) => {
    const started = nowFn();
    let requestHash = 'none';
    let docCount = 0;
    let cacheState = 'none';
    let nsLabel = 'missing';

    const send = (status, body) => {
      const outcome = status === 200 ? 'ok' : body?.error?.type || 'error';
      const ms = Math.max(0, nowFn() - started);
      const buf = Buffer.from(JSON.stringify(body), 'utf8');
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': buf.length,
        'cache-control': 'no-store',
      });
      res.end(buf);
      if (req.url !== '/healthz') {
        recordMetric(status, outcome, cacheState, ms);
        log(JSON.stringify({ request: requestHash, namespace: nsLabel, docCount, cacheState, outcome, ms }));
      }
    };

    if (req.method === 'GET' && req.url === '/healthz') {
      const lookups = stats.cacheHits + stats.cacheMisses + stats.cacheCoalesced;
      return send(200, {
        status: 'ready',
        model,
        cacheSize: cache.size,
        metrics: {
          requestsTotal: stats.requestsTotal,
          okTotal: stats.okTotal,
          errorTotal: stats.errorTotal,
          deniedNamespaceTotal: stats.deniedNamespaceTotal,
          cacheHits: stats.cacheHits,
          cacheMisses: stats.cacheMisses,
          cacheCoalesced: stats.cacheCoalesced,
          cacheHitRate: lookups > 0 ? Number(((stats.cacheHits + stats.cacheCoalesced) / lookups).toFixed(4)) : 0,
          errorBuckets: stats.errorBuckets,
          latencyMs: latencySummary(latencies),
        },
      });
    }

    if (req.method !== 'POST' || req.url !== '/v1/reranks') {
      return send(404, errorBody('not_found'));
    }

    if (!isAuthorized(req.headers.authorization, bridgeKey)) {
      return send(401, errorBody('unauthorized'));
    }

    // Iron-clad namespace privacy guard: reject anything other than exact `canon` before reading body or calling upstream.
    const nsHeader = req.headers['x-saul-rerank-namespace'];
    const nsValue = Array.isArray(nsHeader) ? '' : String(nsHeader ?? '').trim();
    if (nsValue !== 'canon') {
      nsLabel = nsValue ? 'denied' : 'missing';
      stats.deniedNamespaceTotal += 1;
      return send(403, errorBody('scope_denied', 'cloud rerank is strictly restricted to public canon namespace'));
    }
    nsLabel = 'canon';

    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return send(415, errorBody('unsupported_media_type', 'expected application/json'));
    }

    const declaredLength = req.headers['content-length'];
    if (declaredLength !== undefined) {
      const len = Number(declaredLength);
      if (!Number.isInteger(len) || len < 0 || len > MAX_BODY_BYTES) {
        return send(413, errorBody('payload_too_large'));
      }
    }

    let parsedBody;
    try {
      const rawBuf = await readBounded(req, MAX_BODY_BYTES);
      parsedBody = JSON.parse(rawBuf.toString('utf8'));
    } catch (err) {
      if (err?.message === 'too_large') {
        return send(413, errorBody('payload_too_large'));
      }
      return send(400, errorBody('invalid_json'));
    }

    const validated = validateRequestBody(parsedBody, model);
    if (validated.error) {
      return send(400, errorBody(validated.error));
    }
    docCount = validated.documents.length;

    const cacheKey = createHash('sha256')
      .update(JSON.stringify([validated.model, validated.query, validated.documents, validated.topN]), 'utf8')
      .digest('hex');
    requestHash = cacheKey.slice(0, 12);

    const cached = cache.get(cacheKey);
    if (cached && nowFn() - cached.at < CACHE_TTL_MS) {
      // Refresh LRU position.
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      cacheState = 'hit';
      return send(200, cached.body);
    }
    if (cached) cache.delete(cacheKey);

    if (inFlight.has(cacheKey)) {
      cacheState = 'coalesced';
      const out = await inFlight.get(cacheKey);
      return send(out.status, out.body);
    }

    if (inFlight.size >= MAX_CONCURRENCY) {
      return send(503, errorBody('provider_unavailable'));
    }

    cacheState = 'miss';
    const task = (async () => {
      try {
        const upstreamRes = await fetchFn(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(safeTimeoutMs),
          headers: {
            authorization: `Bearer ${upstreamKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(buildUpstreamPayload(endpoint, validated)),
        });
        if (!upstreamRes.ok) {
          const status = upstreamRes.status === 429 || upstreamRes.status >= 500 ? 503 : 502;
          return { status, body: errorBody('provider_unavailable') };
        }
        let payload;
        try {
          payload = await upstreamRes.json();
        } catch {
          return { status: 502, body: errorBody('invalid_upstream_response') };
        }
        const results = normalizeRerankResults(payload, validated.documents.length, validated.topN);
        if (!results) {
          return { status: 502, body: errorBody('invalid_upstream_response') };
        }
        return {
          status: 200,
          body: {
            model: typeof payload?.model === 'string' && payload.model.trim() ? payload.model.trim() : validated.model,
            results,
          },
        };
      } catch (err) {
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        return {
          status: isTimeout ? 504 : 503,
          body: errorBody(isTimeout ? 'timeout' : 'provider_unavailable'),
        };
      }
    })();

    inFlight.set(cacheKey, task);
    try {
      const out = await task;
      if (out.status === 200) {
        cache.set(cacheKey, { body: out.body, at: nowFn() });
        while (cache.size > CACHE_MAX) {
          cache.delete(cache.keys().next().value);
        }
      }
      return send(out.status, out.body);
    } finally {
      inFlight.delete(cacheKey);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.SAUL_RERANK_BRIDGE_PORT || 20131);
  const host = process.env.SAUL_RERANK_BRIDGE_HOST || '0.0.0.0';
  try {
    const server = createRerankServer({
      bridgeKey: readSecret('SAUL_RERANK_BRIDGE_KEY'),
      upstreamKey: readSecret('SAUL_DASHSCOPE_API_KEY'),
      upstreamUrl: process.env.SAUL_DASHSCOPE_RERANK_URL || DEFAULT_RERANK_URL,
      model: process.env.SAUL_RERANK_MODEL || DEFAULT_MODEL,
      timeoutMs: Number(process.env.SAUL_RERANK_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
    });
    server.listen(port, host, () => console.info(`saul rerank bridge listening host=${host} port=${port}`));
  } catch (err) {
    console.error(`saul rerank bridge unavailable reason=${err?.message || 'error'}`);
    process.exitCode = 1;
  }
}
