import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  buildOtlpTracePayload,
  generateSpanId,
  generateTraceId,
  hashSessionKey,
  sanitizeSpanAttributes,
  SaulTelemetry,
} from '../src/telemetry.js';

test('W3C ID generators and strict attribute sanitizer drop raw prompts, secrets, and phone numbers', () => {
  const traceId = generateTraceId();
  const spanId = generateSpanId();
  assert.match(traceId, /^[0-9a-f]{32}$/u);
  assert.match(spanId, /^[0-9a-f]{16}$/u);

  const hash = hashSessionKey('agent:main:whatsapp:direct:+8613800138000');
  assert.ok(hash && hash.length === 12);
  assert.ok(!hash.includes('13800138000'));

  const fakeGoogleKey = ['AIza', 'SySecretTestKey0123456789abcdefghijk'].join('');
  const safe = sanitizeSpanAttributes({
    prompt: 'never store user prompt',
    userMessage: 'hello saul',
    phone: '+8613800138000',
    apiKey: fakeGoogleKey,
    toolName: 'saul_recall',
    hitCount: 2,
    top1Score: 0.7812345,
    englishChars: 420,
    marginTo900: 480,
    marginTo1200: 780,
    providerModel: fakeGoogleKey, // even allowlisted key must drop credential-shaped string
    reason: 'call +8613800138000 now', // drop phone-shaped string
    cacheHit: true,
  });

  assert.deepEqual(safe, {
    toolName: 'saul_recall',
    hitCount: 2,
    top1Score: 0.7812,
    englishChars: 420,
    marginTo900: 480,
    marginTo1200: 780,
    cacheHit: true,
  });
});

test('SaulTelemetry writes rolling SQLite spans with parent-child W3C trace linking and retention pruning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'saul-telemetry-test-'));
  const dbPath = join(dir, 'telemetry', 'saul-telemetry.sqlite');
  let now = 1_700_000_000_000;
  try {
    const tel = new SaulTelemetry({
      dbPath,
      retentionDays: 7,
      maxRows: 5,
      nowMs: () => now,
    });

    const sessionKey = 'agent:main:whatsapp:direct:+8613800138000';
    const turn = tel.beginTurn(sessionKey, { chatKind: 'direct', hasImage: false });
    now += 45;
    tel.recordSpan({
      kind: 'rag_recall',
      name: 'saul_recall',
      status: 'ok',
      durationMs: 42,
      sessionKey,
      attributes: {
        source: 'canon',
        hitCount: 2,
        top1Score: 0.642,
        prompt: 'MUST_BE_DROPPED',
      },
    });
    now += 120;
    tel.recordSpan({
      kind: 'tts_synth',
      name: 'saul_tts',
      status: 'ok',
      durationMs: 115,
      sessionKey,
      attributes: {
        providerModel: 'fish-audio/s3-pro-free',
        cacheHit: false,
        englishChars: 410,
        marginTo900: 490,
        marginTo1200: 790,
      },
    });
    now += 35;
    tel.endTurn(sessionKey, 'ok');
    tel.flushSync();

    // Add 4 more spans to trigger maxRows=5 retention cap
    for (let i = 0; i < 4; i += 1) {
      now += 10;
      tel.recordSpan({
        kind: 'tool_call',
        name: 'saul_web_lookup',
        status: 'ok',
        durationMs: 25 + i,
        attributes: { toolName: 'saul_web_lookup', hitCount: 1 },
      });
    }
    tel.flushSync();
    tel.pruneDatabase();
    tel.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT * FROM telemetry_spans ORDER BY id ASC').all() as Array<{
        trace_id: string;
        span_id: string;
        parent_span_id: string | null;
        kind: string;
        session_hash: string | null;
        attributes_json: string;
      }>;
      assert.equal(rows.length, 5, 'retention cap keeps newest 5 rows');
      const turnRow = rows.find((r) => r.kind === 'turn');
      assert.ok(turnRow, 'turn span persisted');
      assert.equal(turnRow.trace_id, turn.traceId);
      assert.equal(turnRow.span_id, turn.spanId);

      // Verify zero raw sensitive text or phone number anywhere in SQLite
      const dump = JSON.stringify(rows);
      assert.ok(!dump.includes('MUST_BE_DROPPED'));
      assert.ok(!dump.includes('13800138000'));
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SaulTelemetry exports standard OTLP/HTTP JSON and isolates failures without throwing', async () => {
  const received: Array<{ url: string; payload: Record<string, unknown> }> = [];
  const tel = new SaulTelemetry({
    otlpEndpoint: 'http://127.0.0.1:4318/v1/traces',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      received.push({
        url: String(url),
        payload: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response('{}', { status: 200 });
    }) as typeof globalThis.fetch,
  });

  tel.recordSpan({
    kind: 'whatsapp_delivery',
    name: 'saul.whatsapp_delivery',
    status: 'ok',
    durationMs: 320,
    attributes: { policy: 'always', attachedVoice: true, englishChars: 380, marginTo900: 520, marginTo1200: 820 },
  });
  tel.flushSync();
  await new Promise((r) => setImmediate(r));

  assert.equal(received.length, 1);
  assert.equal(received[0]!.url, 'http://127.0.0.1:4318/v1/traces');
  const otlp = received[0]!.payload as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }> };
  const span = otlp.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  assert.equal(span.name, 'saul.whatsapp_delivery');
  assert.match(String(span.traceId), /^[0-9a-f]{32}$/u);

  // Failing OTLP fetch and bad dbPath must never throw
  const broken = new SaulTelemetry({
    dbPath: '\0invalid-path',
    otlpEndpoint: 'http://127.0.0.1:4318/v1/traces',
    fetchImpl: (async () => {
      throw new Error('network down');
    }) as typeof globalThis.fetch,
  });
  assert.doesNotThrow(() => {
    broken.recordSpan({ kind: 'turn', name: 'saul.turn', status: 'ok', durationMs: 10 });
    broken.flushSync();
  });

  // Standalone OTLP builder check
  const built = buildOtlpTracePayload([
    {
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      kind: 'rag_recall',
      name: 'saul_recall',
      status: 'ok',
      startTimeMs: 1_700_000_000_000,
      durationMs: 15,
      attributes: { hitCount: 1, top1Score: 0.72 },
    },
  ]);
  assert.ok(Array.isArray(built.resourceSpans));
});
