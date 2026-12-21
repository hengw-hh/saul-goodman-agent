import { definePluginEntry } from 'openclaw/plugin-sdk/core';
import { registerSaulContextHygiene, type ContextHygieneConfig } from './context-hygiene.js';
import { registerSaulDailyBriefing } from './daily-briefing.js';
import { registerSaulDocumentIntake, type DocumentIntakeConfig } from './document-intake.js';
import type { RagRuntimeConfig } from './rag-runtime.js';
import { registerSaulRecall } from './recall.js';
import { registerSaulRemember } from './remember.js';
import { registerSaulTelemetry } from './telemetry.js';
import { registerSaulVoice, type SaulVoiceConfig, type SaulWhatsAppVoicePolicy } from './voice.js';
import { registerSaulVision } from './vision.js';
import { registerSaulWebLookup } from './web-lookup.js';
import { registerSaulWhatsAppDelivery } from './whatsapp-delivery.js';

interface SaulPluginRawConfig {
  timezoneOffsetHours?: number;
  ragDbPath?: string;
  ragBackend?: 'embedded' | 'mcp';
  ragMcpUrl?: string;
  ragMcpToken?: string;
  ragTopK?: number;
  ragMinScore?: number;
  ragMinVectorScore?: number;
  embeddingBaseUrl?: string;
  embeddingModel?: string;
  voiceEnabled?: boolean;
  ttsBaseUrl?: string;
  ttsModel?: string;
  ttsVoice?: string;
  whatsappVoicePolicy?: SaulWhatsAppVoicePolicy;
  telemetryDbPath?: string;
  otlpEndpoint?: string;
  approvalDbPath?: string;
  approvalTtlMs?: number;
  toolResultPruneEnabled?: boolean;
  toolResultMaxChars?: number;
  compactTurnReminder?: boolean;
  rerankEnabled?: boolean;
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
  rerankTimeoutMs?: number;
  rerankTopN?: number;
  rerankWeight?: number;
  documentMaxBytes?: number;
  documentMaxPages?: number;
  documentParseTimeoutMs?: number;
}

const saulPluginConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      timezoneOffsetHours: { type: 'integer', minimum: -12, maximum: 14 },
      ragDbPath: { type: 'string', minLength: 1 },
      ragBackend: { type: 'string', enum: ['embedded', 'mcp'] },
      ragMcpUrl: { type: 'string', minLength: 1 },
      ragMcpToken: { type: 'string', minLength: 1 },
      ragTopK: { type: 'integer', minimum: 1, maximum: 3 },
      ragMinScore: { type: 'number', minimum: 0, maximum: 1 },
      ragMinVectorScore: { type: 'number', minimum: 0, maximum: 1 },
      embeddingBaseUrl: { type: 'string', minLength: 1 },
      embeddingModel: { type: 'string', minLength: 1 },
      voiceEnabled: { type: 'boolean' },
      ttsBaseUrl: { type: 'string', minLength: 1 },
      ttsModel: { type: 'string', minLength: 1 },
      ttsVoice: { type: 'string', minLength: 1 },
      whatsappVoicePolicy: { type: 'string', enum: ['adaptive', 'always', 'on_demand', 'voice_only', 'off'] },
      telemetryDbPath: { type: 'string', minLength: 1 },
      otlpEndpoint: { type: 'string', minLength: 1 },
      approvalDbPath: { type: 'string', minLength: 1 },
      approvalTtlMs: { type: 'integer', minimum: 10000, maximum: 86400000 },
      toolResultPruneEnabled: { type: 'boolean' },
      toolResultMaxChars: { type: 'integer', minimum: 300, maximum: 2000 },
      compactTurnReminder: { type: 'boolean' },
      rerankEnabled: { type: 'boolean' },
      rerankBaseUrl: { type: 'string', minLength: 1 },
      rerankApiKey: { type: 'string', minLength: 1 },
      rerankModel: { type: 'string', minLength: 1 },
      rerankTimeoutMs: { type: 'integer', minimum: 500, maximum: 5000 },
      rerankTopN: { type: 'integer', minimum: 2, maximum: 12 },
      rerankWeight: { type: 'number', minimum: 0, maximum: 1 },
      documentMaxBytes: { type: 'integer', minimum: 262144, maximum: 20971520 },
      documentMaxPages: { type: 'integer', minimum: 1, maximum: 100 },
      documentParseTimeoutMs: { type: 'integer', minimum: 1000, maximum: 30000 },
    },
    additionalProperties: false,
  },
} as const;

