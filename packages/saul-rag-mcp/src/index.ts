export {
  COLD_MEMORY_HALF_LIFE_DAYS,
  DEFAULT_RAG_MIN_SCORE,
  DEFAULT_RAG_MIN_VECTOR_SCORE,
  DEFAULT_RAG_TOP_K,
  DEFAULT_TEXT_WEIGHT,
  DEFAULT_VECTOR_WEIGHT,
  MAX_RAG_TOP_K,
  RAG_SCHEMA_VERSION,
  RagEngine,
  VALID_NAMESPACE_RE,
  blobToVector,
  buildSafeFtsQuery,
  computeContentHash,
  dotProduct,
  groupRagNamespace,
  initRagSchema,
  isValidRagNamespace,
  normalizeVector,
  resolveMcpDatabaseBackend,
  resolveMcpDatabaseUrl,
  vectorToBlob,
  type CanonSceneEntry,
  type PgRagStoreLike,
  type PgRuntimeModuleLike,
  type RagDbBackend,
  type RagEngineOptions,
  type RagForgetResult,
  type RagHit,
  type RagSearchFailure,
  type RagSearchInput,
  type RagSearchOutcome,
  type RagSearchResult,
  type RagStatsResult,
  type RagUpsertInput,
  type RagUpsertResult,
} from './rag-engine.js';

export {
  createSaulRagMcpServer,
  resolveScopeMode,
  type CreateSaulRagMcpServerOptions,
  type RagMcpScopeMode,
} from './server.js';

export {
  createLoopbackMcpHttpServer,
  isLoopbackHost,
  type CreateLoopbackMcpHttpServerOptions,
} from './http-transport.js';

export { parseCliArgs, runCli, type ParsedCliArgs } from './cli.js';

export {
  DEFAULT_RERANK_MODEL,
  DEFAULT_RERANK_TIMEOUT_MS,
  DEFAULT_RERANK_TOP_N,
  DEFAULT_RERANK_WEIGHT,
  FORBIDDEN_RERANK_DOC_TYPES,
  blendCanonRerankScore,
  rerankCanonCandidates,
  resolveRerankConfig,
  type CanonRerankCandidate,
  type CanonRerankOutcome,
  type RerankConfig,
  type RerankConfigInput,
  type RerankFallbackReason,
} from './rerank-client.js';
