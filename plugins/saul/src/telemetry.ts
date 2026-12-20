import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { chatKind } from './remember.js';

export type TelemetrySpanKind =
  | 'turn'
  | 'rag_recall'
  | 'tool_call'
  | 'tts_synth'
  | 'whatsapp_delivery'
  | 'hitl_approval';

export type TelemetrySpanStatus = 'ok' | 'error' | 'fallback' | 'refused';

export type TelemetryPrimitive = string | number | boolean;

export interface TelemetrySpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: TelemetrySpanKind;
  name: string;
  status: TelemetrySpanStatus;
  startTimeMs: number;
  durationMs: number;
  sessionHash?: string;
  attributes: Record<string, TelemetryPrimitive>;
}

export interface SaulTelemetryOptions {
  dbPath?: string;
  otlpEndpoint?: string;
  retentionDays?: number;
  maxRows?: number;
  maxQueue?: number;
  otlpTimeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_RETENTION_DAYS = 7;
export const DEFAULT_MAX_ROWS = 10_000;
const DEFAULT_MAX_QUEUE = 256;
const DEFAULT_OTLP_TIMEOUT_MS = 2_000;
const PRUNE_EVERY_N_WRITES = 50;
const TURN_TTL_MS = 10 * 60_000;
const TURN_MAX = 256;

/**
 * Strict allowlist of safe metadata attribute keys.
 * NEVER allow raw prompts, user text, reply bodies, image descriptions, phone numbers, or API keys.
 */
const ALLOWED_ATTR_KEYS = new Set<string>([
  'action',
  'approvalIdPrefix',
  'approvalStatus',
  'attachedVoice',
  'audioBytes',
  'audioMs',
  'cacheHit',
  'chatKind',
  'circuitOpen',
  'decisionChannel',
  'deduplicated',
  'englishChars',
  'fallbackReason',
  'format',
  'ftsUsed',
  'hasImage',
  'hitCount',
  'imageFailed',
  'inboundVoice',
  'marginTo1200',
  'marginTo900',
  'namespaceCount',
  'ownerOnly',
  'policy',
  'providerModel',
  'reason',
  'scope',
  'source',
  'style',
  'taintBlocked',
  'taintSource',
  'tainted',
  'toolName',
  'top1Score',
  'top1TextScore',
  'top1VectorScore',
  'truncated',
  'ttftMs',
  'voiceMandatory',
  'voiceOutcome',
  'voiceReason',
  'weatherOk',
]);

const SENSITIVE_VALUE_RE =
  /(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|AQ\.[A-Za-z0-9._-]{16,}|Bearer\s+\S+|\+?\d{10,15}|-----BEGIN)/iu;

export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

/** One-way short session hash so raw phone numbers or group JIDs never touch telemetry storage. */
export function hashSessionKey(sessionKey: string | undefined): string | undefined {
  const clean = typeof sessionKey === 'string' ? sessionKey.trim() : '';
  if (!clean) return undefined;
  return createHash('sha256').update(clean).digest('hex').slice(0, 12);
}

/**
 * Deterministically strip unknown keys, control characters, and any secret/phone-shaped values.
 */
export function sanitizeSpanAttributes(
  raw: Record<string, unknown> | undefined,
): Record<string, TelemetryPrimitive> {
  const out: Record<string, TelemetryPrimitive> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_ATTR_KEYS.has(key)) continue;
    if (typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = Math.round(value * 10_000) / 10_000;
    } else if (typeof value === 'string') {
      const compact = value.replace(/[\r\n\t]+/gu, ' ').trim().slice(0, 64);
      if (!compact || SENSITIVE_VALUE_RE.test(compact)) continue;
      out[key] = compact;
    }
  }
  return out;
}

