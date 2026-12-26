import {
  SaulApprovalStore,
  verifyApprovalPayloadHash,
  type ApprovalDecisionChannel,
  type ApprovalPayload,
  type ApprovalRecord,
  type DecideApprovalResult,
} from './approval-store.js';
import {
  rememberFact,
  sanitizeEntry,
  type ProvenanceMarker,
  type RememberResult,
} from './memory-store.js';
import {
  PgApprovalStore,
  type AnyApprovalStore,
} from './pg-approval-store.js';
import {
  resolveDatabaseBackend,
  resolveDatabaseUrl,
  type DatabaseBackend,
} from './pg-client.js';
import {
  archiveColdMemories,
  forgetColdMemoriesAsync,
  isPgRagConfigured,
  type RagRuntimeConfig,
} from './rag-runtime.js';

export * from './approval-store.js';
export * from './pg-client.js';
export * from './pg-approval-store.js';
export * from './pg-telemetry-store.js';
export * from './pg-rag-store.js';

export interface CreateApprovalStoreOptions {
  dbBackend?: DatabaseBackend;
  databaseUrl?: string;
  dbPath?: string;
  defaultTtlMs?: number;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
  defaultHost?: string;
}

export function createApprovalStore(options: CreateApprovalStoreOptions = {}): AnyApprovalStore | undefined {
  const env = options.env ?? process.env;
  const backend = resolveDatabaseBackend(options.dbBackend, env);
  if (backend === 'postgres') {
    const databaseUrl = resolveDatabaseUrl(options.databaseUrl, env, {
      ...(options.defaultHost ? { defaultHost: options.defaultHost } : {}),
    });
    if (databaseUrl) {
      return new PgApprovalStore({
        databaseUrl,
        defaultTtlMs: options.defaultTtlMs,
        nowMs: options.nowMs,
      });
    }
  }
  const dbPath = (options.dbPath ?? env.SAUL_APPROVAL_DB_PATH)?.trim();
  if (!dbPath) return undefined;
  return new SaulApprovalStore({
    dbPath,
    defaultTtlMs: options.defaultTtlMs,
    nowMs: options.nowMs,
  });
}

export interface ResumeApprovedOptions {
  timezoneOffsetHours?: number;
  ragConfig?: RagRuntimeConfig;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  markProvenance?: ProvenanceMarker;
  coldNamespace?: string;
}

export type ApprovalRecordInput =
  | ApprovalRecord
  | {
      id: string;
      status: string;
      session_key_hash?: string;
      chat_kind: string;
      owner_required?: number;
      taint_source: string;
      scope: string;
      action: string;
      workspace_dir: string;
      relative_path?: string | null;
      payload_json: string;
      payload_hash: string;
      preview: string;
      created_at?: number;
      expires_at?: number;
      decided_at?: number | null;
      decided_by_hash?: string | null;
      decision_channel?: string | null;
      resumed_at?: number | null;
      result_summary?: string | null;
    };

function normalizeApprovalRecordInput(input: ApprovalRecordInput): ApprovalRecord {
  if ('payloadJson' in input) return input;
  return {
    id: String(input.id),
    status: input.status as ApprovalRecord['status'],
    sessionKeyHash: String(input.session_key_hash ?? ''),
    chatKind: (input.chat_kind === 'direct' || input.chat_kind === 'group' ? input.chat_kind : 'other'),
    ownerRequired: true,
    taintSource: (
      input.taint_source === 'vision_image' ||
      input.taint_source === 'document_upload' ||
      input.taint_source === 'web_lookup' ||
      input.taint_source === 'rag_recall' ||
      input.taint_source === 'compaction_summary'
        ? input.taint_source
        : 'external_tool'
    ),
    scope: input.scope === 'public' ? 'public' : 'private',
    action: input.action === 'forget' ? 'forget' : 'add',
    workspaceDir: String(input.workspace_dir),
    relativePath: input.relative_path ?? null,
    payloadJson: String(input.payload_json),
    payloadHash: String(input.payload_hash),
    preview: String(input.preview ?? ''),
    createdAt: Number(input.created_at ?? 0),
    expiresAt: Number(input.expires_at ?? 0),
    decidedAt: input.decided_at == null ? null : Number(input.decided_at),
    decidedByHash: input.decided_by_hash ?? null,
    decisionChannel: (input.decision_channel as ApprovalDecisionChannel | null) ?? null,
    resumedAt: input.resumed_at == null ? null : Number(input.resumed_at),
    resultSummary: input.result_summary ?? null,
  };
}

export type ResumeApprovedResult =
  | (RememberResult & { summary?: string })
  | {
      ok: false;
      status: 'refused';
      reason: 'payload_hash_mismatch' | 'payload_invalid';
      message: string;
    };

function parseAndValidatePayload(record: ApprovalRecord): ApprovalPayload | undefined {
  try {
    const parsed = JSON.parse(record.payloadJson) as Partial<ApprovalPayload>;
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (parsed.scope !== record.scope) return undefined;
    if (parsed.action !== record.action) return undefined;
    if (typeof parsed.text !== 'string' || !parsed.text.trim()) return undefined;
    const rel = parsed.relativePath ?? null;
    if (rel !== (record.relativePath ?? null)) return undefined;
    return {
      scope: parsed.scope,
      action: parsed.action,
      text: parsed.text,
      relativePath: rel,
    };
  } catch {
    return undefined;
  }
}

/**
 * Deterministically execute ONLY the exact payload bound to an approved HITL record.
 * Re-verifies payload_hash and re-runs sanitizeEntry before touching disk; NEVER untaints any turn.
 */
