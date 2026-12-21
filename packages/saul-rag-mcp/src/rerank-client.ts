export const DEFAULT_RERANK_MODEL = 'qwen3-rerank';
export const DEFAULT_RERANK_TIMEOUT_MS = 1_800;
export const MIN_RERANK_TIMEOUT_MS = 500;
export const MAX_RERANK_TIMEOUT_MS = 5_000;
export const DEFAULT_RERANK_TOP_N = 8;
export const MIN_RERANK_TOP_N = 2;
export const MAX_RERANK_TOP_N = 12;
export const DEFAULT_RERANK_WEIGHT = 0.65;
const MAX_RERANK_QUERY_CHARS = 500;
const MAX_RERANK_DOC_CHARS = 4_000;

/** Doc types that represent private/group memories or user uploads and must NEVER leave the local host. */
export const FORBIDDEN_RERANK_DOC_TYPES = new Set<string>([
  'private_memory',
  'group_memory',
  'user_document',
  'contract_chunk',
]);

export interface RerankConfigInput {
  rerankEnabled?: boolean;
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
  rerankTimeoutMs?: number;
  rerankTopN?: number;
  rerankWeight?: number;
}

export interface RerankConfig {
  enabled: boolean;
  baseUrl?: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  topN: number;
  weight: number;
}

export interface CanonRerankCandidate {
  id: string;
  namespace: string;
  docType: string;
  title: string;
  content: string;
  score: number;
}

export type RerankFallbackReason =
  | 'disabled'
  | 'no_canon_candidates'
  | 'privacy_refused'
  | 'timeout'
  | 'http_error'
  | 'invalid_response'
  | 'network_error';

export interface CanonRerankOutcome {
  applied: boolean;
  scoresById: Map<string, number>;
  latencyMs: number;
  candidateCount: number;
  fallbackReason?: RerankFallbackReason;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function resolveRerankConfig(
  input: RerankConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): RerankConfig {
  const rawBaseUrl = input.rerankBaseUrl ?? env.SAUL_RERANK_BASE_URL;
  const baseUrl = typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length > 0
    ? rawBaseUrl.trim().replace(/\/+$/u, '')
    : undefined;
  const rawApiKey = input.rerankApiKey ?? env.SAUL_RERANK_API_KEY;
  const apiKey = typeof rawApiKey === 'string' && rawApiKey.trim().length > 0 ? rawApiKey.trim() : undefined;
  const rawModel = input.rerankModel ?? env.SAUL_RERANK_MODEL;
  const model = typeof rawModel === 'string' && rawModel.trim().length > 0 ? rawModel.trim() : DEFAULT_RERANK_MODEL;

  const envEnabledRaw = (env.SAUL_RERANK_ENABLED ?? '').trim().toLowerCase();
  const envEnabled = envEnabledRaw === '1' || envEnabledRaw === 'true';
  const requestedEnabled = input.rerankEnabled !== undefined ? input.rerankEnabled === true : envEnabled;
  const enabled = Boolean(requestedEnabled && baseUrl);

  const timeoutMs = clampInt(
    input.rerankTimeoutMs ?? env.SAUL_RERANK_TIMEOUT_MS,
    DEFAULT_RERANK_TIMEOUT_MS,
    MIN_RERANK_TIMEOUT_MS,
    MAX_RERANK_TIMEOUT_MS,
  );
  const topN = clampInt(
    input.rerankTopN ?? env.SAUL_RERANK_TOP_N,
    DEFAULT_RERANK_TOP_N,
    MIN_RERANK_TOP_N,
    MAX_RERANK_TOP_N,
  );
  const weight = clampFloat(
    input.rerankWeight ?? env.SAUL_RERANK_WEIGHT,
    DEFAULT_RERANK_WEIGHT,
    0,
    1,
  );

  return {
    enabled,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    model,
    timeoutMs,
    topN,
    weight,
  };
}

export function blendCanonRerankScore(localScore: number, rerankScore: number, weight = DEFAULT_RERANK_WEIGHT): number {
  const w = clampFloat(weight, DEFAULT_RERANK_WEIGHT, 0, 1);
  const clampedRerank = clampFloat(rerankScore, 0, 0, 1);
  const clampedLocal = clampFloat(localScore, 0, 0, 1);
  return Number((w * clampedRerank + (1 - w) * clampedLocal).toFixed(4));
}

function buildRerankEndpoint(baseUrl: string): { url: string; nativeDashScope: boolean } {
  const clean = baseUrl.replace(/\/+$/u, '');
  if (/\/text-rerank$/iu.test(clean)) {
    return { url: clean, nativeDashScope: true };
  }
  if (/\/reranks?$/iu.test(clean)) {
    return { url: clean, nativeDashScope: false };
  }
  return { url: `${clean}/reranks`, nativeDashScope: false };
}

function isStrictlyCanonCandidate(candidate: CanonRerankCandidate): boolean {
  if (!candidate || typeof candidate !== 'object') return false;
  if (candidate.namespace !== 'canon') return false;
  const dt = String(candidate.docType ?? '').trim().toLowerCase();
  if (FORBIDDEN_RERANK_DOC_TYPES.has(dt)) return false;
  return true;
}

/**
 * Cloud rerank strictly restricted to public `canon` candidates ONLY.
 * Defense-in-depth: refuses with zero network calls if ANY candidate is non-canon or private/user docType.
 * Never throws; always falls back cleanly to local FTS5 + bge-m3 hybrid scores on timeout or error.
 */
export async function rerankCanonCandidates(params: {
  query: string;
  candidates: CanonRerankCandidate[];
  config: RerankConfig;
  fetchImpl?: typeof globalThis.fetch;
  nowMs?: () => number;
}): Promise<CanonRerankOutcome> {
  const { query, candidates, config } = params;
  const nowMs = params.nowMs ?? (() => Date.now());
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;

  if (!config.enabled || !config.baseUrl) {
    return {
      applied: false,
      scoresById: new Map(),
      latencyMs: 0,
      candidateCount: 0,
      fallbackReason: 'disabled',
    };
  }

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return {
      applied: false,
      scoresById: new Map(),
      latencyMs: 0,
      candidateCount: 0,
      fallbackReason: 'no_canon_candidates',
    };
  }

