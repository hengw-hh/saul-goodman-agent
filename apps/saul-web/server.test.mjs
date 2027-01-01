// node --test apps/saul-web/server.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSaulWebServer, parseEnvFile, redact, SECURITY_HEADERS } from './server.mjs';

const TOKEN = 'test-gateway-token-1234567890abcdef';
const FILE_TOKEN = 'file-token-from-infra-env-0987654321';

/** Mock OpenClaw gateway. `mode` is switched per test. */
const upstream = { mode: 'ok', requests: [], healthy: true };
let mockServer;
let mockUrl;
let tmp;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'saul-web-test-'));
  mockServer = createServer(async (req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(upstream.healthy ? 200 : 503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: upstream.healthy }));
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      for await (const c of req) raw += c;
      upstream.requests.push({ headers: req.headers, body: JSON.parse(raw) });
      const auth = req.headers.authorization ?? '';
      switch (upstream.mode) {
        case 'unauthorized':
          res.writeHead(401, { 'Content-Type': 'application/json' });
          // Deliberately echo the credential to prove the proxy redacts it.
          return res.end(JSON.stringify({ error: { message: `invalid token: ${auth}` } }));
        case 'no-key':
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: '9Router provider error: API key not configured' } }));
        case 'boom':
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          return res.end('internal kaboom');
        default: {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const parts = ['S’all ', 'good, ', 'man.'];
          for (const p of parts) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
            await new Promise((r) => setTimeout(r, 5));
          }
          res.write('data: [DONE]\n\n');
          return res.end();
        }
      }
    }
    res.writeHead(404);
    res.end();
  });
  mockUrl = `http://127.0.0.1:${await listen(mockServer)}`;
});

after(async () => {
  await close(mockServer);
  rmSync(tmp, { recursive: true, force: true });
});

/** Start a Saul Web instance with injected config; returns base URL + stop(). */
async function startApp(opts = {}) {
  const server = createSaulWebServer({ env: {}, envFile: null, openclawUrl: mockUrl, port: 18800, healthTimeoutMs: 800, ...opts });
  const port = await listen(server);
  return { base: `http://127.0.0.1:${port}`, stop: () => close(server) };
}

function chat(base, body, headers = {}) {
  return fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const MSGS = [{ role: 'user', content: '房东扣我押金' }];

function assertSecurityHeaders(res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(res.headers.get(k), v, `header ${k}`);
  }
}