const entry = definePluginEntry({
  id: 'saul',
  name: 'Saul Goodman client memory & RAG recall',
  description:
    'Scoped client memory persistence (saul_remember), cold-memory archival, and high-similarity canon/memory recall (saul_recall).',
  configSchema: saulPluginConfigSchema,
  register(api) {
    const rawConfig = (api.pluginConfig ?? {}) as SaulPluginRawConfig;
    const timezoneOffsetHours =
      typeof rawConfig.timezoneOffsetHours === 'number' ? rawConfig.timezoneOffsetHours : 8;
    const ragConfig: RagRuntimeConfig = {
      ...(rawConfig.ragDbPath ? { dbPath: rawConfig.ragDbPath } : {}),
      ...(rawConfig.ragBackend ? { ragBackend: rawConfig.ragBackend } : {}),
      ...(rawConfig.ragMcpUrl ? { ragMcpUrl: rawConfig.ragMcpUrl } : {}),
      ...(rawConfig.ragMcpToken ? { ragMcpToken: rawConfig.ragMcpToken } : {}),
      ...(typeof rawConfig.ragTopK === 'number' ? { topK: rawConfig.ragTopK } : {}),
      ...(typeof rawConfig.ragMinScore === 'number' ? { minScore: rawConfig.ragMinScore } : {}),
      ...(typeof rawConfig.ragMinVectorScore === 'number'
        ? { minVectorScore: rawConfig.ragMinVectorScore }
        : {}),
      ...(rawConfig.embeddingBaseUrl ? { embeddingBaseUrl: rawConfig.embeddingBaseUrl } : {}),
      ...(rawConfig.embeddingModel ? { embeddingModel: rawConfig.embeddingModel } : {}),
      ...(typeof rawConfig.rerankEnabled === 'boolean' ? { rerankEnabled: rawConfig.rerankEnabled } : {}),
      ...(rawConfig.rerankBaseUrl ? { rerankBaseUrl: rawConfig.rerankBaseUrl } : {}),
      ...(rawConfig.rerankApiKey ? { rerankApiKey: rawConfig.rerankApiKey } : {}),
      ...(rawConfig.rerankModel ? { rerankModel: rawConfig.rerankModel } : {}),
      ...(typeof rawConfig.rerankTimeoutMs === 'number' ? { rerankTimeoutMs: rawConfig.rerankTimeoutMs } : {}),
      ...(typeof rawConfig.rerankTopN === 'number' ? { rerankTopN: rawConfig.rerankTopN } : {}),
      ...(typeof rawConfig.rerankWeight === 'number' ? { rerankWeight: rawConfig.rerankWeight } : {}),
    };
    const documentConfig: DocumentIntakeConfig = {
      ...(typeof rawConfig.documentMaxBytes === 'number' ? { maxBytes: rawConfig.documentMaxBytes } : {}),
      ...(typeof rawConfig.documentMaxPages === 'number' ? { maxPages: rawConfig.documentMaxPages } : {}),
      ...(typeof rawConfig.documentParseTimeoutMs === 'number'
        ? { parseTimeoutMs: rawConfig.documentParseTimeoutMs }
        : {}),
    };
    const voiceConfig: SaulVoiceConfig = {
      ...(typeof rawConfig.voiceEnabled === 'boolean' ? { voiceEnabled: rawConfig.voiceEnabled } : {}),
      ...(rawConfig.ttsBaseUrl ? { ttsBaseUrl: rawConfig.ttsBaseUrl } : {}),
      ...(rawConfig.ttsModel ? { ttsModel: rawConfig.ttsModel } : {}),
      ...(rawConfig.ttsVoice ? { ttsVoice: rawConfig.ttsVoice } : {}),
      ...(rawConfig.whatsappVoicePolicy ? { whatsappVoicePolicy: rawConfig.whatsappVoicePolicy } : {}),
    };
    const hygieneConfig: ContextHygieneConfig = {
      ...(typeof rawConfig.voiceEnabled === 'boolean' ? { voiceEnabled: rawConfig.voiceEnabled } : {}),
      ...(typeof rawConfig.toolResultPruneEnabled === 'boolean'
        ? { toolResultPruneEnabled: rawConfig.toolResultPruneEnabled }
        : {}),
      ...(typeof rawConfig.toolResultMaxChars === 'number'
        ? { toolResultMaxChars: rawConfig.toolResultMaxChars }
        : {}),
      ...(typeof rawConfig.compactTurnReminder === 'boolean'
        ? { compactTurnReminder: rawConfig.compactTurnReminder }
        : {}),
    };
    const telemetry = registerSaulTelemetry(api, {
      ...(rawConfig.telemetryDbPath ? { dbPath: rawConfig.telemetryDbPath } : {}),
      ...(rawConfig.otlpEndpoint ? { otlpEndpoint: rawConfig.otlpEndpoint } : {}),
    });
    registerSaulContextHygiene(api, {
      config: hygieneConfig,
      telemetry,
    });
    registerSaulRemember(api, {
      timezoneOffsetHours,
      ragConfig,
      ...(rawConfig.approvalDbPath ? { approvalDbPath: rawConfig.approvalDbPath } : {}),
      ...(typeof rawConfig.approvalTtlMs === 'number' ? { approvalTtlMs: rawConfig.approvalTtlMs } : {}),
      skipSystemPromptRule: true,
    });
    registerSaulVision(api);
    registerSaulDocumentIntake(api, { config: documentConfig, telemetry });
    registerSaulRecall(api, { ragConfig, skipSystemPromptRule: true });
    registerSaulVoice(api, voiceConfig, { skipSystemPromptRule: true });
    registerSaulWebLookup(api, { skipSystemPromptRule: true });
    registerSaulDailyBriefing(api, { timezoneOffsetHours, skipSystemPromptRule: true });
    registerSaulWhatsAppDelivery(api, voiceConfig);
  },
});