export async function resumeApprovedMemoryWrite(
  rawRecord: ApprovalRecordInput,
  options: ResumeApprovedOptions = {},
): Promise<ResumeApprovedResult> {
  const record = normalizeApprovalRecordInput(rawRecord);
  if (!verifyApprovalPayloadHash(record)) {
    return {
      ok: false,
      status: 'refused',
      reason: 'payload_hash_mismatch',
      message: '审批单载荷校验失败（payload_hash 不匹配），已拒绝写入。',
    };
  }

  const payload = parseAndValidatePayload(record);
  if (!payload) {
    return {
      ok: false,
      status: 'refused',
      reason: 'payload_invalid',
      message: '审批单载荷格式无效，已拒绝写入。',
    };
  }

  const cleaned = sanitizeEntry(payload.text, payload.scope);
  if ('reason' in cleaned) {
    return {
      ok: false,
      status: 'refused',
      reason: cleaned.reason,
      message: `审批单内容未通过二次安全清洗（${cleaned.reason}），已拒绝写入。`,
    };
  }

  const nowDate = options.now ? options.now() : new Date();
  const isGroup = record.chatKind === 'group';
  const result = await rememberFact({
    workspaceDir: record.workspaceDir,
    scope: payload.scope,
    action: payload.action,
    text: cleaned.text,
    ...(payload.relativePath
      ? {
          relativePath: payload.relativePath,
          ...(isGroup ? { initialHeader: '# 群聊独立卷宗记忆\n\n' } : {}),
        }
      : {}),
    now: nowDate,
    ...(options.timezoneOffsetHours !== undefined
      ? { timezoneOffsetHours: options.timezoneOffsetHours }
      : {}),
    ...(options.markProvenance ? { markProvenance: options.markProvenance } : {}),
  });

  const ragConfig = options.ragConfig ?? {};
  const effectiveEnv = options.env ?? process.env;
  const ragDbPath =
    ragConfig.dbPath ?? options.env?.SAUL_RAG_DB_PATH ?? process.env.SAUL_RAG_DB_PATH;
  const coldStorageReady = Boolean(ragDbPath || isPgRagConfigured(ragConfig, effectiveEnv));
  const coldNamespace =
    options.coldNamespace ?? (payload.scope === 'private' && !isGroup ? 'private:owner' : undefined);
  const coldDocType = isGroup ? 'group_memory' : 'private_memory';

  if (coldStorageReady && coldNamespace) {
    if (result.ok && payload.action === 'add' && result.evicted && result.evicted.length > 0) {
      try {
        await archiveColdMemories({
          dbPath: ragDbPath ?? '',
          namespace: coldNamespace,
          docType: coldDocType,
          bullets: result.evicted,
          config: ragConfig,
          env: options.env,
          nowMs: nowDate.getTime(),
        });
      } catch {
        // Best-effort cold archive; never fail hot memory persistence.
      }
    } else if (payload.action === 'forget') {
      try {
        const coldRemoved = await forgetColdMemoriesAsync({
          dbPath: ragDbPath,
          namespace: coldNamespace,
          query: cleaned.text,
          config: ragConfig,
          env: options.env,
        });
        if (coldRemoved > 0) {
          if (result.ok) {
            result.removed = (result.removed ?? 0) + coldRemoved;
          } else if (result.reason === 'not_found') {
            return {
              ok: true,
              status: 'forgotten',
              file: `${coldNamespace} (cold archive)`,
              scope: payload.scope,
              removed: coldRemoved,
              provenance: 'unavailable',
              summary: `forgotten:${coldNamespace}`,
            };
          }
        }
      } catch {
        // Best-effort cold forget.
      }
    }
  }

  return result.ok ? { ...result, summary: `${result.status}:${result.file}` } : result;
}

export interface ApproveAndResumeOutcome {
  ok: boolean;
  decision: DecideApprovalResult;
  record?: ApprovalRecord;
  resume?: ResumeApprovedResult;
  reason?: string;
}

/**
 * Atomically approve an ID (CAS pending -> approved) and resume its bound memory write (approved -> resumed | resume_failed).
 */
export async function approveAndResumeById(
  store: AnyApprovalStore,
  input: {
    id: string;
    decidedBy: string;
    channel: ApprovalDecisionChannel;
    nowMs?: number;
  },
  resumeOptions: ResumeApprovedOptions = {},
): Promise<ApproveAndResumeOutcome> {
  const decision = await store.decide({
    id: input.id,
    decision: 'approved',
    decidedBy: input.decidedBy,
    channel: input.channel,
    nowMs: input.nowMs,
  });

  if (!decision.ok) {
    return {
      ok: false,
      decision,
      record: decision.record,
      reason: decision.reason,
    };
  }

  const nowMs = input.nowMs ?? Date.now();
  try {
    const resume = await resumeApprovedMemoryWrite(decision.record, resumeOptions);
    if (resume.ok) {
      const summary = `${resume.status}:${resume.file}`;
      const resumed = (await store.markResumed(decision.record.id, summary, nowMs)) ?? decision.record;
      return { ok: true, decision, record: resumed, resume };
    }
    const summary = `refused:${resume.reason}`;
    const failed = (await store.markResumeFailed(decision.record.id, summary, nowMs)) ?? decision.record;
    return { ok: false, decision, record: failed, resume, reason: resume.reason };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const failed = (await store.markResumeFailed(decision.record.id, `error:${msg.slice(0, 120)}`, nowMs)) ?? decision.record;
    return { ok: false, decision, record: failed, reason: 'resume_error' };
  }
}
