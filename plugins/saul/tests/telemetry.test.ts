import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PgTelemetryStore } from '../src/pg-telemetry-store.js';
import type { PgQueryable, PgQueryResult } from '../src/pg-client.js';
import {
  buildOtlpTracePayload,
  generateSpanId,
  generateTraceId,
  hashSessionKey,
  hashStableContent,
  registerSaulTelemetry,
  resolveContextUtilization,
  sanitizeSpanAttributes,
  SaulTelemetry,
  splitRelocatableSystemPrompt,
} from '../src/telemetry.js';
import { TurnTrustRegistry } from '../src/remember.js';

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

test('registerSaulTelemetry tracks llm_input/llm_output KV cache ratio, model_call_ended errors, compaction, and zero PII', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'saul-telemetry-kv-'));
  const dbPath = join(dir, 'saul-telemetry.sqlite');
  let now = 1_700_000_000_000;
  const otlpPayloads: string[] = [];
  try {
    const tel = new SaulTelemetry({
      dbPath,
      otlpEndpoint: 'http://127.0.0.1:4318/v1/traces',
      nowMs: () => now,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        otlpPayloads.push(String(init?.body ?? ''));
        return new Response('{}', { status: 200 });
      }) as typeof globalThis.fetch,
    });
    const registry = new TurnTrustRegistry();
    const hooks: Record<string, Array<(ev: unknown, ctx: unknown) => unknown>> = {};
    const fakeApi = {
      on(name: string, fn: (ev: unknown, ctx: unknown) => unknown) {
        (hooks[name] ??= []).push(fn);
      },
    };
    registerSaulTelemetry(fakeApi as never, {}, tel, { registry });

    const sessionKey = 'agent:main:whatsapp:direct:+15550109999';
    const fakeSecret = ['sk-', 'telemetry-secret-123456'].join('');
    const ctx = { sessionKey };

    // Turn 1: initial prefix -> prefixChanged=false, cacheHitRatio=0
    hooks.before_prompt_build?.forEach((fn) => fn({}, ctx));
    hooks.llm_input?.forEach((fn) =>
      fn(
        {
          runId: 'run-1',
          sessionId: 'sess-1',
          provider: 'nine_router',
          model: 'saul-chat',
          systemPrompt: 'STATIC_SYSTEM_PROMPT_V1',
          prompt: `raw user prompt ${fakeSecret} +15550109999`,
          historyMessages: [{ role: 'user', content: 'hi' }],
          imagesCount: 0,
          tools: [{ name: 'saul_remember' }],
        },
        ctx,
      ),
    );
    now += 400;
    hooks.llm_output?.forEach((fn) =>
      fn(
        {
          runId: 'run-1',
          sessionId: 'sess-1',
          provider: 'nine_router',
          model: 'saul-chat',
          contextTokenBudget: 128000,
          assistantTexts: ['secret assistant output'],
          usage: { input: 2000, cacheRead: 2000, cacheWrite: 0, output: 150, total: 4150 },
        },
        ctx,
      ),
    );
    hooks.agent_end?.forEach((fn) => fn({ success: true }, ctx));

    // Turn 2: identical prefix -> prefixChanged=false; then Turn 3: mutated prefix -> prefixChanged=true
    now += 1000;
    hooks.llm_input?.forEach((fn) =>
      fn(
        {
          runId: 'run-2',
          sessionId: 'sess-1',
          provider: 'nine_router',
          model: 'saul-chat',
          systemPrompt: 'STATIC_SYSTEM_PROMPT_V1',
          prompt: 'second turn',
          historyMessages: [{}, {}],
          imagesCount: 0,
          tools: [{ name: 'saul_remember' }],
        },
        ctx,
      ),
    );
    now += 200;
    hooks.llm_output?.forEach((fn) =>
      fn(
        {
          runId: 'run-2',
          sessionId: 'sess-1',
          provider: 'nine_router',
          model: 'saul-chat',
          contextTokenBudget: 128000,
          usage: { input: 500, cacheRead: 3500, output: 100, total: 4100 },
        },
        ctx,
      ),
    );

    // Turn 3: mutated prefix + model_call_ended error without llm_output
    now += 1000;
    hooks.llm_input?.forEach((fn) =>
      fn(
        {
          runId: 'run-3',
          sessionId: 'sess-1',
          provider: 'nine_router',
          model: 'saul-chat',
          systemPrompt: 'MUTATED_SYSTEM_PROMPT_V2',
          prompt: 'third turn',
          historyMessages: [],
          imagesCount: 0,
          tools: [{ name: 'saul_remember' }],
        },
        ctx,
      ),
    );
    now += 150;
    hooks.model_call_ended?.forEach((fn) =>
      fn(
        {
          runId: 'run-3',
          callId: 'call-3',
          provider: 'nine_router',
          model: 'saul-chat',
          durationMs: 150,
          outcome: 'error',
          failureKind: 'timeout',
          timeToFirstByteMs: 120,
          requestPayloadBytes: 4096,
          contextTokenBudget: 128000,
        },
        ctx,
      ),
    );

    // Compaction with prior taint -> taintCarried=true, savedTokens=30000, sessionFile NEVER logged
    registry.begin(sessionKey, true, now);
    registry.taint(sessionKey, 'web_lookup', now);
    hooks.before_compaction?.forEach((fn) =>
      fn(
        {
          messageCount: 40,
          compactingCount: 32,
          tokenCount: 45000,
          sessionFile: '/Users/fake/secret.jsonl',
        },
        ctx,
      ),
    );
    now += 800;
    hooks.after_compaction?.forEach((fn) =>
      fn(
        {
          messageCount: 8,
          compactedCount: 32,
          tokenCount: 15000,
          sessionFile: '/Users/fake/secret.jsonl',
        },
        ctx,
      ),
    );

    tel.flushSync();
    await new Promise((r) => setImmediate(r));
    tel.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT kind, status, attributes_json FROM telemetry_spans ORDER BY id ASC').all() as Array<{
        kind: string;
        status: string;
        attributes_json: string;
      }>;
      const llmRows = rows.filter((r) => r.kind === 'llm_call');
      assert.equal(llmRows.length, 3);
      const a1 = JSON.parse(llmRows[0]!.attributes_json) as Record<string, unknown>;
      const a2 = JSON.parse(llmRows[1]!.attributes_json) as Record<string, unknown>;
      const a3 = JSON.parse(llmRows[2]!.attributes_json) as Record<string, unknown>;

      assert.equal(a1.prefixChanged, false);
      assert.equal(a1.cachedTokens, 2000);
      assert.equal(a1.promptTokens, 4000);
      assert.equal(a1.cacheHitRatio, 0.5);
      assert.equal(a1.contextUtilization, Number((4000 / 128000).toFixed(4)));

      assert.equal(a2.prefixChanged, false);
      assert.equal(a2.systemPromptHash, a1.systemPromptHash);
      assert.equal(a2.cacheHitRatio, 0.875);

      assert.equal(llmRows[2]!.status, 'error');
      assert.equal(a3.prefixChanged, true);
      assert.equal(a3.failureKind, 'timeout');
      assert.equal(a3.ttfbMs, 120);

      const compRow = rows.find((r) => r.kind === 'compaction');
      assert.ok(compRow);
      const ca = JSON.parse(compRow.attributes_json) as Record<string, unknown>;
      assert.equal(ca.savedTokens, 30000);
      assert.equal(ca.compactedCount, 32);
      assert.equal(ca.taintCarried, true);

      // Zero PII check across both SQLite rows and OTLP JSON payloads
      const allText = `${JSON.stringify(rows)}\n${otlpPayloads.join('\n')}`;
      assert.ok(!allText.includes('raw user prompt'));
      assert.ok(!allText.includes(fakeSecret));
      assert.ok(!allText.includes('15550109999'));
      assert.ok(!allText.includes('/Users/fake/secret.jsonl'));
      assert.ok(!allText.includes('secret assistant output'));
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-step tool turns reusing the same runId preserve second-step errors, out-of-order ttfbMs, and delimiter-prefixed path redaction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'saul-telemetry-multistep-'));
  const dbPath = join(dir, 'saul-telemetry.sqlite');
  let now = 1_700_001_000_000;
  try {
    // Delimiter-prefixed absolute paths are stripped by sanitizeSpanAttributes
    const sanitizedPaths = sanitizeSpanAttributes({
      reason: 'file=/Users/fake/secret.jsonl',
      providerModel: 'path:C:\\Users\\fake\\key.pem',
      failureKind: 'timeout',
    });
    assert.deepEqual(sanitizedPaths, { failureKind: 'timeout' });

    const tel = new SaulTelemetry({ dbPath, nowMs: () => now });
    const hooks: Record<string, Array<(ev: unknown, ctx: unknown) => unknown>> = {};
    const fakeApi = {
      on(name: string, fn: (ev: unknown, ctx: unknown) => unknown) {
        (hooks[name] ??= []).push(fn);
      },
    };
    registerSaulTelemetry(fakeApi as never, {}, tel);

    const sessionKey = 'agent:main:web:direct:case-multistep';
    const ctx = { sessionKey };
    const sharedRunId = 'run-shared-tool-turn';

    hooks.before_prompt_build?.forEach((fn) => fn({}, ctx));

    // Step 1 LLM call (tool invocation): llm_input -> llm_output -> model_call_ended(completed)
    hooks.llm_input?.forEach((fn) =>
      fn(
        {
          runId: sharedRunId,
          sessionId: 's-1',
          provider: 'nine_router',
          model: 'saul-chat',
          systemPrompt: 'STATIC_PROMPT',
          prompt: 'call tool',
          historyMessages: [],
          imagesCount: 0,
          tools: [{ name: 'saul_web_lookup' }],
        },
        ctx,
      ),
    );
    now += 250;
    hooks.llm_output?.forEach((fn) =>
      fn(
        {
          runId: sharedRunId,
          sessionId: 's-1',
          provider: 'nine_router',
          model: 'saul-chat',
          contextTokenBudget: 128000,
          usage: { input: 1000, cacheRead: 2000, output: 80, total: 3080 },
        },
        ctx,
      ),
    );
    hooks.model_call_ended?.forEach((fn) =>
      fn(
        {
          runId: sharedRunId,
          callId: 'call-1',
          provider: 'nine_router',
          model: 'saul-chat',
          durationMs: 250,
          outcome: 'completed',
          timeToFirstByteMs: 145,
          requestPayloadBytes: 2048,
        },
        ctx,
      ),
    );

    // Step 2 LLM call (final synthesis after tool): SAME runId fails on model_call_ended(error)
    now += 300;
    hooks.llm_input?.forEach((fn) =>
      fn(
        {
          runId: sharedRunId,
          sessionId: 's-1',
          provider: 'nine_router',
          model: 'saul-chat',
          systemPrompt: 'STATIC_PROMPT',
          prompt: 'summarize tool result',
          historyMessages: [{ role: 'tool', content: 'result' }],
          imagesCount: 0,
          tools: [{ name: 'saul_web_lookup' }],
        },
        ctx,
      ),
    );
    now += 500;
    hooks.model_call_ended?.forEach((fn) =>
      fn(
        {
          runId: sharedRunId,
          callId: 'call-2',
          provider: 'nine_router',
          model: 'saul-chat',
          durationMs: 500,
          outcome: 'error',
          failureKind: 'timeout',
          timeToFirstByteMs: 490,
          requestPayloadBytes: 4096,
        },
        ctx,
      ),
    );

    tel.flushSync();
    tel.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const llmRows = db
        .prepare("SELECT status, attributes_json FROM telemetry_spans WHERE kind = 'llm_call' ORDER BY id ASC")
        .all() as Array<{ status: string; attributes_json: string }>;
      assert.equal(llmRows.length, 2, 'second LLM call error under same runId must NOT be dropped');

      const step1 = JSON.parse(llmRows[0]!.attributes_json) as Record<string, unknown>;
      assert.equal(llmRows[0]!.status, 'ok');
      assert.equal(step1.ttfbMs, 145);
      assert.equal(step1.requestBytes, 2048);

      const step2 = JSON.parse(llmRows[1]!.attributes_json) as Record<string, unknown>;
      assert.equal(llmRows[1]!.status, 'error');
      assert.equal(step2.failureKind, 'timeout');
      assert.equal(step2.ttfbMs, 490);
      assert.equal(step2.prefixChanged, false);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SaulTelemetry hydrates SQLite prefix baseline across restarts and records prefixDeltaChars accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'saul-telemetry-restart-'));
  const dbPath = join(dir, 'saul-telemetry.sqlite');
  let now = 1_700_002_000_000;
  const sessionKey = 'agent:main:whatsapp:direct:+15055034455';
  try {
    // Process 1: initial steady prompt persisted to SQLite
    const tel1 = new SaulTelemetry({ dbPath, nowMs: () => now });
    tel1.recordLlmInput(
      {
        runId: 'r1',
        systemPrompt: 'SYSTEM_V1_BASELINE',
        historyMessages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'saul_recall' }],
      },
      { sessionKey },
    );
    now += 100;
    tel1.recordLlmOutput(
      {
        runId: 'r1',
        provider: 'deepseek',
        model: 'deepseek-chat',
        usage: { input: 1000, cacheRead: 9000, output: 80 },
      },
      { sessionKey },
    );
    tel1.flushSync();
    tel1.close();

    // Process 2 (fresh instance after restart): mutated prompt must immediately report prefixChanged=true + prefixDeltaChars
    now += 5000;
    const tel2 = new SaulTelemetry({ dbPath, nowMs: () => now });
    tel2.recordLlmInput(
      {
        runId: 'r2',
        systemPrompt: 'SYSTEM_V1_BASELINE_PLUS_11C',
        historyMessages: [{}, {}],
        tools: [{ name: 'saul_recall' }],
      },
      { sessionKey },
    );
    now += 120;
    tel2.recordLlmOutput(
      {
        runId: 'r2',
        provider: 'deepseek',
        model: 'deepseek-chat',
        usage: { input: 9500, cacheRead: 500, output: 90 },
      },
      { sessionKey },
    );
    tel2.flushSync();
    tel2.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT attributes_json FROM telemetry_spans WHERE kind = 'llm_call' ORDER BY id ASC")
        .all() as Array<{ attributes_json: string }>;
      assert.equal(rows.length, 2);
      const first = JSON.parse(rows[0]!.attributes_json) as Record<string, unknown>;
      const afterRestart = JSON.parse(rows[1]!.attributes_json) as Record<string, unknown>;
      assert.equal(first.prefixChanged, false);
      assert.equal(afterRestart.prefixChanged, true);
      assert.equal(afterRestart.prefixDeltaChars, 9);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('splitRelocatableSystemPrompt isolates relocatable boundary mutations from stable prefix hashing', () => {
  const open = '<!-- OPENCLAW-RELOCATABLE-BOUNDARY -->';
  const close = '<!-- /OPENCLAW-RELOCATABLE-BOUNDARY -->';

  const split = splitRelocatableSystemPrompt(`STABLE_HEAD\n${open}\nTIME=10:00\n${close}\nSTABLE_TAIL`);
  assert.equal(split.stablePrompt, 'STABLE_HEAD\n\nSTABLE_TAIL');
  assert.equal(split.relocatableBlock, '\nTIME=10:00\n');

  // Absent, reversed, or duplicate markers fall back safely without stripping
  const plain = 'PLAIN_SYSTEM_PROMPT';
  assert.deepEqual(splitRelocatableSystemPrompt(plain), { stablePrompt: plain, relocatableBlock: '' });
  const reversed = `${close}x${open}`;
  assert.deepEqual(splitRelocatableSystemPrompt(reversed), { stablePrompt: reversed, relocatableBlock: '' });
  const dupOpen = `${open}a${open}b${close}`;
  assert.deepEqual(splitRelocatableSystemPrompt(dupOpen), { stablePrompt: dupOpen, relocatableBlock: '' });
  const dupClose = `${open}a${close}b${close}`;
  assert.deepEqual(splitRelocatableSystemPrompt(dupClose), { stablePrompt: dupClose, relocatableBlock: '' });

  const dir = mkdtempSync(join(tmpdir(), 'saul-telemetry-reloc-'));
  const dbPath = join(dir, 'saul-telemetry.sqlite');
  let now = 1_700_003_000_000;
  const sessionKey = 'agent:main:whatsapp:direct:+15055034456';
  try {
    const tel = new SaulTelemetry({ dbPath, nowMs: () => now });

    // Turn 1: initial baseline with relocatable block
    tel.recordLlmInput(
      {
        runId: 'rel-1',
        systemPrompt: `STATIC_PREFIX_V1\n${open}\nNOW=2026-01-01T00:00Z\n${close}`,
        tools: [{ name: 'saul_recall' }],
      },
      { sessionKey },
    );
    now += 100;
    tel.recordLlmOutput(
      { runId: 'rel-1', contextTokenBudget: 64000, usage: { input: 2000, cacheRead: 2000, output: 50 } },
      { sessionKey },
    );

    // Turn 2: only relocatable block changes -> prefixChanged=false, relocatableChanged=true
    now += 1000;
    tel.recordLlmInput(
      {
        runId: 'rel-2',
        systemPrompt: `STATIC_PREFIX_V1\n${open}\nNOW=2026-01-01T00:05Z\n${close}`,
        tools: [{ name: 'saul_recall' }],
      },
      { sessionKey },
    );
    now += 100;
    tel.recordLlmOutput(
      { runId: 'rel-2', contextTokenBudget: 64000, usage: { input: 200, cacheRead: 3800, output: 50 } },
      { sessionKey },
    );

    // Turn 3: stable prompt changes -> prefixChanged=true
    now += 1000;
    tel.recordLlmInput(
      {
        runId: 'rel-3',
        systemPrompt: `STATIC_PREFIX_V2\n${open}\nNOW=2026-01-01T00:05Z\n${close}`,
        tools: [{ name: 'saul_recall' }],
      },
      { sessionKey },
    );
    now += 100;
    tel.recordLlmOutput(
      { runId: 'rel-3', contextTokenBudget: 64000, usage: { input: 4000, cacheRead: 0, output: 50 } },
      { sessionKey },
    );

    tel.flushSync();
    tel.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT attributes_json FROM telemetry_spans WHERE kind = 'llm_call' ORDER BY id ASC")
        .all() as Array<{ attributes_json: string }>;
      assert.equal(rows.length, 3);
      const a1 = JSON.parse(rows[0]!.attributes_json) as Record<string, unknown>;
      const a2 = JSON.parse(rows[1]!.attributes_json) as Record<string, unknown>;
      const a3 = JSON.parse(rows[2]!.attributes_json) as Record<string, unknown>;

      assert.equal(a1.prefixChanged, false);
      assert.equal(a1.relocatableChanged, undefined);

      assert.equal(a2.prefixChanged, false);
      assert.equal(a2.relocatableChanged, true);
      assert.equal(a2.systemPromptHash, a1.systemPromptHash);

      assert.equal(a3.prefixChanged, true);
      assert.equal(a3.relocatableChanged, undefined);
      assert.notEqual(a3.systemPromptHash, a1.systemPromptHash);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveContextUtilization and SaulTelemetry normalize multi-step cumulative usage and prefer authoritative contextUsage', () => {
  assert.deepEqual(
    resolveContextUtilization({ promptTokens: 60000, contextBudget: 0, llmStepCount: 2 }),
    { windowPromptTokens: 0, contextUtilization: 0 },
  );
  assert.deepEqual(
    resolveContextUtilization({ promptTokens: 60000, contextBudget: 64000, llmStepCount: 2 }),
    { windowPromptTokens: 30000, contextUtilization: 30000 / 64000 },
  );
  assert.deepEqual(
    resolveContextUtilization({
      promptTokens: 60000,
      contextUsagePromptTokens: 28000,
      contextBudget: 64000,
      llmStepCount: 2,
    }),
    { windowPromptTokens: 28000, contextUtilization: 28000 / 64000 },
  );

  const dir = mkdtempSync(join(tmpdir(), 'saul-telemetry-ctxutil-'));
  const dbPath = join(dir, 'saul-telemetry.sqlite');
  let now = 1_700_004_000_000;
  const sessionKey = 'agent:main:web:direct:ctx-util';
  try {
    const tel = new SaulTelemetry({ dbPath, nowMs: () => now });

    // Multi-step cumulative run: 2 llm_input events on same runId before single cumulative llm_output
    tel.recordLlmInput({ runId: 'run-multi', systemPrompt: 'STATIC_P', tools: [] }, { sessionKey });
    now += 150;
    tel.recordLlmInput({ runId: 'run-multi', systemPrompt: 'STATIC_P', tools: [] }, { sessionKey });
    now += 200;
    tel.recordLlmOutput(
      {
        runId: 'run-multi',
        contextTokenBudget: 64000,
        usage: { input: 20000, cacheRead: 40000, output: 500 },
      },
      { sessionKey },
    );

    // Authoritative usage.contextUsage takes precedence over promptTokens
    now += 500;
    tel.recordLlmInput({ runId: 'run-auth', systemPrompt: 'STATIC_P', tools: [] }, { sessionKey });
    now += 120;
    tel.recordLlmOutput(
      {
        runId: 'run-auth',
        contextTokenBudget: 64000,
        usage: {
          input: 10000,
          cacheRead: 50000,
          output: 300,
          contextUsage: { state: 'available', promptTokens: 28000 },
        },
      },
      { sessionKey },
    );

    tel.flushSync();
    tel.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT attributes_json FROM telemetry_spans WHERE kind = 'llm_call' ORDER BY id ASC")
        .all() as Array<{ attributes_json: string }>;
      assert.equal(rows.length, 2);

      const multi = JSON.parse(rows[0]!.attributes_json) as Record<string, unknown>;
      assert.equal(multi.llmStepCount, 2);
      assert.equal(multi.contextUtilization, Number((30000 / 64000).toFixed(4)));
      assert.notEqual(multi.contextUtilization, Number((60000 / 64000).toFixed(4)));

      const auth = JSON.parse(rows[1]!.attributes_json) as Record<string, unknown>;
      assert.equal(auth.llmStepCount, undefined);
      assert.equal(auth.contextUtilization, Number((28000 / 64000).toFixed(4)));
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5: PG restart first-turn prefix hydration race reconciles real drift even when llm_input arrives before hydration finishes', async () => {
  const sessionKey = 'agent:main:whatsapp:direct:+15055034499';
  const sessionHash = hashSessionKey(sessionKey)!;
  let releaseHydration!: () => void;
  const hydrationGate = new Promise<void>((resolve) => {
    releaseHydration = resolve;
  });

  const insertedSpans: Array<Record<string, unknown>> = [];
  const delayedPool: PgQueryable = {
    async query<R = Record<string, unknown>>(text: string, values: readonly unknown[] = []): Promise<PgQueryResult<R>> {
      const sql = text.trim();
      if (/^CREATE\s+/iu.test(sql)) return { rows: [], rowCount: 0 };
      if (/^SELECT session_hash, start_time_ms, attributes_json\s+FROM telemetry_spans/iu.test(sql)) {
        // Hold hydration open until after first-turn recordLlmInput & recordLlmOutput have already fired!
        await hydrationGate;
        return {
          rows: [
            {
              session_hash: sessionHash,
              start_time_ms: 1_700_000_000_000,
              attributes_json: JSON.stringify({
                systemPromptHash: hashStableContent('PG_BEFORE_RESTART_V1'),
                toolsHash: hashStableContent([{ name: 'saul_recall' }]),
                systemPromptChars: 'PG_BEFORE_RESTART_V1'.length,
              }),
            } as R,
          ],
          rowCount: 1,
        };
      }
      if (/^INSERT INTO telemetry_spans/iu.test(sql)) {
        for (let i = 0; i < values.length; i += 10) {
          insertedSpans.push({
            trace_id: values[i],
            span_id: values[i + 1],
            kind: values[i + 3],
            attributes_json: values[i + 9],
          });
        }
        return { rows: [], rowCount: values.length / 10 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  let now = 1_700_005_000_000;
  const pgStore = new PgTelemetryStore({ pool: delayedPool });
  const tel = new SaulTelemetry({
    dbBackend: 'postgres',
    pgStore,
    llmSpanCommitDelayMs: 60,
    nowMs: () => now,
  });

  // First turn arrives IMMEDIATELY after restart while PG hydration is still blocked on hydrationGate
  tel.beginTurn(sessionKey, { chatKind: 'direct' });
  tel.recordLlmInput(
    {
      runId: 'race-r1',
      systemPrompt: 'PG_BEFORE_RESTART_V1_DRIFTED',
      tools: [{ name: 'saul_recall' }],
    },
    { sessionKey },
  );
  now += 20;
  tel.recordLlmOutput(
    {
      runId: 'race-r1',
      provider: 'deepseek',
      model: 'deepseek-chat',
      usage: { input: 2000, cacheRead: 0, output: 100 },
    },
    { sessionKey },
  );

  // Now let PG hydration finish and flush
  releaseHydration();
  await tel.flushPg();
  tel.close();

  const llmSpan = insertedSpans.find((s) => s.kind === 'llm_call');
  assert.ok(llmSpan, 'expected llm_call span persisted to PG');
  const attrs = JSON.parse(String(llmSpan.attributes_json)) as Record<string, unknown>;
  assert.equal(attrs.prefixChanged, true, 'first-turn drift must be reconciled once async PG hydration resolves');
  assert.equal(attrs.prefixDeltaChars, '_DRIFTED'.length);
});

test('P1-5: ttfbMs and requestBytes persist across async ticks between llm_output and model_call_ended, and fallback timer commits without model_call_ended', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'saul-telemetry-ttfb-'));
  const dbPath = join(dir, 'saul-telemetry.sqlite');
  let now = 1_700_006_000_000;
  try {
    const tel = new SaulTelemetry({
      dbPath,
      llmSpanCommitDelayMs: 40,
      nowMs: () => now,
    });
    const sessionKey = 'agent:main:web:direct:ttfb-race';

    // Case 1: recordLlmOutput -> event loop ticks (setImmediate drain runs) -> model_call_ended arrives 15ms later
    tel.beginTurn(sessionKey, { chatKind: 'direct' });
    tel.recordLlmInput({ runId: 'run-ttfb-1', systemPrompt: 'STATIC', tools: [] }, { sessionKey });
    now += 100;
    tel.recordLlmOutput(
      { runId: 'run-ttfb-1', provider: 'deepseek', model: 'deepseek-chat', usage: { input: 500, cacheRead: 500 } },
      { sessionKey },
    );

    // Wait 15ms (multiple setImmediate turns pass!) BEFORE model_call_ended arrives
    await new Promise((r) => setTimeout(r, 15));
    tel.recordModelCallEnded(
      {
        runId: 'run-ttfb-1',
        outcome: 'completed',
        timeToFirstByteMs: 185,
        requestPayloadBytes: 3456,
      },
      { sessionKey },
    );

    // Case 2: recordLlmOutput WITHOUT any model_call_ended -> fallback timer must still persist span automatically
    tel.recordLlmInput({ runId: 'run-no-end-2', systemPrompt: 'STATIC', tools: [] }, { sessionKey });
    now += 80;
    tel.recordLlmOutput(
      { runId: 'run-no-end-2', provider: 'deepseek', model: 'deepseek-chat', usage: { input: 300, cacheRead: 700 } },
      { sessionKey },
    );

    // Wait past fallback timer (40ms) + drain
    await new Promise((r) => setTimeout(r, 90));
    tel.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT attributes_json FROM telemetry_spans WHERE kind = 'llm_call' ORDER BY id ASC")
        .all() as Array<{ attributes_json: string }>;
      assert.equal(rows.length, 2, 'both enriched and fallback-timer llm_call spans must be persisted');
      const a1 = JSON.parse(rows[0]!.attributes_json) as Record<string, unknown>;
      assert.equal(a1.ttfbMs, 185);
      assert.equal(a1.requestBytes, 3456);
      const a2 = JSON.parse(rows[1]!.attributes_json) as Record<string, unknown>;
      assert.equal(a2.promptTokens, 1000);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5: PG flush failure increments droppedSpans and emits rate-limited redacted warnings instead of swallowing errors', async () => {
  const warnings: string[] = [];
  let now = 1_700_007_000_000;
  const failingPool: PgQueryable = {
    async query<R = Record<string, unknown>>(text: string): Promise<PgQueryResult<R>> {
      const sql = text.trim();
      if (/^CREATE\s+/iu.test(sql)) return { rows: [], rowCount: 0 };
      if (/^SELECT session_hash/iu.test(sql)) return { rows: [], rowCount: 0 };
      if (/^INSERT INTO telemetry_spans/iu.test(sql)) {
        throw new Error('connection refused postgresql://saul:topsecret999@postgres:5432/saul');
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const pgStore = new PgTelemetryStore({ pool: failingPool });
  const tel = new SaulTelemetry({
    dbBackend: 'postgres',
    pgStore,
    warnIntervalMs: 30_000,
    logger: { warn: (msg) => warnings.push(msg) },
    nowMs: () => now,
  });

  // First failing batch (2 spans) -> droppedSpans=2, emits 1 redacted warning
  tel.recordSpan({ kind: 'turn', name: 'saul.turn', status: 'ok', durationMs: 50 });
  tel.recordSpan({ kind: 'tool_call', name: 'saul_recall', status: 'ok', durationMs: 10 });
  await tel.flushPg();

  assert.equal(tel.droppedSpans, 2);
  assert.equal(tel.getStats().droppedSpans, 2);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0]!.includes('topsecret999'), 'warning log must redact PG credentials');
  assert.match(warnings[0]!, /dropped=2/);

  // Second failing batch within 30s -> droppedSpans=3, rate-limited (still 1 warning)
  now += 5_000;
  tel.recordSpan({ kind: 'tool_call', name: 'saul_web_lookup', status: 'ok', durationMs: 20 });
  await tel.flushPg();
  assert.equal(tel.droppedSpans, 3);
  assert.equal(warnings.length, 1, 'warnings must be rate-limited within warnIntervalMs');

  // Third failing batch after warnIntervalMs -> emits 2nd warning
  now += 31_000;
  tel.recordSpan({ kind: 'tool_call', name: 'saul_web_lookup', status: 'ok', durationMs: 25 });
  await tel.flushPg();
  assert.equal(tel.droppedSpans, 4);
  assert.equal(warnings.length, 2);

  tel.close();
});
