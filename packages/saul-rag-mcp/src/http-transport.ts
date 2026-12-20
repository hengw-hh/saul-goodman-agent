import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { RagEngine } from './rag-engine.js';
import { createSaulRagMcpServer, type RagMcpScopeMode } from './server.js';

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  const clean = String(host ?? '').trim().toLowerCase();
  return LOOPBACK_HOSTS.has(clean);
}

function isAllowedHostHeader(header: string | undefined): boolean {
  if (!header) return false;
  const trimmed = header.trim().toLowerCase();
  // Match 127.0.0.1(:port), localhost(:port), [::1](:port)
  if (/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/u.test(trimmed)) return true;
  if (/^\[::1\](?::\d{1,5})?$/u.test(trimmed)) return true;
  return false;
}

function isAllowedOriginHeader(header: string | undefined): boolean {
  if (!header) return true; // Non-browser clients (curl, OpenClaw, Node fetch) omit Origin.
  try {
    const parsed = new URL(header);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = String(req.headers.authorization ?? '').trim();
  const m = /^Bearer\s+(.+)$/iu.exec(auth);
  return m?.[1]?.trim() || undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('payload_too_large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

export interface CreateLoopbackMcpHttpServerOptions {
  engine: RagEngine;
  scopeMode?: RagMcpScopeMode;
  host?: string;
  port?: number;
  token: string;
  /** Optional override for Docker-internal bridge binding; default strictly enforces loopback-only. */
  allowNonLoopbackHost?: boolean;
}

/**
 * Create a hardened loopback-only Streamable HTTP MCP server backed by a single RagEngine instance.
 * Enforces: loopback binding, Bearer token (timingSafeEqual), Host DNS-rebinding check, and Origin check.
 */
export function createLoopbackMcpHttpServer(options: CreateLoopbackMcpHttpServerOptions): {
  server: Server;
  host: string;
  port: number;
  scopeMode: RagMcpScopeMode;
} {
  const host = (options.host ?? '127.0.0.1').trim();
  const port = options.port ?? 20145;
  const scopeMode: RagMcpScopeMode = options.scopeMode ?? 'canon_readonly';
  const token = String(options.token ?? '').trim();

  if (!options.allowNonLoopbackHost && !isLoopbackHost(host)) {
    throw new Error(`refusing_non_loopback_bind: host "${host}" is not loopback (use 127.0.0.1 or ::1)`);
  }
  if (!token || token.length < 8) {
    throw new Error('mcp_http_token_required: SAUL_RAG_MCP_TOKEN must be at least 8 characters in HTTP mode');
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (!options.allowNonLoopbackHost && !isAllowedHostHeader(req.headers.host)) {
        sendJson(res, 403, { ok: false, error: 'forbidden_host', message: 'Host header must be loopback.' });
        return;
      }

      if (!isAllowedOriginHeader(req.headers.origin)) {
        sendJson(res, 403, { ok: false, error: 'forbidden_origin', message: 'Cross-origin request rejected.' });
        return;
      }

      if (url.pathname === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        sendJson(res, 200, { ok: true, transport: 'streamable-http', scopeMode });
        return;
      }

      if (url.pathname !== '/mcp') {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }

      // Mandatory Bearer token authentication for all /mcp traffic
      const provided = extractBearerToken(req);
      if (!provided || !safeEqual(provided, token)) {
        sendJson(res, 401, {
          ok: false,
          error: 'unauthorized',
          message: 'Valid Authorization: Bearer <token> header is required.',
        });
        return;
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        // Stateless mode: SSE listen / session delete are not needed and return 405 cleanly per MCP spec.
        sendJson(res, 405, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed in stateless Streamable HTTP mode.' },
          id: null,
        });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg === 'payload_too_large' ? 413 : 400;
        sendJson(res, status, {
          jsonrpc: '2.0',
          error: { code: -32700, message: status === 413 ? 'Payload too large' : 'Invalid JSON body' },
          id: null,
        });
        return;
      }

      const mcpServer = createSaulRagMcpServer({ engine: options.engine, scopeMode });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on('close', () => {
        void transport.close().catch(() => undefined);
        void mcpServer.close().catch(() => undefined);
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[saul-rag-mcp] HTTP error: ${msg}\n`);
      sendJson(res, 500, {
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  });

  return { server, host, port, scopeMode };
}
