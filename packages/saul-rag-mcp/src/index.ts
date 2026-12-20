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
  vectorToBlob,
  type CanonSceneEntry,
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