test('serves index.html with security headers and Saul branding', async () => {
  const app = await startApp({ token: TOKEN });
  try {
    const res = await fetch(`${app.base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assertSecurityHeaders(res);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    const html = await res.text();
    assert.match(html, /LAW OFFICES OF SAUL GOODMAN/);
    assert.match(html, /\(505\) 503-4455/);
    assert.match(html, /Cucumber Water/);
    assert.ok(!html.includes(TOKEN));
    // no inline scripts (CSP-compatible)
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'no inline <script>');
  } finally {
    await app.stop();
  }
});

test('serves every referenced asset with the right MIME type (no 404s)', async () => {
  const app = await startApp();
  try {
    const assets = {
      '/styles.css': /text\/css/,
      '/app.js': /javascript/,
      '/markdown.js': /javascript/,
      '/demo.js': /javascript/,
      '/store.js': /javascript/,
      '/favicon.svg': /image\/svg\+xml/,
    };
    for (const [path, type] of Object.entries(assets)) {
      const res = await fetch(`${app.base}${path}`);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type'), type, path);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      await res.arrayBuffer();
    }
    // JS modules must import only files that exist
    const appJs = await (await fetch(`${app.base}/app.js`)).text();
    for (const m of appJs.matchAll(/from '\.\/([\w.-]+)'/g)) {
      const r = await fetch(`${app.base}/${m[1]}`);
      assert.equal(r.status, 200, `import ${m[1]}`);
      await r.arrayBuffer();
    }
  } finally {
    await app.stop();
  }
});

test('blocks path traversal and unknown files', async () => {
  const app = await startApp();
  try {
    for (const p of ['/../server.mjs', '/%2e%2e/server.mjs', '/..%5cserver.mjs', '/nope.txt']) {
      const res = await fetch(`${app.base}${p}`);
      assert.equal(res.status, 404, p);
      const text = await res.text();
      assert.ok(!text.includes('createSaulWebServer'), `leaked source via ${p}`);
    }
    const bad = await fetch(`${app.base}/%E0%A4%A`);
    assert.equal(bad.status, 400);
    await bad.text();
  } finally {
    await app.stop();
  }
});

test('GET /api/health reports gateway up without leaking the token', async () => {
  upstream.healthy = true;
  const app = await startApp({ token: TOKEN, modelConfigured: true });
  try {
    const res = await fetch(`${app.base}/api/health`);
    assert.equal(res.status, 200);
    assertSecurityHeaders(res);
    const text = await res.text();
    assert.ok(!text.includes(TOKEN), 'token must not appear in health body');
    const json = JSON.parse(text);
    assert.equal(json.ok, true);
    assert.equal(json.gatewayOk, true);
    assert.equal(json.modelConfigured, true);
    assert.equal(json.tokenConfigured, true);
    assert.equal(json.port, 18800);
    for (const v of res.headers.values()) assert.ok(!v.includes(TOKEN));
  } finally {
    await app.stop();
  }
});

test('GET /api/health reports gateway down (unhealthy and unreachable)', async () => {
  upstream.healthy = false;
  let app = await startApp({ modelConfigured: false });
  try {
    const json = await (await fetch(`${app.base}/api/health`)).json();
    assert.equal(json.gatewayOk, false);
    assert.equal(json.modelConfigured, false);
    assert.equal(json.tokenConfigured, false);
  } finally {
    upstream.healthy = true;
    await app.stop();
  }
  app = await startApp({ openclawUrl: 'http://127.0.0.1:1' });
  try {
    const json = await (await fetch(`${app.base}/api/health`)).json();
    assert.equal(json.ok, true);
    assert.equal(json.gatewayOk, false);
  } finally {
    await app.stop();
  }
});

test('POST /api/chat proxies SSE stream with bearer token, session key and fixed body', async () => {
  upstream.mode = 'ok';
  upstream.requests = [];
  const app = await startApp({ token: TOKEN });
  try {
    const res = await chat(app.base, { sessionKey: 'agent:saul:web:case:abc123', messages: MSGS, model: 'evil', stream: false });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assertSecurityHeaders(res);
    const text = await res.text();
    const deltas = [...text.matchAll(/^data: (.+)$/gm)]
      .map((m) => m[1])
      .filter((d) => d !== '[DONE]')
      .map((d) => JSON.parse(d).choices[0].delta.content);
    assert.equal(deltas.join(''), 'S’all good, man.');
    assert.match(text, /data: \[DONE\]/);
    assert.ok(!text.includes(TOKEN));

    const seen = upstream.requests.at(-1);
    assert.equal(seen.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(seen.headers['x-openclaw-session-key'], 'agent:saul:web:case:abc123');
    assert.deepEqual(seen.body, { model: 'openclaw', stream: true, messages: MSGS });
  } finally {
    await app.stop();
  }
});

test('POST /api/chat defaults session key to agent:main:main', async () => {
  upstream.mode = 'ok';
  const app = await startApp({ token: TOKEN });
  try {
    const res = await chat(app.base, { messages: MSGS });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(upstream.requests.at(-1).headers['x-openclaw-session-key'], 'agent:main:main');
  } finally {
    await app.stop();
  }
});

test('token resolution: env > infra/.env, and x-saul-gateway-token header overrides', async () => {
  upstream.mode = 'ok';
  const envFile = join(tmp, '.env');
  writeFileSync(envFile, `# comment\nOPENCLAW_GATEWAY_TOKEN="${FILE_TOKEN}"\nSAUL_9ROUTER_API_KEY=\n`);

  let app = await startApp({ envFile });
  try {
    await (await chat(app.base, { messages: MSGS })).text();
    assert.equal(upstream.requests.at(-1).headers.authorization, `Bearer ${FILE_TOKEN}`);
    const health = await (await fetch(`${app.base}/api/health`)).json();
    assert.equal(health.tokenConfigured, true);
    assert.equal(health.modelConfigured, false);

    await (await chat(app.base, { messages: MSGS }, { 'x-saul-gateway-token': 'header-override-token' })).text();
    assert.equal(upstream.requests.at(-1).headers.authorization, 'Bearer header-override-token');
  } finally {
    await app.stop();
  }

  app = await startApp({ envFile, env: { OPENCLAW_GATEWAY_TOKEN: TOKEN } });
  try {
    await (await chat(app.base, { messages: MSGS })).text();
    assert.equal(upstream.requests.at(-1).headers.authorization, `Bearer ${TOKEN}`);
  } finally {
    await app.stop();
  }
});

test('placeholder token from .env.example is treated as missing → friendly 503', async () => {
  const envFile = join(tmp, '.env.placeholder');
  writeFileSync(envFile, 'OPENCLAW_GATEWAY_TOKEN=replace-via-init-saul\n');
  const app = await startApp({ envFile });
  try {
    const res = await chat(app.base, { messages: MSGS });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.error.code, 'gateway_token_missing');
    assert.match(json.error.message, /演示模式/);
  } finally {
    await app.stop();
  }
});

test('upstream 401 → 401 JSON, credential redacted from detail', async () => {
  upstream.mode = 'unauthorized';
  const app = await startApp({ token: TOKEN });
  try {
    const res = await chat(app.base, { messages: MSGS });
    assert.equal(res.status, 401);
    const text = await res.text();
    assert.ok(!text.includes(TOKEN), 'token must be redacted');
    const json = JSON.parse(text);
    assert.equal(json.error.code, 'gateway_unauthorized');
    assert.equal(json.error.upstreamStatus, 401);
    assert.match(json.error.detail, /\[REDACTED\]/);
  } finally {
    upstream.mode = 'ok';
    await app.stop();
  }
});

test('upstream 500 about missing 9Router key → model_not_configured (502)', async () => {
  upstream.mode = 'no-key';
  const app = await startApp({ token: TOKEN });
  try {
    const res = await chat(app.base, { messages: MSGS });
    assert.equal(res.status, 502);
    const json = await res.json();
    assert.equal(json.error.code, 'model_not_configured');
    assert.match(json.error.message, /SAUL_9ROUTER_API_KEY/);
  } finally {
    upstream.mode = 'ok';
    await app.stop();
  }
});

test('upstream generic 500 → gateway_error (502) and server keeps serving', async () => {
  upstream.mode = 'boom';
  const app = await startApp({ token: TOKEN });
  try {
    const res = await chat(app.base, { messages: MSGS });
    assert.equal(res.status, 502);
    const json = await res.json();
    assert.equal(json.error.code, 'gateway_error');
    assert.equal(json.error.detail, 'internal kaboom');
    upstream.mode = 'ok';
    const again = await fetch(`${app.base}/api/health`);
    assert.equal(again.status, 200);
    await again.text();
  } finally {
    upstream.mode = 'ok';
    await app.stop();
  }
});

test('unreachable gateway → 502 gateway_unreachable', async () => {
  const app = await startApp({ token: TOKEN, openclawUrl: 'http://127.0.0.1:1' });
  try {
    const res = await chat(app.base, { messages: MSGS });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'gateway_unreachable');
  } finally {
    await app.stop();
  }
});

