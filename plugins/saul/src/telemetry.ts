import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import {
  redactDatabaseUrl,
  resolveDatabaseBackend,
  resolveDatabaseUrl,
  type DatabaseBackend,
} from './pg-client.js';
import { PgTelemetryStore } from './pg-telemetry-store.js';
import { chatKind, turnTrust, type TurnTrustRegistry } from './remember.js';

export type TelemetrySpanKind =
  | 'turn'
  | 'rag_recall'
  | 'document_parse'
  | 'tool_call'
  | 'tts_synth'
  | 'whatsapp_delivery'
  | 'whatsapp_reaction'
  | 'hitl_approval'
  | 'llm_call'
  | 'compaction'
  | 'context_prune';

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

export interface SaulTelemetryLogger {
  warn: (message: string) => void;
}

export interface SaulTelemetryStats {
  droppedSpans: number;
  queuedSpans: number;
  deferredSpans: number;
  prefixHydrated: boolean;
}

export interface SaulTelemetryOptions {
  dbPath?: string;
  dbBackend?: DatabaseBackend;
  databaseUrl?: string;
  pgStore?: PgTelemetryStore;
  otlpEndpoint?: string;
  retentionDays?: number;
  maxRows?: number;
  maxQueue?: number;
  otlpTimeoutMs?: number;
  llmSpanCommitDelayMs?: number;
  warnIntervalMs?: number;
  logger?: SaulTelemetryLogger;
  fetchImpl?: typeof globalThis.fetch;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_RETENTION_DAYS = 7;
export const DEFAULT_MAX_ROWS = 10_000;
const DEFAULT_MAX_QUEUE = 256;
const DEFAULT_OTLP_TIMEOUT_MS = 2_000;
const DEFAULT_LLM_SPAN_COMMIT_DELAY_MS = 50;
const DEFAULT_WARN_INTERVAL_MS = 30_000;
const PRUNE_EVERY_N_WRITES = 50;
const TURN_TTL_MS = 10 * 60_000;
const TURN_MAX = 256;
const MAX_TRACKED_SESSIONS = 256;
const PENDING_TTL_MS = 5 * 60_000;

/**
 * Strict allowlist of safe metadata attribute keys.
 * NEVER allow raw prompts, user text, reply bodies, image descriptions, phone numbers, or API keys.
 */
const ALLOWED_ATTR_KEYS = new Set<string>([
  'action',
  'afterTokens',
  'approvalIdPrefix',
  'approvalStatus',
  'attachedVoice',
  'audioBytes',
  'audioMs',
  'beforeTokens',
  'cacheHit',
  'cacheHitRatio',
  'cacheWriteTokens',
  'cachedTokens',
  'chatKind',
  'chunkCount',
  'circuitOpen',
  'compactedCount',
  'compactingCount',
  'contextBudget',
  'contextUtilization',
  'decisionChannel',
  'deduplicated',
  'docBytes',
  'docFormat',
  'docHash',
  'docStatus',
  'englishChars',
  'failureKind',
  'fallbackReason',
  'format',
  'ftsUsed',
  'hasImage',
  'historyMessagesCount',
  'hitCount',
  'imageFailed',
  'imagesCount',
  'inboundVoice',
  'llmStepCount',
  'marginTo1200',
  'marginTo900',
  'messageCount',
  'namespaceCount',
  'originalBytes',
  'outputTokens',
  'ownerOnly',
  'pageCount',
  'passiveGuardReason',
  'policy',
  'prefixChanged',
  'prefixDeltaChars',
  'promptTokens',
  'providerModel',
  'pruneReason',
  'prunedBytes',
  'reactionEmojiCode',
  'reactionKind',
  'reactionOutcome',
  'reactionTarget',
  'reason',
  'relocatableChanged',
  'replacedThinking',
  'requestBytes',
  'rerankCandidateCount',
  'rerankEligible',
  'rerankFallbackReason',
  'rerankLatencyMs',
  'rerankUsed',
  'riskTagCount',
  'savedBytes',
  'savedTokens',
  'scope',
  'selectedChunks',
  'source',
  'style',
  'systemPromptChars',
  'systemPromptHash',
  'taintBlocked',
  'taintCarried',
  'taintSource',
  'tainted',
  'toolName',
  'toolsChanged',
  'toolsHash',
  'top1RerankScore',
  'top1Score',
  'top1TextScore',
  'top1VectorScore',
  'totalTokens',
  'truncated',
  'truncatedPages',
  'ttfbMs',
  'ttftMs',
  'voiceMandatory',
  'voiceOutcome',
  'voiceReason',
  'weatherOk',
]);

const SENSITIVE_VALUE_RE =
  /(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|AQ\.[A-Za-z0-9._-]{16,}|Bearer\s+\S+|postgres(?:ql)?:\/\/[^@\s]+@|\+?\d{10,15}|-----BEGIN|(?:^|[\s=:("'\[])(?:\/(?:Users|home|etc|var|tmp|root)\/|[A-Za-z]:\\))/iu;

function canonicalSerialize(value: unknown, seen = new WeakSet<object>()): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item, seen)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalSerialize((value as Record<string, unknown>)[k], seen)}`)
    .join(',')}}`;
}

const RELOCATABLE_BOUNDARY_OPEN = '<!-- OPENCLAW-RELOCATABLE-BOUNDARY -->';
const RELOCATABLE_BOUNDARY_CLOSE = '<!-- /OPENCLAW-RELOCATABLE-BOUNDARY -->';

/**
 * Split a system prompt around OpenClaw's relocatable boundary markers so dynamic tail/relocatable
 * blocks do not trigger false stable-prefix mutations. Only splits when markers are unambiguous
 * (single opening marker before single closing marker).
 */
export function splitRelocatableSystemPrompt(systemPrompt: string): {
  stablePrompt: string;
  relocatableBlock: string;
} {
  const openIdx = systemPrompt.indexOf(RELOCATABLE_BOUNDARY_OPEN);
  if (openIdx < 0) return { stablePrompt: systemPrompt, relocatableBlock: '' };
  const closeIdx = systemPrompt.indexOf(RELOCATABLE_BOUNDARY_CLOSE);
  if (closeIdx < openIdx) return { stablePrompt: systemPrompt, relocatableBlock: '' };
  if (systemPrompt.indexOf(RELOCATABLE_BOUNDARY_OPEN, openIdx + RELOCATABLE_BOUNDARY_OPEN.length) !== -1) {
    return { stablePrompt: systemPrompt, relocatableBlock: '' };
  }
  if (systemPrompt.indexOf(RELOCATABLE_BOUNDARY_CLOSE, closeIdx + RELOCATABLE_BOUNDARY_CLOSE.length) !== -1) {
    return { stablePrompt: systemPrompt, relocatableBlock: '' };
  }
  const before = systemPrompt.slice(0, openIdx);
  const relocatableBlock = systemPrompt.slice(openIdx + RELOCATABLE_BOUNDARY_OPEN.length, closeIdx);
  const after = systemPrompt.slice(closeIdx + RELOCATABLE_BOUNDARY_CLOSE.length);
  return {
    stablePrompt: `${before}${after}`,
    relocatableBlock,
  };
}

/**
 * Compute single-step context window occupancy from either authoritative contextUsage,
 * per-step normalized cumulative promptTokens (when llmStepCount > 1), or raw promptTokens.
 */
export function resolveContextUtilization(params: {
  promptTokens: number;
  contextUsagePromptTokens?: number;
  contextBudget: number;
  llmStepCount: number;
}): { windowPromptTokens: number; contextUtilization: number } {
  const budget = safeNonNegNumber(params.contextBudget);
  if (budget <= 0) {
    return { windowPromptTokens: 0, contextUtilization: 0 };
  }
  let windowPromptTokens: number;
  if (
    typeof params.contextUsagePromptTokens === 'number' &&
    Number.isFinite(params.contextUsagePromptTokens) &&
    params.contextUsagePromptTokens > 0
  ) {
    windowPromptTokens = params.contextUsagePromptTokens;
  } else {
    const promptTokens = safeNonNegNumber(params.promptTokens);
    const steps =
      typeof params.llmStepCount === 'number' && Number.isFinite(params.llmStepCount) ? params.llmStepCount : 1;
    windowPromptTokens = steps > 1 ? Math.round(promptTokens / steps) : promptTokens;
  }
  return {
    windowPromptTokens,
    contextUtilization: windowPromptTokens / budget,
  };
}

/** Deterministic 12-hex SHA-256 content hash for observability; never returns plaintext. */
export function hashStableContent(input: unknown): string {
  const normalized = typeof input === 'string' ? input : canonicalSerialize(input);
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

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
    PRAGMA busy_timeout = 3000;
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

interface SessionPrefixState {
  systemPromptHash: string;
  relocatableHash?: string;
  toolsHash: string;
  systemPromptChars: number;
  updatedAt: number;
}

interface PendingLlmInput {
  startTimeMs: number;
  sessionKey?: string;
  systemPromptHash: string;
  toolsHash: string;
  systemPromptChars: number;
  prefixChanged: boolean;
  prefixDeltaChars: number;
  relocatableChanged: boolean;
  toolsChanged: boolean;
  historyMessagesCount: number;
  imagesCount: number;
  llmStepCount: number;
  ttfbMs?: number;
  requestBytes?: number;
  outputRecorded: boolean;
  spanRef?: TelemetrySpanRecord;
  deferredCommitTimer?: ReturnType<typeof setTimeout>;
  deferredCommitted?: boolean;
}

interface UnreconciledFirstTurn {
  sessionKey?: string;
  runId?: string;
  systemPromptHash: string;
  toolsHash: string;
  systemPromptChars: number;
  pendingRef?: PendingLlmInput;
  spanRef?: TelemetrySpanRecord;
}

interface PendingCompaction {
  startTimeMs: number;
  messageCount: number;
  compactingCount?: number;
  beforeTokens?: number;
}

function safeNonNegNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function trimBoundedMap<V>(map: Map<string, V>, max: number, isExpired?: (v: V) => boolean): void {
  if (isExpired) {
    for (const [k, v] of map) {
      if (isExpired(v)) map.delete(k);
    }
  }
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class SaulTelemetry {
  private dbPath: string | undefined;
  private dbBackend: DatabaseBackend | undefined;
  private databaseUrl: string | undefined;
  private envOverride: NodeJS.ProcessEnv | undefined;
  private otlpEndpoint: string | undefined;
  private retentionDays: number;
  private maxRows: number;
  private maxQueue: number;
  private otlpTimeoutMs: number;
  private llmSpanCommitDelayMs: number;
  private warnIntervalMs: number;
  private logger: SaulTelemetryLogger;
  private fetchImpl: typeof globalThis.fetch;
  private nowMs: () => number;

  private db: DatabaseSync | null = null;
  private dbInitFailed = false;
  private pgStore: PgTelemetryStore | null = null;
  private ownsPgStore = false;
  private pgInitFailed = false;
  private pgFlushChain: Promise<void> = Promise.resolve();
  private prefixHydrated = false;
  private pgHydratePromise: Promise<number> | null = null;
  private writeCount = 0;
  private pgWriteCount = 0;
  private droppedSpansCount = 0;
  private lastFlushWarnAt = -Infinity;
  private readonly queue: TelemetrySpanRecord[] = [];
  private drainScheduled = false;
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly sessionPrefixState = new Map<string, SessionPrefixState>();
  private readonly unreconciledFirstTurns = new Map<string, UnreconciledFirstTurn>();
  private readonly pendingLlmInputs = new Map<string, PendingLlmInput>();
  private readonly completedLlmRuns = new Map<string, number>();
  private readonly pendingCompactions = new Map<string, PendingCompaction>();

  constructor(options: SaulTelemetryOptions = {}) {
    const env = options.env ?? process.env;
    this.envOverride = options.env;
    this.dbPath = (options.dbPath ?? env.SAUL_TELEMETRY_DB_PATH?.trim()) || undefined;
    this.dbBackend = options.dbBackend;
    this.databaseUrl = options.databaseUrl?.trim() || undefined;
    this.pgStore = options.pgStore ?? null;
    this.ownsPgStore = false;
    this.otlpEndpoint = (options.otlpEndpoint ?? env.SAUL_OTLP_ENDPOINT?.trim()) || undefined;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
    this.maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
    this.otlpTimeoutMs = options.otlpTimeoutMs ?? DEFAULT_OTLP_TIMEOUT_MS;
    this.llmSpanCommitDelayMs = Math.max(0, options.llmSpanCommitDelayMs ?? DEFAULT_LLM_SPAN_COMMIT_DELAY_MS);
    this.warnIntervalMs = Math.max(0, options.warnIntervalMs ?? DEFAULT_WARN_INTERVAL_MS);
    this.logger = options.logger ?? { warn: (msg: string) => console.warn(msg) };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    if (this.hasPgTarget()) {
      void this.hydratePrefixState().catch(() => 0);
    }
  }

  get droppedSpans(): number {
    return this.droppedSpansCount;
  }

  getStats(): SaulTelemetryStats {
    let deferredSpans = 0;
    for (const p of this.pendingLlmInputs.values()) {
      if (p.spanRef && !p.deferredCommitted) deferredSpans += 1;
    }
    return {
      droppedSpans: this.droppedSpansCount,
      queuedSpans: this.queue.length,
      deferredSpans,
      prefixHydrated: this.prefixHydrated,
    };
  }

  private warnRateLimited(reason: string, droppedCount: number): void {
    const now = this.nowMs();
    if (now - this.lastFlushWarnAt < this.warnIntervalMs) return;
    this.lastFlushWarnAt = now;
    const safeReason = redactDatabaseUrl(String(reason ?? 'unknown')).slice(0, 180);
    try {
      this.logger.warn(
        `[saul-telemetry] flush failed (dropped=${droppedCount}, totalDropped=${this.droppedSpansCount}): ${safeReason}`,
      );
    } catch {
      // Never throw from logger.
    }
  }

  configure(options: SaulTelemetryOptions): void {
    this.close();
    const env = options.env ?? process.env;
    if ('env' in options) this.envOverride = options.env;
    if ('dbPath' in options) {
      this.dbPath = options.dbPath?.trim() || undefined;
    } else if (!this.dbPath && env.SAUL_TELEMETRY_DB_PATH?.trim()) {
      this.dbPath = env.SAUL_TELEMETRY_DB_PATH.trim();
    }
    if ('dbBackend' in options) this.dbBackend = options.dbBackend;
    if ('databaseUrl' in options) this.databaseUrl = options.databaseUrl?.trim() || undefined;
    if ('pgStore' in options) {
      this.pgStore = options.pgStore ?? null;
      this.ownsPgStore = false;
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
    if (options.llmSpanCommitDelayMs !== undefined) {
      this.llmSpanCommitDelayMs = Math.max(0, options.llmSpanCommitDelayMs);
    }
    if (options.warnIntervalMs !== undefined) {
      this.warnIntervalMs = Math.max(0, options.warnIntervalMs);
    }
    if (options.logger) this.logger = options.logger;
    if (options.fetchImpl) this.fetchImpl = options.fetchImpl;
    if (options.nowMs) this.nowMs = options.nowMs;
    this.dbInitFailed = false;
    this.pgInitFailed = false;
    this.prefixHydrated = false;
    this.pgHydratePromise = null;
    this.droppedSpansCount = 0;
    this.lastFlushWarnAt = -Infinity;
    if (this.hasPgTarget()) {
      void this.hydratePrefixState().catch(() => 0);
    }
  }

  private hasPgTarget(): boolean {
    if (this.pgStore) return true;
    const env = this.envOverride ?? process.env;
    if (resolveDatabaseBackend(this.dbBackend, env) !== 'postgres') return false;
    return Boolean(resolveDatabaseUrl(this.databaseUrl, env));
  }

  isEnabled(): boolean {
    return Boolean(this.hasPgTarget() || this.resolveDbPath() || this.resolveOtlpEndpoint());
  }

  private resolveDbPath(): string | undefined {
    const env = this.envOverride ?? process.env;
    return (this.dbPath ?? env.SAUL_TELEMETRY_DB_PATH?.trim()) || undefined;
  }

  private resolveOtlpEndpoint(): string | undefined {
    const env = this.envOverride ?? process.env;
    const raw = (this.otlpEndpoint ?? env.SAUL_OTLP_ENDPOINT?.trim()) || undefined;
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

  recordLlmInput(
    event: {
      runId?: string;
      sessionId?: string;
      systemPrompt?: string;
      historyMessages?: unknown[];
      imagesCount?: number;
      tools?: unknown[];
    },
    context?: { sessionKey?: string },
  ): void {
    try {
      const now = this.nowMs();
      trimBoundedMap(this.pendingLlmInputs, MAX_TRACKED_SESSIONS, (v) => now - v.startTimeMs > PENDING_TTL_MS);
      trimBoundedMap(this.sessionPrefixState, MAX_TRACKED_SESSIONS);

      const sessionKey = (context?.sessionKey ?? event.sessionId ?? '').trim() || undefined;
      const sessionHash = hashSessionKey(sessionKey);
      const systemPromptStr = typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
      const { stablePrompt, relocatableBlock } = splitRelocatableSystemPrompt(systemPromptStr);
      const systemPromptHash = hashStableContent(stablePrompt);
      const relocatableHash = relocatableBlock.length > 0 ? hashStableContent(relocatableBlock) : undefined;
      const toolsHash = hashStableContent(Array.isArray(event.tools) ? event.tools : []);
      const systemPromptChars = systemPromptStr.length;
      const historyMessagesCount = Array.isArray(event.historyMessages) ? event.historyMessages.length : 0;
      const imagesCount = Math.round(safeNonNegNumber(event.imagesCount));

      // Hydrate prior session prefix hashes once on cold start so restarts do not mask prefix mutations.
      if (sessionHash && !this.prefixHydrated) {
        if (this.hasPgTarget()) {
          void this.hydratePrefixState().catch(() => 0);
        } else {
          this.hydratePrefixStateFromSqliteSync();
        }
      }

      let prefixChanged = false;
      let prefixDeltaChars = 0;
      let relocatableChanged = false;
      let toolsChanged = false;
      let awaitingPgHydration = false;
      if (sessionHash) {
        const prev = this.sessionPrefixState.get(sessionHash);
        if (prev) {
          prefixChanged = prev.systemPromptHash !== systemPromptHash;
          prefixDeltaChars = systemPromptChars - prev.systemPromptChars;
          relocatableChanged = Boolean(
            prev.relocatableHash && relocatableHash && prev.relocatableHash !== relocatableHash,
          );
          toolsChanged = prev.toolsHash !== toolsHash;
        } else if (!this.prefixHydrated && this.hasPgTarget()) {
          awaitingPgHydration = true;
        }
        this.sessionPrefixState.delete(sessionHash);
        this.sessionPrefixState.set(sessionHash, {
          systemPromptHash,
          ...(relocatableHash ? { relocatableHash } : {}),
          toolsHash,
          systemPromptChars,
          updatedAt: now,
        });
        trimBoundedMap(this.sessionPrefixState, MAX_TRACKED_SESSIONS);
      }

      const runId = typeof event.runId === 'string' ? event.runId.trim() : '';
      if (sessionKey) {
        this.commitDeferredSpansForSession(sessionKey);
      }
      let pendingEntry: PendingLlmInput | undefined;
      if (runId) {
        const existing = this.pendingLlmInputs.get(runId);
        if (existing?.spanRef && !existing.deferredCommitted) {
          this.commitDeferredLlmSpan(runId);
        }
        const llmStepCount = existing && !existing.outputRecorded ? existing.llmStepCount + 1 : 1;
        this.completedLlmRuns.delete(runId);
        this.pendingLlmInputs.delete(runId);
        pendingEntry = {
          startTimeMs: now,
          sessionKey,
          systemPromptHash,
          toolsHash,
          systemPromptChars,
          prefixChanged,
          prefixDeltaChars,
          relocatableChanged,
          toolsChanged,
          historyMessagesCount,
          imagesCount,
          llmStepCount,
          outputRecorded: false,
        };
        this.pendingLlmInputs.set(runId, pendingEntry);
        trimBoundedMap(this.pendingLlmInputs, MAX_TRACKED_SESSIONS);
      }

      if (sessionHash && awaitingPgHydration && !this.unreconciledFirstTurns.has(sessionHash)) {
        this.unreconciledFirstTurns.set(sessionHash, {
          sessionKey,
          ...(runId ? { runId } : {}),
          systemPromptHash,
          toolsHash,
          systemPromptChars,
          ...(pendingEntry ? { pendingRef: pendingEntry } : {}),
        });
        trimBoundedMap(this.unreconciledFirstTurns, MAX_TRACKED_SESSIONS);
      }

      if (sessionKey) {
        this.annotateTurn(sessionKey, {
          systemPromptHash,
          toolsHash,
          systemPromptChars,
          prefixChanged,
          ...(prefixChanged || prefixDeltaChars !== 0 ? { prefixDeltaChars } : {}),
          ...(relocatableChanged ? { relocatableChanged: true } : {}),
          toolsChanged,
          historyMessagesCount,
          imagesCount,
        });
      }
    } catch {
      // Telemetry must never disrupt chat execution.
    }
  }

  recordLlmOutput(
    event: {
      runId?: string;
      sessionId?: string;
      provider?: string;
      model?: string;
      resolvedRef?: string;
      contextTokenBudget?: number;
      usage?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        total?: number;
        contextUsage?: {
          state?: string;
          promptTokens?: number;
        };
      };
    },
    context?: { sessionKey?: string },
  ): void {
    try {
      const now = this.nowMs();
      const runId = typeof event.runId === 'string' ? event.runId.trim() : '';
      const pending = runId ? this.pendingLlmInputs.get(runId) : undefined;
      if (pending) {
        pending.outputRecorded = true;
      }
      if (runId) {
        this.completedLlmRuns.set(runId, now);
        trimBoundedMap(this.completedLlmRuns, MAX_TRACKED_SESSIONS, (ts) => now - ts > PENDING_TTL_MS);
      }

      const usage = event.usage ?? {};
      const uncachedInput = safeNonNegNumber(usage.input);
      const cachedTokens = safeNonNegNumber(usage.cacheRead);
      const cacheWriteTokens = safeNonNegNumber(usage.cacheWrite);
      const promptTokens = uncachedInput + cachedTokens + cacheWriteTokens;
      const outputTokens = safeNonNegNumber(usage.output);
      const totalTokens =
        usage.total !== undefined ? safeNonNegNumber(usage.total) : promptTokens + outputTokens;
      const cacheHitRatio = promptTokens > 0 ? cachedTokens / promptTokens : 0;
      const contextBudget = safeNonNegNumber(event.contextTokenBudget);
      const contextUsagePromptTokens =
        usage.contextUsage?.state === 'available'
          ? safeNonNegNumber(usage.contextUsage.promptTokens) || undefined
          : undefined;
      const llmStepCount = pending?.llmStepCount ?? 1;
      const { contextUtilization } = resolveContextUtilization({
        promptTokens,
        contextUsagePromptTokens,
        contextBudget,
        llmStepCount,
      });

      const sessionKey = (context?.sessionKey ?? pending?.sessionKey ?? event.sessionId ?? '').trim() || undefined;
      const providerModel =
        event.resolvedRef ||
        (event.provider && event.model ? `${event.provider}/${event.model}` : event.model || event.provider || '');

      const durationMs = pending ? Math.max(0, now - pending.startTimeMs) : 0;
      const shouldDeferForEnrichment = Boolean(
        runId &&
          pending &&
          this.llmSpanCommitDelayMs > 0 &&
          pending.ttfbMs === undefined &&
          pending.requestBytes === undefined,
      );
      const spanInput = {
        kind: 'llm_call' as const,
        name: 'saul.llm_call',
        status: 'ok' as const,
        ...(pending ? { startTimeMs: pending.startTimeMs } : {}),
        durationMs,
        sessionKey,
        attributes: {
          chatKind: chatKind(sessionKey),
          ...(providerModel ? { providerModel } : {}),
          ...(pending
            ? {
                systemPromptHash: pending.systemPromptHash,
                toolsHash: pending.toolsHash,
                systemPromptChars: pending.systemPromptChars,
                prefixChanged: pending.prefixChanged,
                ...(pending.prefixChanged || pending.prefixDeltaChars !== 0
                  ? { prefixDeltaChars: pending.prefixDeltaChars }
                  : {}),
                ...(pending.relocatableChanged ? { relocatableChanged: true } : {}),
                ...(llmStepCount > 1 ? { llmStepCount } : {}),
                toolsChanged: pending.toolsChanged,
                historyMessagesCount: pending.historyMessagesCount,
                imagesCount: pending.imagesCount,
                ...(pending.ttfbMs !== undefined ? { ttfbMs: pending.ttfbMs } : {}),
                ...(pending.requestBytes !== undefined ? { requestBytes: pending.requestBytes } : {}),
              }
            : {}),
          promptTokens,
          cachedTokens,
          cacheWriteTokens,
          outputTokens,
          totalTokens,
          cacheHitRatio,
          ...(contextBudget > 0 ? { contextBudget, contextUtilization } : { contextUtilization: 0 }),
        },
      };

      const emittedSpan = shouldDeferForEnrichment
        ? this.buildSpanRecord(spanInput)
        : this.recordSpanAndReturn(spanInput);

      if (pending && emittedSpan) {
        pending.spanRef = emittedSpan;
        pending.deferredCommitted = !shouldDeferForEnrichment;
        if (shouldDeferForEnrichment) {
          if (pending.deferredCommitTimer) clearTimeout(pending.deferredCommitTimer);
          pending.deferredCommitTimer = setTimeout(() => {
            this.commitDeferredLlmSpan(runId);
          }, this.llmSpanCommitDelayMs);
          pending.deferredCommitTimer.unref?.();
        }
      }

      const sessionHash = hashSessionKey(sessionKey);
      if (sessionHash && emittedSpan) {
        const unreconciled = this.unreconciledFirstTurns.get(sessionHash);
        if (unreconciled && (!unreconciled.runId || !runId || unreconciled.runId === runId)) {
          unreconciled.spanRef = emittedSpan;
        }
      }
    } catch {
      // Telemetry must never disrupt chat execution.
    }
  }

  recordModelCallEnded(
    event: {
      runId?: string;
      sessionKey?: string;
      sessionId?: string;
      provider?: string;
      model?: string;
      durationMs?: number;
      outcome?: 'completed' | 'error';
      errorCategory?: string;
      failureKind?: string;
      requestPayloadBytes?: number;
      timeToFirstByteMs?: number;
      contextTokenBudget?: number;
    },
    context?: { sessionKey?: string },
  ): void {
    try {
      const runId = typeof event.runId === 'string' ? event.runId.trim() : '';
      const pending = runId ? this.pendingLlmInputs.get(runId) : undefined;
      const alreadyRecorded = pending ? pending.outputRecorded : Boolean(runId && this.completedLlmRuns.has(runId));
      const sessionKey =
        (context?.sessionKey ?? event.sessionKey ?? pending?.sessionKey ?? event.sessionId ?? '').trim() || undefined;
      const ttfbMs =
        typeof event.timeToFirstByteMs === 'number' && Number.isFinite(event.timeToFirstByteMs)
          ? Math.max(0, event.timeToFirstByteMs)
          : undefined;
      const requestBytes =
        typeof event.requestPayloadBytes === 'number' && Number.isFinite(event.requestPayloadBytes)
          ? Math.max(0, event.requestPayloadBytes)
          : undefined;

      if (event.outcome === 'error') {
        if (sessionKey) {
          this.commitDeferredSpansForSession(sessionKey);
        }
        if (!alreadyRecorded) {
          const providerModel =
            event.provider && event.model ? `${event.provider}/${event.model}` : event.model || event.provider || '';
          const contextBudget = safeNonNegNumber(event.contextTokenBudget);
          this.recordSpan({
            kind: 'llm_call',
            name: 'saul.llm_call',
            status: 'error',
            ...(pending ? { startTimeMs: pending.startTimeMs } : {}),
            durationMs: safeNonNegNumber(event.durationMs),
            sessionKey,
            attributes: {
              chatKind: chatKind(sessionKey),
              ...(providerModel ? { providerModel } : {}),
              failureKind: event.failureKind ?? event.errorCategory ?? 'error',
              ...(ttfbMs !== undefined ? { ttfbMs } : {}),
              ...(requestBytes !== undefined ? { requestBytes } : {}),
              ...(contextBudget > 0 ? { contextBudget } : {}),
              ...(pending
                ? {
                    systemPromptHash: pending.systemPromptHash,
                    toolsHash: pending.toolsHash,
                    systemPromptChars: pending.systemPromptChars,
                    prefixChanged: pending.prefixChanged,
                    ...(pending.prefixChanged || pending.prefixDeltaChars !== 0
                      ? { prefixDeltaChars: pending.prefixDeltaChars }
                      : {}),
                    ...(pending.relocatableChanged ? { relocatableChanged: true } : {}),
                    ...(pending.llmStepCount > 1 ? { llmStepCount: pending.llmStepCount } : {}),
                    toolsChanged: pending.toolsChanged,
                    historyMessagesCount: pending.historyMessagesCount,
                    imagesCount: pending.imagesCount,
                  }
                : {}),
            },
          });
        }
        if (runId) this.pendingLlmInputs.delete(runId);
        return;
      }

      if (event.outcome === 'completed') {
        if (pending && !pending.outputRecorded) {
          if (ttfbMs !== undefined) pending.ttfbMs = ttfbMs;
          if (requestBytes !== undefined) pending.requestBytes = requestBytes;
        } else {
          if (pending?.spanRef) {
            const patch = sanitizeSpanAttributes({
              ...(ttfbMs !== undefined ? { ttfbMs } : {}),
              ...(requestBytes !== undefined ? { requestBytes } : {}),
            });
            Object.assign(pending.spanRef.attributes, patch);
            if (!pending.deferredCommitted && runId) {
              this.commitDeferredLlmSpan(runId);
            }
          }
          if (sessionKey && ttfbMs !== undefined) {
            this.annotateTurn(sessionKey, { ttfbMs });
          }
          if (runId) this.pendingLlmInputs.delete(runId);
        }
      }
    } catch {
      // Telemetry must never disrupt chat execution.
    }
  }

  recordBeforeCompaction(
    event: {
      messageCount?: number;
      compactingCount?: number;
      tokenCount?: number;
    },
    context?: { sessionKey?: string },
  ): void {
    try {
      const now = this.nowMs();
      trimBoundedMap(this.pendingCompactions, MAX_TRACKED_SESSIONS, (v) => now - v.startTimeMs > PENDING_TTL_MS);
      const sessionKey = (context?.sessionKey ?? '').trim();
      if (!sessionKey) return;
      this.pendingCompactions.delete(sessionKey);
      this.pendingCompactions.set(sessionKey, {
        startTimeMs: now,
        messageCount: Math.round(safeNonNegNumber(event.messageCount)),
        ...(typeof event.compactingCount === 'number' && Number.isFinite(event.compactingCount)
          ? { compactingCount: Math.max(0, Math.round(event.compactingCount)) }
          : {}),
        ...(typeof event.tokenCount === 'number' && Number.isFinite(event.tokenCount)
          ? { beforeTokens: Math.max(0, Math.round(event.tokenCount)) }
          : {}),
      });
      trimBoundedMap(this.pendingCompactions, MAX_TRACKED_SESSIONS);
    } catch {
      // Telemetry must never disrupt compaction.
    }
  }

  recordAfterCompaction(
    event: {
      messageCount?: number;
      compactedCount?: number;
      tokenCount?: number;
    },
    context?: { sessionKey?: string },
    opts: { taintCarried?: boolean } = {},
  ): void {
    try {
      const now = this.nowMs();
      const sessionKey = (context?.sessionKey ?? '').trim() || undefined;
      const pending = sessionKey ? this.pendingCompactions.get(sessionKey) : undefined;
      if (sessionKey) this.pendingCompactions.delete(sessionKey);

      const beforeTokens = pending?.beforeTokens;
      const afterTokens =
        typeof event.tokenCount === 'number' && Number.isFinite(event.tokenCount)
          ? Math.max(0, Math.round(event.tokenCount))
          : undefined;
      const savedTokens =
        beforeTokens !== undefined && afterTokens !== undefined ? Math.max(0, beforeTokens - afterTokens) : 0;
      const durationMs = pending ? Math.max(0, now - pending.startTimeMs) : 0;

      this.recordSpan({
        kind: 'compaction',
        name: 'saul.compaction',
        status: 'ok',
        ...(pending ? { startTimeMs: pending.startTimeMs } : {}),
        durationMs,
        sessionKey,
        attributes: {
          chatKind: chatKind(sessionKey),
          messageCount: Math.round(safeNonNegNumber(event.messageCount)),
          ...(pending?.compactingCount !== undefined ? { compactingCount: pending.compactingCount } : {}),
          compactedCount: Math.round(safeNonNegNumber(event.compactedCount)),
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          ...(afterTokens !== undefined ? { afterTokens } : {}),
          savedTokens,
          taintCarried: Boolean(opts.taintCarried),
        },
      });
    } catch {
      // Telemetry must never disrupt compaction.
    }
  }

  clearSessionState(sessionKey: string): void {
    const key = typeof sessionKey === 'string' ? sessionKey.trim() : '';
    if (!key) return;
    this.activeTurns.delete(key);
    const sessionHash = hashSessionKey(key);
    if (sessionHash) {
      this.sessionPrefixState.delete(sessionHash);
      this.unreconciledFirstTurns.delete(sessionHash);
    }
    this.pendingCompactions.delete(key);
    for (const [runId, pending] of this.pendingLlmInputs) {
      if (pending.sessionKey === key) {
        if (pending.deferredCommitTimer) clearTimeout(pending.deferredCommitTimer);
        this.pendingLlmInputs.delete(runId);
      }
    }
  }

  private hydratePrefixStateFromSqliteSync(): number {
    this.prefixHydrated = true;
    const db = this.ensureDb();
    if (!db) return 0;
    try {
      const rows = db
        .prepare(
          `SELECT session_hash, start_time_ms, attributes_json
           FROM telemetry_spans
           WHERE kind = 'llm_call' AND session_hash IS NOT NULL
           ORDER BY start_time_ms DESC, id DESC
           LIMIT 128`,
        )
        .all() as Array<{
        session_hash: string | null;
        start_time_ms: number;
        attributes_json: string;
      }>;
      let loaded = 0;
      for (const row of rows) {
        const hash = typeof row.session_hash === 'string' ? row.session_hash.trim() : '';
        if (!hash || this.sessionPrefixState.has(hash)) continue;
        let attrs: Record<string, unknown> = {};
        try {
          attrs = JSON.parse(String(row.attributes_json ?? '{}')) as Record<string, unknown>;
        } catch {
          continue;
        }
        const systemPromptHash = typeof attrs.systemPromptHash === 'string' ? attrs.systemPromptHash.trim() : '';
        if (!systemPromptHash) continue;
        const toolsHash = typeof attrs.toolsHash === 'string' ? attrs.toolsHash.trim() : '';
        const systemPromptChars =
          typeof attrs.systemPromptChars === 'number' && Number.isFinite(attrs.systemPromptChars)
            ? Math.max(0, Math.round(attrs.systemPromptChars))
            : 0;
        this.sessionPrefixState.set(hash, {
          systemPromptHash,
          toolsHash,
          systemPromptChars,
          updatedAt: Number(row.start_time_ms ?? 0),
        });
        loaded += 1;
      }
      trimBoundedMap(this.sessionPrefixState, MAX_TRACKED_SESSIONS);
      return loaded;
    } catch {
      return 0;
    }
  }

  /**
   * Hydrate per-session KV cache prefix baselines from PostgreSQL (or SQLite).
   * Reconciles any first-turn LLM snapshots captured while async PG hydration was in flight,
   * preventing false-negative first-turn prefix drift after restarts.
   */
  async hydratePrefixState(limit = 128): Promise<number> {
    if (this.hasPgTarget()) {
      if (this.pgHydratePromise) return await this.pgHydratePromise;
      const store = this.ensurePgStore();
      if (!store) {
        this.prefixHydrated = true;
        this.unreconciledFirstTurns.clear();
        return 0;
      }
      this.pgHydratePromise = store
        .loadRecentLlmPrefixes(limit)
        .then((loadedMap) => {
          let added = 0;
          for (const [sessionHash, baseline] of loadedMap) {
            const firstTurn = this.unreconciledFirstTurns.get(sessionHash);
            if (firstTurn) {
              this.unreconciledFirstTurns.delete(sessionHash);
              const prefixChanged = baseline.systemPromptHash !== firstTurn.systemPromptHash;
              const prefixDeltaChars = firstTurn.systemPromptChars - baseline.systemPromptChars;
              const toolsChanged = baseline.toolsHash !== firstTurn.toolsHash;
              if (firstTurn.pendingRef) {
                firstTurn.pendingRef.prefixChanged = prefixChanged;
                firstTurn.pendingRef.prefixDeltaChars = prefixDeltaChars;
                firstTurn.pendingRef.toolsChanged = toolsChanged;
              }
              if (firstTurn.spanRef) {
                const patch = sanitizeSpanAttributes({
                  prefixChanged,
                  ...(prefixChanged || prefixDeltaChars !== 0 ? { prefixDeltaChars } : {}),
                  toolsChanged,
                });
                Object.assign(firstTurn.spanRef.attributes, patch);
              }
              if (firstTurn.sessionKey) {
                this.annotateTurn(firstTurn.sessionKey, {
                  prefixChanged,
                  ...(prefixChanged || prefixDeltaChars !== 0 ? { prefixDeltaChars } : {}),
                  toolsChanged,
                });
              }
              added += 1;
              continue;
            }
            if (this.sessionPrefixState.has(sessionHash)) continue;
            this.sessionPrefixState.set(sessionHash, baseline);
            added += 1;
          }
          this.unreconciledFirstTurns.clear();
          trimBoundedMap(this.sessionPrefixState, MAX_TRACKED_SESSIONS);
          this.prefixHydrated = true;
          return added;
        })
        .catch(() => {
          this.unreconciledFirstTurns.clear();
          this.prefixHydrated = true;
          return 0;
        });
      return await this.pgHydratePromise;
    }
    return this.hydratePrefixStateFromSqliteSync();
  }

  private commitDeferredLlmSpan(runId: string): void {
    const pending = this.pendingLlmInputs.get(runId);
    if (!pending) return;
    if (pending.deferredCommitTimer) {
      clearTimeout(pending.deferredCommitTimer);
      pending.deferredCommitTimer = undefined;
    }
    if (pending.spanRef && !pending.deferredCommitted) {
      pending.deferredCommitted = true;
      this.enqueueSpan(pending.spanRef);
    }
  }

  private commitDeferredSpansForSession(sessionKey: string): void {
    for (const [runId, pending] of this.pendingLlmInputs) {
      if (pending.sessionKey === sessionKey && pending.spanRef && !pending.deferredCommitted) {
        this.commitDeferredLlmSpan(runId);
      }
    }
  }

  private commitAllDeferredLlmSpans(): void {
    for (const runId of [...this.pendingLlmInputs.keys()]) {
      this.commitDeferredLlmSpan(runId);
    }
  }

  private buildSpanRecord(input: {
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
  }): TelemetrySpanRecord | undefined {
    if (!this.isEnabled()) return undefined;
    const now = this.nowMs();
    const active = input.sessionKey ? this.getActiveTurn(input.sessionKey) : undefined;
    const durationMs = Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0));
    const startTimeMs = Math.round(
      Number.isFinite(input.startTimeMs) ? (input.startTimeMs as number) : now - durationMs,
    );
    return {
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
  }

  private enqueueSpan(span: TelemetrySpanRecord): void {
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift();
      this.droppedSpansCount += 1;
    }
    this.queue.push(span);
    this.scheduleDrain();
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
    this.recordSpanAndReturn(input);
  }

  private recordSpanAndReturn(input: {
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
  }): TelemetrySpanRecord | undefined {
    try {
      const span = this.buildSpanRecord(input);
      if (!span) return undefined;
      this.enqueueSpan(span);
      return span;
    } catch {
      // Telemetry must NEVER disrupt chat or tool execution.
      return undefined;
    }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this.drainQueueOnly();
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

  private ensurePgStore(): PgTelemetryStore | null {
    if (this.pgStore) return this.pgStore;
    if (this.pgInitFailed) return null;
    const env = this.envOverride ?? process.env;
    if (resolveDatabaseBackend(this.dbBackend, env) !== 'postgres') return null;
    const url = resolveDatabaseUrl(this.databaseUrl, env);
    if (!url) return null;
    try {
      this.pgStore = new PgTelemetryStore({ databaseUrl: url });
      this.ownsPgStore = true;
      return this.pgStore;
    } catch {
      this.pgInitFailed = true;
      return null;
    }
  }

  /** Synchronously flush all deferred + queued spans to SQLite (or enqueue async batch to PG) and fire-and-forget OTLP export. */
  flushSync(): number {
    this.commitAllDeferredLlmSpans();
    return this.drainQueueOnly();
  }

  private drainQueueOnly(): number {
    if (this.queue.length === 0) return 0;
    const batch = this.queue.splice(0, this.queue.length);

    const pgStore = this.ensurePgStore();
    if (pgStore) {
      const inputs = batch.map((s) => ({
        traceId: s.traceId,
        spanId: s.spanId,
        parentSpanId: s.parentSpanId ?? null,
        kind: s.kind,
        name: s.name,
        status: s.status,
        startTimeMs: s.startTimeMs,
        durationMs: s.durationMs,
        sessionHash: s.sessionHash ?? null,
        attributesJson: JSON.stringify(s.attributes),
      }));
      const shouldPrune =
        this.pgWriteCount + inputs.length >= PRUNE_EVERY_N_WRITES || inputs.length >= PRUNE_EVERY_N_WRITES;
      this.pgWriteCount = shouldPrune ? 0 : this.pgWriteCount + inputs.length;
      const retentionDays = this.retentionDays;
      const maxRows = this.maxRows;
      const now = this.nowMs();
      this.pgFlushChain = this.pgFlushChain
        .then(async () => {
          await pgStore.insertBatch(inputs);
          if (shouldPrune) {
            await pgStore.prune(retentionDays, maxRows, now);
          }
        })
        .catch((err) => {
          this.droppedSpansCount += inputs.length;
          const reason = err instanceof Error ? err.message : String(err);
          this.warnRateLimited(`pg_flush_error: ${reason}`, inputs.length);
        });
    } else {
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
      } catch (err) {
        this.droppedSpansCount += batch.length;
        const reason = err instanceof Error ? err.message : String(err);
        this.warnRateLimited(`sqlite_flush_error: ${reason}`, batch.length);
      }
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

  /** Wait for any in-flight PG prefix hydration, flush queued/deferred spans, and await pending PG batch writes. */
  async flushPg(): Promise<void> {
    if (this.pgHydratePromise && !this.prefixHydrated) {
      await this.pgHydratePromise.catch(() => 0);
    }
    this.flushSync();
    await this.pgFlushChain;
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
    if (this.pgStore) {
      const storeToClose = this.pgStore;
      const shouldClose = this.ownsPgStore;
      this.pgStore = null;
      this.ownsPgStore = false;
      if (shouldClose) {
        void this.pgFlushChain
          .then(() => storeToClose.close())
          .catch(() => undefined);
      }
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
    this.sessionPrefixState.clear();
    this.unreconciledFirstTurns.clear();
    for (const pending of this.pendingLlmInputs.values()) {
      if (pending.deferredCommitTimer) clearTimeout(pending.deferredCommitTimer);
    }
    this.pendingLlmInputs.clear();
    this.completedLlmRuns.clear();
    this.pendingCompactions.clear();
    this.prefixHydrated = false;
    this.pgHydratePromise = null;
  }
}

export const saulTelemetry = new SaulTelemetry();

export function registerSaulTelemetry(
  api: OpenClawPluginApi,
  options: SaulTelemetryOptions = {},
  instance: SaulTelemetry = saulTelemetry,
  hooksOpts: { registry?: TurnTrustRegistry } = {},
): SaulTelemetry {
  if (Object.keys(options).length > 0) {
    instance.configure(options);
  }
  const registry = hooksOpts.registry ?? turnTrust;

  api.on('before_prompt_build', (_event, context) => {
    const sessionKey = context.sessionKey;
    if (!sessionKey) return;
    const kind = chatKind(sessionKey);
    instance.beginTurn(sessionKey, { chatKind: kind });
  });

  api.on('llm_input', (event, context) => {
    instance.recordLlmInput(event, context);
  });

  api.on('llm_output', (event, context) => {
    instance.recordLlmOutput(event, context);
  });

  api.on('model_call_ended', (event, context) => {
    instance.recordModelCallEnded(event, context);
  });

  api.on('before_compaction', (event, context) => {
    instance.recordBeforeCompaction(event, context);
  });

  api.on('after_compaction', (event, context) => {
    const taintCarried = registry.peekCompactionTaintCarried(context.sessionKey ?? '');
    instance.recordAfterCompaction(event, context, { taintCarried });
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