  // Ironclad privacy assertion: NEVER transmit non-canon or user-uploaded documents to any cloud reranker.
  if (!candidates.every(isStrictlyCanonCandidate)) {
    return {
      applied: false,
      scoresById: new Map(),
      latencyMs: 0,
      candidateCount: 0,
      fallbackReason: 'privacy_refused',
    };
  }

  const trimmedQuery = String(query ?? '').trim().slice(0, MAX_RERANK_QUERY_CHARS);
  if (!trimmedQuery) {
    return {
      applied: false,
      scoresById: new Map(),
      latencyMs: 0,
      candidateCount: 0,
      fallbackReason: 'no_canon_candidates',
    };
  }

  const pool = candidates.slice(0, config.topN);
  const documents = pool.map((c) => {
    const title = String(c.title ?? '').trim();
    const content = String(c.content ?? '').trim();
    const joined = title && !content.startsWith(title) ? `${title}\n${content}` : content || title;
    return joined.slice(0, MAX_RERANK_DOC_CHARS);
  });

  const { url, nativeDashScope } = buildRerankEndpoint(config.baseUrl);
  const body = nativeDashScope
    ? {
        model: config.model,
        input: { query: trimmedQuery, documents },
        parameters: { top_n: pool.length, return_documents: false },
      }
    : {
        model: config.model,
        query: trimmedQuery,
        documents,
        top_n: pool.length,
        return_documents: false,
      };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Saul-Rerank-Namespace': 'canon',
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const started = nowMs();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Math.round(nowMs() - started));
    if (!res.ok) {
      return {
        applied: false,
        scoresById: new Map(),
        latencyMs,
        candidateCount: pool.length,
        fallbackReason: 'http_error',
      };
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return {
        applied: false,
        scoresById: new Map(),
        latencyMs,
        candidateCount: pool.length,
        fallbackReason: 'invalid_response',
      };
    }

    const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined;
    const nestedOutput = obj?.output && typeof obj.output === 'object'
      ? (obj.output as Record<string, unknown>)
      : undefined;
    const rawResults = Array.isArray(obj?.results)
      ? obj.results
      : Array.isArray(nestedOutput?.results)
        ? nestedOutput.results
        : undefined;

    if (!rawResults || rawResults.length === 0) {
      return {
        applied: false,
        scoresById: new Map(),
        latencyMs,
        candidateCount: pool.length,
        fallbackReason: 'invalid_response',
      };
    }

    const scoresById = new Map<string, number>();
    for (const item of rawResults) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { index?: unknown; relevance_score?: unknown; score?: unknown };
      const idx = Number(rec.index);
      const rawScore = Number(rec.relevance_score ?? rec.score);
      if (!Number.isInteger(idx) || idx < 0 || idx >= pool.length) continue;
      if (!Number.isFinite(rawScore)) continue;
      const clamped = Math.max(0, Math.min(1, rawScore));
      scoresById.set(pool[idx]!.id, Number(clamped.toFixed(4)));
    }

    if (scoresById.size === 0) {
      return {
        applied: false,
        scoresById: new Map(),
        latencyMs,
        candidateCount: pool.length,
        fallbackReason: 'invalid_response',
      };
    }

    return {
      applied: true,
      scoresById,
      latencyMs,
      candidateCount: pool.length,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(nowMs() - started));
    const name = error instanceof Error ? error.name : '';
    const isTimeout = name === 'AbortError' || name === 'TimeoutError' || controller.signal.aborted;
    return {
      applied: false,
      scoresById: new Map(),
      latencyMs,
      candidateCount: pool.length,
      fallbackReason: isTimeout ? 'timeout' : 'network_error',
    };
  } finally {
    clearTimeout(timer);
  }
}