test('input validation: bad JSON, bad messages, bad session key, wrong method', async () => {
  const app = await startApp({ token: TOKEN });
  try {
    let res = await chat(app.base, '{not json');
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'invalid_json');

    res = await chat(app.base, { messages: [] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'invalid_messages');

    res = await chat(app.base, { messages: [{ role: 'tool', content: 'x' }] });
    assert.equal(res.status, 400);
    await res.text();

    res = await chat(app.base, { messages: MSGS, sessionKey: 'agent:main:main\r\nX-Evil: 1' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'invalid_session_key');

    res = await fetch(`${app.base}/api/chat`);
    assert.equal(res.status, 405);
    await res.text();

    res = await fetch(`${app.base}/api/unknown`);
    assert.equal(res.status, 404);
    await res.text();
  } finally {
    await app.stop();
  }
});

test('cross-origin browser POST is refused (token is injected server-side)', async () => {
  upstream.requests = [];
  const app = await startApp({ token: TOKEN });
  try {
    const res = await chat(app.base, { messages: MSGS }, { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'cross_origin_forbidden');
    assert.equal(upstream.requests.length, 0, 'must not reach upstream');

    const same = await chat(app.base, { messages: MSGS }, { Origin: app.base });
    assert.equal(same.status, 200);
    await same.text();
  } finally {
    await app.stop();
  }
});

test('helpers: parseEnvFile and redact', () => {
  assert.deepEqual(parseEnvFile('A=1\n# x\nexport B="two"\nC=\'3\'\nbad\n'), { A: '1', B: 'two', C: '3' });
  const out = redact(`token ${TOKEN} Bearer abcdefghijkl sk-ABCDEFGHIJKLMNOP`, [TOKEN]);
  assert.ok(!out.includes(TOKEN));
  assert.ok(!out.includes('abcdefghijkl'));
  assert.ok(!out.includes('ABCDEFGHIJKLMNOP'));
});

test('GET /api/metrics returns empty summary when DB missing, aggregates spans safely, and blocks cross-origin', async () => {
  const missingDb = join(tmp, 'no-such-telemetry.sqlite');
  let app = await startApp({ token: TOKEN, telemetryDbPath: missingDb });
  try {
    const emptyRes = await fetch(`${app.base}/api/metrics`);
    assert.equal(emptyRes.status, 200);
    assertSecurityHeaders(emptyRes);
    const emptyJson = await emptyRes.json();
    assert.equal(emptyJson.ok, true);
    assert.equal(emptyJson.dbAvailable, false);
    assert.equal(emptyJson.totalSpans, 0);
    assert.equal(emptyJson.kvCache.relocatableMutations, 0);
    assert.equal(emptyJson.kvCache.multiStepCalls, 0);

    const cross = await fetch(`${app.base}/api/metrics`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(cross.status, 403);
    await cross.text();
  } finally {
    await app.stop();
  }

  const telDb = join(tmp, 'metrics-test.sqlite');
  const db = new DatabaseSync(telDb);
  const now = Date.now();
  try {
    db.exec(`
      CREATE TABLE telemetry_spans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        start_time_ms INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        session_hash TEXT,
        attributes_json TEXT NOT NULL
      );
    `);
    const ins = db.prepare(
      `INSERT INTO telemetry_spans (trace_id, span_id, parent_span_id, kind, name, status, start_time_ms, duration_ms, session_hash, attributes_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    ins.run('a'.repeat(32), '1'.repeat(16), null, 'turn', 'saul.turn', 'ok', now - 1000, 1200, 'abc123def456', JSON.stringify({ chatKind: 'direct' }));
    ins.run('a'.repeat(32), '2'.repeat(16), '1'.repeat(16), 'rag_recall', 'saul_recall', 'ok', now - 900, 80, 'abc123def456', JSON.stringify({ toolName: 'saul_recall', hitCount: 2, top1Score: 0.71, ftsUsed: true }));
    ins.run('a'.repeat(32), '3'.repeat(16), '1'.repeat(16), 'tool_call', 'saul_remember', 'refused', now - 800, 12, 'abc123def456', JSON.stringify({ toolName: 'saul_remember', taintBlocked: true, reason: 'tainted_turn' }));
    ins.run('a'.repeat(32), '4'.repeat(16), '1'.repeat(16), 'tts_synth', 'saul.tts_synth', 'ok', now - 500, 950, 'abc123def456', JSON.stringify({ providerModel: 'fish-audio/s3-pro-free', cacheHit: true, circuitOpen: false, englishChars: 420, marginTo900: 480, marginTo1200: 780 }));
  } finally {
    db.close();
  }

  app = await startApp({ token: TOKEN, telemetryDbPath: telDb });
  try {
    const res = await fetch(`${app.base}/api/metrics?hours=24`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(TOKEN));
    const json = JSON.parse(text);
    assert.equal(json.dbAvailable, true);
    assert.equal(json.totalSpans, 4);
    assert.equal(json.turns.count, 1);
    assert.equal(json.rag.count, 1);
    assert.equal(json.rag.hitRate, 1);
    assert.equal(json.rag.top1Score.p50, 0.71);
    assert.equal(json.tools.taintBlocked, 1);
    assert.equal(json.tts.cacheHits, 1);
    assert.equal(json.tts.englishChars.minMarginTo900, 480);
    assert.equal(json.recentSpans.length, 4);
  } finally {
    await app.stop();
  }
});

test('POST /api/chat supports historyMode=session_delta without breaking full-history callers', async () => {
  upstream.mode = 'ok';
  upstream.requests = [];
  const app = await startApp({ token: TOKEN });
  try {
    const multi = [
      { role: 'system', content: 'sys-hint' },
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'turn 2' },
    ];
    const deltaRes = await chat(app.base, {
      sessionKey: 'agent:main:web:direct:case-delta',
      messages: multi,
      historyMode: 'session_delta',
    });
    assert.equal(deltaRes.status, 200);
    await deltaRes.text();
    assert.deepEqual(upstream.requests.at(-1).body.messages, [
      { role: 'system', content: 'sys-hint' },
      { role: 'user', content: 'turn 2' },
    ]);

    const fullRes = await chat(app.base, {
      sessionKey: 'agent:main:web:direct:case-full',
      messages: multi,
    });
    assert.equal(fullRes.status, 200);
    await fullRes.text();
    assert.deepEqual(upstream.requests.at(-1).body.messages, multi);
  } finally {
    await app.stop();
  }
});

test('GET /api/metrics aggregates kvCache, compaction, and contextPrune spans accurately', async () => {
  const telDb = join(tmp, 'metrics-kv-test.sqlite');
  const db = new DatabaseSync(telDb);
  const now = Date.now();
  try {
    db.exec(`
      CREATE TABLE telemetry_spans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        start_time_ms INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        session_hash TEXT,
        attributes_json TEXT NOT NULL
      );
    `);
    const ins = db.prepare(
      `INSERT INTO telemetry_spans (trace_id, span_id, parent_span_id, kind, name, status, start_time_ms, duration_ms, session_hash, attributes_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    ins.run(
      'b'.repeat(32),
      '1'.repeat(16),
      null,
      'llm_call',
      'saul.llm_call',
      'ok',
      now - 4000,
      500,
      'sesshash1234',
      JSON.stringify({
        providerModel: 'deepseek/deepseek-chat',
        promptTokens: 4000,
        cachedTokens: 2000,
        cacheWriteTokens: 200,
        prefixChanged: false,
        systemPromptChars: 4200,
        historyMessagesCount: 24,
        contextUtilization: 0.0313,
        ttfbMs: 180,
      }),
    );
    ins.run(
      'b'.repeat(32),
      '2'.repeat(16),
      null,
      'llm_call',
      'saul.llm_call',
      'ok',
      now - 3000,
      350,
      'sesshash1234',
      JSON.stringify({
        providerModel: 'deepseek/deepseek-chat',
        promptTokens: 6000,
        cachedTokens: 4000,
        cacheWriteTokens: 0,
        prefixChanged: true,
        prefixDeltaChars: 200,
        relocatableChanged: true,
        llmStepCount: 2,
        systemPromptChars: 4400,
        historyMessagesCount: 36,
        contextUtilization: 0.0469,
        ttfbMs: 120,
      }),
    );
    ins.run(
      'b'.repeat(32),
      '5'.repeat(16),
      null,
      'rag_recall',
      'saul_recall',
      'ok',
      now - 2500,
      12,
      'sesshash1234',
      JSON.stringify({
        toolName: 'saul_recall',
        hitCount: 2,
        top1Score: 0.72,
        ftsUsed: true,
        cacheHit: true,
      }),
    );
    ins.run(
      'b'.repeat(32),
      '6'.repeat(16),
      null,
      'rag_recall',
      'saul_recall',
      'fallback',
      now - 2200,
      18,
      'sesshash1234',
      JSON.stringify({
        toolName: 'saul_recall',
        hitCount: 1,
        top1Score: 0.64,
        ftsUsed: true,
        fallbackReason: 'embedding_offline_lexical',
      }),
    );
    ins.run(
      'b'.repeat(32),
      '3'.repeat(16),
      null,
      'compaction',
      'saul.compaction',
      'ok',
      now - 2000,
      900,
      'sesshash1234',
      JSON.stringify({
        compactedCount: 24,
        savedTokens: 18500,
        taintCarried: true,
      }),
    );
    ins.run(
      'b'.repeat(32),
      '4'.repeat(16),
      null,
      'context_prune',
      'saul.context_prune',
      'ok',
      now - 1000,
      0,
      'sesshash1234',
      JSON.stringify({
        toolName: 'saul_web_lookup',
        savedBytes: 3120,
        pruneReason: 'web_lookup_digest',
      }),
    );
  } finally {
    db.close();
  }

  const app = await startApp({ token: TOKEN, telemetryDbPath: telDb });
  try {
    const res = await fetch(`${app.base}/api/metrics?hours=24`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.kvCache.llmCalls, 2);
    assert.equal(json.kvCache.totalInputTokens, 10000);
    assert.equal(json.kvCache.cachedTokens, 6000);
    assert.equal(json.kvCache.cacheWriteTokens, 200);
    assert.equal(json.kvCache.cacheHitRate, 0.6);
    assert.equal(json.kvCache.prefixStableRate, 0.5);
    assert.equal(json.kvCache.prefixMutations, 1);
    assert.equal(json.kvCache.relocatableMutations, 1);
    assert.equal(json.kvCache.multiStepCalls, 1);
    assert.equal(json.kvCache.zeroCacheCalls, 0);
    assert.equal(json.kvCache.avgSystemPromptChars, 4300);
    assert.equal(json.kvCache.avgHistoryMessages, 30);
    assert.equal(json.kvCache.maxHistoryMessages, 36);
    assert.equal(json.kvCache.byModel['deepseek/deepseek-chat'].calls, 2);
    assert.equal(json.kvCache.byModel['deepseek/deepseek-chat'].cacheHitRate, 0.6);
    assert.equal(json.kvCache.byModel['deepseek/deepseek-chat'].prefixMutations, 1);
    assert.equal(json.kvCache.maxContextUtilization, 0.0469);
    assert.equal(json.kvCache.ttfbMs.sampleCount, 2);
    assert.equal(json.rag.count, 2);
    assert.equal(json.rag.cacheHits, 1);
    assert.equal(json.rag.cacheHitRate, 0.5);
    assert.equal(json.rag.fallbackCount, 1);
    assert.equal(json.compaction.count, 1);
    assert.equal(json.compaction.totalCompactedMessages, 24);
    assert.equal(json.compaction.totalSavedTokens, 18500);
    assert.equal(json.compaction.taintCarriedCount, 1);
    assert.equal(json.contextPrune.count, 1);
    assert.equal(json.contextPrune.totalSavedBytes, 3120);
  } finally {
    await app.stop();
  }
});
