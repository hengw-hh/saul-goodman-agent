import type { RagRuntimeConfig, RecallFailure, RecallOutcome } from './rag-runtime.js';

export interface RagMcpClientOptions {
  url: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  clientName?: string;
}

export interface ResolvedRagMcpConfig {
  backend: 'embedded' | 'mcp';
  url?: string;
  token?: string;
  timeoutMs: number;
}

interface JsonRpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

interface McpToolCallResult {
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

class McpHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'McpHttpError';
  }
}

const MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_MCP_TIMEOUT_MS = 15_000;
const DEFAULT_CLIENT_NAME = 'saul-plugin';

export function resolveRagMcpConfig(
  config: RagRuntimeConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedRagMcpConfig {
  const rawBackend = config.ragBackend ?? env.SAUL_RAG_BACKEND;
  const backend: 'embedded' | 'mcp' = rawBackend === 'mcp' ? 'mcp' : 'embedded';
  const rawUrl = config.ragMcpUrl ?? env.SAUL_RAG_MCP_URL;
  const url = typeof rawUrl === 'string' && rawUrl.trim().length > 0 ? rawUrl.trim() : undefined;
  const rawToken = config.ragMcpToken ?? env.SAUL_RAG_MCP_TOKEN;
  const token = typeof rawToken === 'string' && rawToken.trim().length > 0 ? rawToken.trim() : undefined;
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_MCP_TIMEOUT_MS;
  return { backend, ...(url ? { url } : {}), ...(token ? { token } : {}), timeoutMs };
}

function parseSseMessages(rawText: string): JsonRpcMessage[] {
  const messages: JsonRpcMessage[] = [];
  const blocks = rawText.split(/\r?\n\r?\n/u);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (parsed && typeof parsed === 'object') {
        messages.push(parsed as JsonRpcMessage);
      }
    } catch {
      // Ignore non-JSON SSE comments or keep-alive frames.
    }
  }
  return messages;
}

function pickJsonRpcMessage(messages: JsonRpcMessage[], expectedId?: number): JsonRpcMessage | undefined {
  if (messages.length === 0) return undefined;
  if (expectedId !== undefined) {
    const exact = messages.find((msg) => msg.id === expectedId);
    if (exact) return exact;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && ('result' in msg || 'error' in msg)) return msg;
  }
  return messages[messages.length - 1];
}

export class SaulRagMcpClient {
  private readonly url: string;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly clientName: string;
  private sessionId?: string;
  private initialized = false;
  private initPromise?: Promise<void>;
  private nextId = 1;

  constructor(options: RagMcpClientOptions) {
    this.url = options.url.trim();
    this.token = options.token && options.token.trim().length > 0 ? options.token.trim() : undefined;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_MCP_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.clientName = options.clientName?.trim() || DEFAULT_CLIENT_NAME;
  }

  private sanitize(text: string): string {
    if (!this.token) return text;
    return text.split(this.token).join('[REDACTED]');
  }