export default entry;

export { searchRagDatabase } from './rag-runtime.js';
export { SaulRagMcpClient, resolveRagMcpConfig } from './rag-mcp-client.js';
export {
  blendCanonRerankScore,
  DEFAULT_RERANK_MODEL,
  DEFAULT_RERANK_TIMEOUT_MS,
  DEFAULT_RERANK_TOP_N,
  DEFAULT_RERANK_WEIGHT,
  FORBIDDEN_RERANK_DOC_TYPES,
  rerankCanonCandidates,
  resolveRerankConfig,
} from './rerank-client.js';
export {
  buildContractTurnDigest,
  chunkContractPages,
  createOversizeContractResult,
  detectContractRiskTags,
  detectDocumentFormat,
  DOCUMENT_FENCE_CLOSE,
  DOCUMENT_FENCE_OPEN,
  inspectDocxZipBounds,
  isLikelyScannedPdf,
  MAX_DOCX_UNCOMPRESSED_BYTES,
  MAX_EXTRACTED_CHARS,
  parseAndChunkContractBuffer,
  parseDocumentBuffer,
  sanitizeDisplayFilename,
} from './document-runtime.js';
export {
  extractInboundDocumentAttachments,
  hasInboundDocumentContext,
  PARSE_DOCUMENT_TOOL_NAME,
  registerSaulDocumentIntake,
  runParseDocumentTool,
  validateAllowedMediaPath,
} from './document-intake.js';
export {
  TurnTrustRegistry,
  authorizeRemember,
  handleApprovalShortcutCommand,
  isTrustedUserOrigin,
  runRemember,
} from './remember.js';
export {
  SaulApprovalStore,
  DEFAULT_APPROVAL_TTL_MS,
  MAX_APPROVAL_TTL_MS,
  canonicalizeApprovalPayload,
  computeApprovalPayloadHash,
  sanitizeApprovalRecord,
  verifyApprovalPayloadHash,
} from './approval-store.js';
export { approveAndResumeById, resumeApprovedMemoryWrite } from './approvals-runtime.js';
export {
  canDecideApprovalInChat,
  isAuthorizedOwnerApprover,
  normalizePhoneDigits,
  parseApprovalShortcut,
  stripLeadingMentions,
} from './approval-commands.js';
export { sanitizeEntry } from './memory-store.js';
export { hasInboundImageContext } from './vision.js';
export {
  containsCjk,
  extractEnglishForTts,
  MAX_SPEECH_TEXT_CHARS,
  WHATSAPP_MAX_SPEECH_CHARS,
} from './voice.js';
export {
  runWebLookup,
  scoreHitRelevance,
  WEB_LOOKUP_HIGH_CONFIDENCE_THRESHOLD,
} from './web-lookup.js';
export {
  decideWhatsAppVoice,
  resolveWhatsAppVoicePolicy,
  shouldAttachWhatsAppVoice,
} from './whatsapp-delivery.js';
export {
  buildStaticSaulSystemPrompt,
  COMPACT_TURN_BILINGUAL_REMINDER,
  hashStableContent,
  pruneToolResultMessage,
  registerSaulContextHygiene,
} from './context-hygiene.js';
export { registerSaulVision } from './vision.js';
export { registerSaulRemember } from './remember.js';
export {
  buildOtlpTracePayload,
  registerSaulTelemetry,
  SaulTelemetry,
} from './telemetry.js';