export function buildOtlpTracePayload(spans: TelemetrySpanRecord[]): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'saul-goodman-agent' } },
            { key: 'service.namespace', value: { stringValue: 'saul' } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: '@saul/plugin-telemetry', version: '1.0.0' },
            spans: spans.map((s) => {
              const startNs = BigInt(Math.max(0, Math.floor(s.startTimeMs))) * 1_000_000n;
              const endNs = startNs + BigInt(Math.max(0, Math.floor(s.durationMs))) * 1_000_000n;
              const attrs: Array<{ key: string; value: Record<string, unknown> }> = [
                { key: 'saul.span.kind', value: { stringValue: s.kind } },
                { key: 'saul.span.status', value: { stringValue: s.status } },
              ];
              if (s.sessionHash) {
                attrs.push({ key: 'saul.session.hash', value: { stringValue: s.sessionHash } });
              }
              for (const [k, v] of Object.entries(s.attributes)) {
                if (typeof v === 'boolean') attrs.push({ key: `saul.${k}`, value: { boolValue: v } });
                else if (typeof v === 'number') attrs.push({ key: `saul.${k}`, value: { doubleValue: v } });
                else attrs.push({ key: `saul.${k}`, value: { stringValue: v } });
              }
              return {
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                name: s.name,
                kind: 1,
                startTimeUnixNano: startNs.toString(),
                endTimeUnixNano: endNs.toString(),
                attributes: attrs,
                status: { code: s.status === 'error' ? 2 : 1 },
              };
            }),
          },
        ],
      },
    ],
  };
}

function initTelemetrySchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 500;
    CREATE TABLE IF NOT EXISTS telemetry_spans (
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
    CREATE INDEX IF NOT EXISTS idx_telemetry_time ON telemetry_spans(start_time_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_telemetry_kind_time ON telemetry_spans(kind, start_time_ms DESC);
  `);
}

interface ActiveTurn {
  traceId: string;
  spanId: string;
  sessionHash: string;
  startTimeMs: number;
  attributes: Record<string, TelemetryPrimitive>;
}

export class SaulTelemetry {
  private dbPath: string | undefined;
  private otlpEndpoint: string | undefined;
  private retentionDays: number;
  private maxRows: number;
  private maxQueue: number;
  private otlpTimeoutMs: number;
  private fetchImpl: typeof globalThis.fetch;
  private nowMs: () => number;

  private db: DatabaseSync | null = null;
  private dbInitFailed = false;
  private writeCount = 0;
  private readonly queue: TelemetrySpanRecord[] = [];
  private drainScheduled = false;
  private readonly activeTurns = new Map<string, ActiveTurn>();

  constructor(options: SaulTelemetryOptions = {}) {
    const env = options.env ?? process.env;
    this.dbPath = (options.dbPath ?? env.SAUL_TELEMETRY_DB_PATH?.trim()) || undefined;
    this.otlpEndpoint = (options.otlpEndpoint ?? env.SAUL_OTLP_ENDPOINT?.trim()) || undefined;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
    this.maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
    this.otlpTimeoutMs = options.otlpTimeoutMs ?? DEFAULT_OTLP_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  configure(options: SaulTelemetryOptions): void {
    this.close();
    const env = options.env ?? process.env;
    if ('dbPath' in options) {
      this.dbPath = options.dbPath?.trim() || undefined;
    } else if (!this.dbPath && env.SAUL_TELEMETRY_DB_PATH?.trim()) {
      this.dbPath = env.SAUL_TELEMETRY_DB_PATH.trim();
    }
    if ('otlpEndpoint' in options) {
      this.otlpEndpoint = options.otlpEndpoint?.trim() || undefined;
    } else if (!this.otlpEndpoint && env.SAUL_OTLP_ENDPOINT?.trim()) {
      this.otlpEndpoint = env.SAUL_OTLP_ENDPOINT.trim();
    }
    if (options.retentionDays !== undefined) this.retentionDays = options.retentionDays;
    if (options.maxRows !== undefined) this.maxRows = options.maxRows;
    if (options.maxQueue !== undefined) this.maxQueue = options.maxQueue;
    if (options.otlpTimeoutMs !== undefined) this.otlpTimeoutMs = options.otlpTimeoutMs;
    if (options.fetchImpl) this.fetchImpl = options.fetchImpl;
    if (options.nowMs) this.nowMs = options.nowMs;
    this.dbInitFailed = false;
  }

  isEnabled(): boolean {
    const dbPath = this.resolveDbPath();
    const otlp = this.resolveOtlpEndpoint();
    return Boolean(dbPath || otlp);
  }

  private resolveDbPath(): string | undefined {
    return (this.dbPath ?? process.env.SAUL_TELEMETRY_DB_PATH?.trim()) || undefined;
  }

  private resolveOtlpEndpoint(): string | undefined {
    const raw = (this.otlpEndpoint ?? process.env.SAUL_OTLP_ENDPOINT?.trim()) || undefined;
    if (!raw) return undefined;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
      return u.toString();
    } catch {
      return undefined;
    }
  }

  private pruneActiveTurns(now: number): void {
    for (const [key, turn] of this.activeTurns) {
      if (now - turn.startTimeMs > TURN_TTL_MS) this.activeTurns.delete(key);
    }
    while (this.activeTurns.size > TURN_MAX) {
      const oldest = this.activeTurns.keys().next().value;
      if (oldest === undefined) break;
      this.activeTurns.delete(oldest);
    }
  }

  beginTurn(sessionKey: string, attributes?: Record<string, unknown>): { traceId: string; spanId: string } {
    const now = this.nowMs();
    this.pruneActiveTurns(now);
    const key = sessionKey.trim();
    const sessionHash = hashSessionKey(key) ?? 'anon';
    const turn: ActiveTurn = {
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      sessionHash,
      startTimeMs: now,
      attributes: sanitizeSpanAttributes(attributes),
    };
    if (key) this.activeTurns.set(key, turn);
    return { traceId: turn.traceId, spanId: turn.spanId };
  }

  getActiveTurn(sessionKey?: string): { traceId: string; spanId: string; sessionHash: string } | undefined {
    if (!sessionKey) return undefined;
    const turn = this.activeTurns.get(sessionKey.trim());
    if (!turn) return undefined;
    if (this.nowMs() - turn.startTimeMs > TURN_TTL_MS) {
      this.activeTurns.delete(sessionKey.trim());
      return undefined;
    }
    return { traceId: turn.traceId, spanId: turn.spanId, sessionHash: turn.sessionHash };
  }

  annotateTurn(sessionKey: string | undefined, attributes: Record<string, unknown>): void {
    if (!sessionKey) return;
    const turn = this.activeTurns.get(sessionKey.trim());
    if (!turn) return;
    Object.assign(turn.attributes, sanitizeSpanAttributes(attributes));
  }

  endTurn(
    sessionKey: string | undefined,
    status: TelemetrySpanStatus = 'ok',
    extraAttributes?: Record<string, unknown>,
  ): void {
    if (!sessionKey) return;
    const key = sessionKey.trim();
    const turn = this.activeTurns.get(key);
    if (!turn) return;
    this.activeTurns.delete(key);
    const now = this.nowMs();
    this.recordSpan({
      traceId: turn.traceId,
      spanId: turn.spanId,
      kind: 'turn',
      name: 'saul.turn',
      status,
      startTimeMs: turn.startTimeMs,
      durationMs: Math.max(0, now - turn.startTimeMs),
      sessionHash: turn.sessionHash,
      attributes: { ...turn.attributes, ...sanitizeSpanAttributes(extraAttributes) },
    });
  }

  recordSpan(input: {
    kind: TelemetrySpanKind;
    name: string;
    status: TelemetrySpanStatus;
    startTimeMs?: number;
    durationMs: number;
    sessionKey?: string;
    sessionHash?: string;
    traceId?: string;
    spanId?: string;
    parentSpanId?: string;
    attributes?: Record<string, unknown>;
  }): void {
    try {
      if (!this.isEnabled()) return;
      const now = this.nowMs();
      const active = input.sessionKey ? this.getActiveTurn(input.sessionKey) : undefined;
      const durationMs = Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0));
      const startTimeMs = Math.round(
        Number.isFinite(input.startTimeMs) ? (input.startTimeMs as number) : now - durationMs,
      );
      const span: TelemetrySpanRecord = {
        traceId: input.traceId ?? active?.traceId ?? generateTraceId(),
        spanId: input.spanId ?? generateSpanId(),
        ...(input.parentSpanId ?? (input.kind !== 'turn' ? active?.spanId : undefined)
          ? { parentSpanId: input.parentSpanId ?? (input.kind !== 'turn' ? active?.spanId : undefined) }
          : {}),
        kind: input.kind,
        name: String(input.name).slice(0, 64),
        status: input.status,
        startTimeMs,
        durationMs,
        ...(input.sessionHash ?? active?.sessionHash ?? hashSessionKey(input.sessionKey)
          ? { sessionHash: input.sessionHash ?? active?.sessionHash ?? hashSessionKey(input.sessionKey) }
          : {}),
        attributes: sanitizeSpanAttributes(input.attributes),
      };

      if (this.queue.length >= this.maxQueue) {
        this.queue.shift();
      }
      this.queue.push(span);
      this.scheduleDrain();
    } catch {
      // Telemetry must NEVER disrupt chat or tool execution.
    }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this.flushSync();
    }).unref?.();
  }

  private ensureDb(): DatabaseSync | null {
    if (this.db) return this.db;
    if (this.dbInitFailed) return null;
    const dbPath = this.resolveDbPath();
    if (!dbPath) return null;
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      initTelemetrySchema(db);
      this.db = db;
      return db;
    } catch {
      this.dbInitFailed = true;
      return null;
    }
  }

  /** Synchronously flush pending spans to SQLite and fire-and-forget OTLP export. Safe in all error modes. */
  flushSync(): number {
    if (this.queue.length === 0) return 0;
    const batch = this.queue.splice(0, this.queue.length);

    try {
      const db = this.ensureDb();
      if (db) {
        const stmt = db.prepare(
          `INSERT INTO telemetry_spans
           (trace_id, span_id, parent_span_id, kind, name, status, start_time_ms, duration_ms, session_hash, attributes_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const s of batch) {
          stmt.run(
            s.traceId,
            s.spanId,
            s.parentSpanId ?? null,
            s.kind,
            s.name,
            s.status,
            s.startTimeMs,
            s.durationMs,
            s.sessionHash ?? null,
            JSON.stringify(s.attributes),
          );
          this.writeCount += 1;
        }
        if (this.writeCount >= PRUNE_EVERY_N_WRITES || batch.length >= PRUNE_EVERY_N_WRITES) {
          this.writeCount = 0;
          this.pruneDatabase(db);
        }
      }
    } catch {
      // Never propagate SQLite failures to callers.
    }

    const endpoint = this.resolveOtlpEndpoint();
    if (endpoint) {
      try {
        const body = JSON.stringify(buildOtlpTracePayload(batch));
        void Promise.resolve(
          this.fetchImpl(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal: AbortSignal.timeout(this.otlpTimeoutMs),
          }),
        ).catch(() => undefined);
      } catch {
        // Ignore OTLP export errors.
      }
    }

    return batch.length;
  }

  pruneDatabase(db?: DatabaseSync): void {
    const target = db ?? this.db;
    if (!target) return;
    try {
      const cutoff = this.nowMs() - this.retentionDays * 86_400_000;
      target.prepare('DELETE FROM telemetry_spans WHERE start_time_ms < ?').run(cutoff);
      target
        .prepare(
          `DELETE FROM telemetry_spans
           WHERE id NOT IN (SELECT id FROM telemetry_spans ORDER BY id DESC LIMIT ?)`,
        )
        .run(Math.max(1, this.maxRows));
    } catch {
      // Best-effort retention cleanup.
    }
  }

  close(): void {
    try {
      this.flushSync();
    } catch {
      // ignore
    }
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
    this.activeTurns.clear();
  }
}