  private buildHeaders(includeSession = true): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (includeSession && this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }
    return headers;
  }

  private async postJsonRpc(
    body: Record<string, unknown>,
    options: { expectedId?: number; includeSession?: boolean } = {},
  ): Promise<JsonRpcMessage | undefined> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: this.buildHeaders(options.includeSession !== false),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      throw new Error(`mcp_transport_error: ${this.sanitize(raw).slice(0, 200)}`);
    }

    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession && returnedSession.trim().length > 0) {
      this.sessionId = returnedSession.trim();
    }

    if (!res.ok) {
      const rawBody = await res.text().catch(() => '');
      const snippet = this.sanitize(rawBody).trim().slice(0, 200);
      throw new McpHttpError(
        res.status,
        snippet ? `mcp_http_${res.status}: ${snippet}` : `mcp_http_${res.status}`,
      );
    }

    if (res.status === 202 || res.status === 204) {
      return undefined;
    }

    const rawText = await res.text();
    if (!rawText.trim()) return undefined;

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return pickJsonRpcMessage(parseSseMessages(rawText), options.expectedId);
    }
    if (contentType.includes('application/json') || rawText.trimStart().startsWith('{')) {
      try {
        return JSON.parse(rawText) as JsonRpcMessage;
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        throw new Error(`mcp_invalid_json: ${this.sanitize(raw).slice(0, 160)}`);
      }
    }
    // Fallback: tolerate proxies omitting text/event-stream header on SSE frames.
    const sse = parseSseMessages(rawText);
    return pickJsonRpcMessage(sse, options.expectedId);
  }

  private async initialize(force = false): Promise<void> {
    if (!force && this.initialized) return;
    if (!force && this.initPromise) return this.initPromise;

    if (force) {
      this.sessionId = undefined;
      this.initialized = false;
    }

    const run = (async () => {
      const initId = this.nextId++;
      const message = await this.postJsonRpc(
        {
          jsonrpc: '2.0',
          id: initId,
          method: 'initialize',
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: this.clientName, version: '0.1.0' },
          },
        },
        { expectedId: initId, includeSession: false },
      );

      if (message?.error) {
        const errMsg = this.sanitize(String(message.error.message ?? 'unknown error'));
        throw new Error(`mcp_initialize_error: ${errMsg}`);
      }

      // Best-effort initialized notification; tolerate 202/204/empty or stateless servers.
      try {
        await this.postJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
      } catch {
        // Ignore notification errors on stateless endpoints.
      }

      this.initialized = true;
    })();

    this.initPromise = run;
    try {
      await run;
    } finally {
      if (this.initPromise === run) {
        this.initPromise = undefined;
      }
    }
  }

  async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    await this.initialize(false);

    const invoke = async (): Promise<JsonRpcMessage | undefined> => {
      const id = this.nextId++;
      return this.postJsonRpc(
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        },
        { expectedId: id },
      );
    };

    let message: JsonRpcMessage | undefined;
    try {
      message = await invoke();
    } catch (error) {
      if (error instanceof McpHttpError && error.status === 404 && this.sessionId) {
        await this.initialize(true);
        message = await invoke();
      } else {
        throw error;
      }
    }

    if (!message) {
      throw new Error('mcp_empty_response');
    }
    if (message.error) {
      const errMsg = this.sanitize(String(message.error.message ?? 'unknown error'));
      throw new Error(`mcp_rpc_error: ${errMsg}`);
    }

    const result = message.result as McpToolCallResult | undefined;
    if (!result || typeof result !== 'object') {
      throw new Error('mcp_invalid_tool_result');
    }

    if (result.isError === true) {
      const detail =
        result.structuredContent !== undefined
          ? JSON.stringify(result.structuredContent)
          : (result.content?.[0]?.text ?? 'tool returned error');
      throw new Error(`mcp_tool_error: ${this.sanitize(String(detail)).slice(0, 300)}`);
    }

    if (result.structuredContent !== undefined) {
      return result.structuredContent as T;
    }

    const firstText = result.content?.[0]?.text;
    if (typeof firstText === 'string') {
      try {
        return JSON.parse(firstText) as T;
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        throw new Error(`mcp_invalid_tool_payload: ${this.sanitize(raw).slice(0, 160)}`);
      }
    }

    throw new Error('mcp_empty_tool_result');
  }

  async search(params: {
    query: string;
    namespaces: string[];
    docTypes?: string[];
    topK?: number;
    minScore?: number;
    minVectorScore?: number;
  }): Promise<RecallOutcome | RecallFailure> {
    const args: Record<string, unknown> = {
      query: params.query,
      namespaces: params.namespaces,
    };
    if (params.docTypes !== undefined) args.docTypes = params.docTypes;
    if (params.topK !== undefined) args.topK = params.topK;
    if (params.minScore !== undefined) args.minScore = params.minScore;
    if (params.minVectorScore !== undefined) args.minVectorScore = params.minVectorScore;

    const payload = await this.callTool<RecallOutcome | RecallFailure>('rag_search', args);
    if (payload && typeof payload === 'object' && payload.ok === true) {
      return payload;
    }
    if (payload && typeof payload === 'object' && payload.ok === false) {
      return {
        ok: false,
        status: payload.status ?? 'unavailable',
        message: this.sanitize(String(payload.message ?? 'RAG MCP 检索失败。')),
      };
    }
    return { ok: false, status: 'unavailable', message: 'RAG MCP 返回了无效的检索结果。' };
  }

  async upsert(params: {
    id?: string;
    namespace: string;
    docType: string;
    title: string;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ ok: boolean; id?: string; vectorized?: boolean; created?: boolean; message?: string }> {
    const args: Record<string, unknown> = {
      namespace: params.namespace,
      docType: params.docType,
      title: params.title,
      content: params.content,
    };
    if (params.id !== undefined) args.id = params.id;
    if (params.metadata !== undefined) args.metadata = params.metadata;
    return this.callTool<{
      ok: boolean;
      id?: string;
      vectorized?: boolean;
      created?: boolean;
      message?: string;
    }>('rag_upsert', args);
  }

  async forget(params: { namespace: string; query: string }): Promise<{ ok: boolean; removed: number }> {
    const payload = await this.callTool<{ ok: boolean; removed?: number }>('rag_forget', {
      namespace: params.namespace,
      query: params.query,
    });
    return {
      ok: payload?.ok === true,
      removed: typeof payload?.removed === 'number' ? payload.removed : 0,
    };
  }

  async stats(namespace?: string): Promise<Record<string, unknown>> {
    return this.callTool<Record<string, unknown>>('rag_stats', namespace ? { namespace } : {});
  }
}