export const saulTelemetry = new SaulTelemetry();

export function registerSaulTelemetry(
  api: OpenClawPluginApi,
  options: SaulTelemetryOptions = {},
  instance: SaulTelemetry = saulTelemetry,
): SaulTelemetry {
  if (Object.keys(options).length > 0) {
    instance.configure(options);
  }

  api.on('before_prompt_build', (_event, context) => {
    const sessionKey = context.sessionKey;
    if (!sessionKey) return;
    const kind = chatKind(sessionKey);
    instance.beginTurn(sessionKey, { chatKind: kind });
  });

  api.on('after_tool_call', (event, context) => {
    const ev = event as { toolName?: string; durationMs?: number; error?: unknown };
    const toolName = typeof ev.toolName === 'string' ? ev.toolName : 'unknown';
    // Saul's own tools emit detailed spans with richer metadata; capture any third-party/built-in tool calls here.
    if (toolName.startsWith('saul_')) return;
    instance.recordSpan({
      kind: 'tool_call',
      name: `tool.${toolName}`,
      status: ev.error ? 'error' : 'ok',
      durationMs: typeof ev.durationMs === 'number' ? ev.durationMs : 0,
      sessionKey: context.sessionKey,
      attributes: {
        toolName,
        chatKind: chatKind(context.sessionKey),
      },
    });
  });

  api.on('agent_end', (event, context) => {
    const ev = event as { success?: boolean; durationMs?: number } | undefined;
    const status: TelemetrySpanStatus = ev?.success === false ? 'error' : 'ok';
    instance.endTurn(context.sessionKey, status);
  });

  return instance;
}
