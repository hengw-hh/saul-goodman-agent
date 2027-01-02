#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createLoopbackMcpHttpServer } from './http-transport.js';
import { RagEngine, resolveMcpDatabaseBackend, type RagDbBackend } from './rag-engine.js';
import { createSaulRagMcpServer, resolveScopeMode, type RagMcpScopeMode } from './server.js';

export interface ParsedCliArgs {
  help: boolean;
  transport: 'stdio' | 'http';
  host: string;
  port: number;
  dbPath: string;
  dbBackend: RagDbBackend;
  databaseUrl?: string;
  scopeMode: RagMcpScopeMode;
  token: string;
  embeddingBaseUrl?: string;
  embeddingModel?: string;
  rerankEnabled?: boolean;
  rerankBaseUrl?: string;
  rerankModel?: string;
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedCliArgs {
  let help = false;
  let transport: 'stdio' | 'http' = env.SAUL_RAG_MCP_TRANSPORT === 'http' ? 'http' : 'stdio';
  let host = env.SAUL_RAG_MCP_HOST || '127.0.0.1';
  let port = Number(env.SAUL_RAG_MCP_PORT || 20145);
  let dbPath = env.SAUL_RAG_DB_PATH || resolve(process.cwd(), '.local', 'rag', 'saul-rag.sqlite');
  let dbBackend: RagDbBackend = resolveMcpDatabaseBackend(undefined, env);
  let databaseUrl = env.SAUL_DATABASE_URL;
  let scopeMode = resolveScopeMode(env.SAUL_RAG_MCP_SCOPE_MODE);
  let token = env.SAUL_RAG_MCP_TOKEN || '';
  let embeddingBaseUrl = env.SAUL_EMBEDDING_BASE_URL;
  let embeddingModel = env.SAUL_EMBEDDING_MODEL;
  let rerankEnabled: boolean | undefined =
    env.SAUL_RERANK_ENABLED !== undefined
      ? env.SAUL_RERANK_ENABLED === '1' || env.SAUL_RERANK_ENABLED.toLowerCase() === 'true'
      : undefined;
  let rerankBaseUrl = env.SAUL_RERANK_BASE_URL;
  let rerankModel = env.SAUL_RERANK_MODEL;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--transport' && argv[i + 1]) {
      const next = argv[++i]!.toLowerCase();
      if (next !== 'stdio' && next !== 'http') throw new Error(`invalid_transport: ${next}`);
      transport = next;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i]!;
    } else if (arg === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]!);
      if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error(`invalid_port: ${p}`);
      port = p;
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = resolve(argv[++i]!);
    } else if (arg === '--backend' && argv[i + 1]) {
      const raw = argv[++i]!.toLowerCase();
      if (raw !== 'sqlite' && raw !== 'postgres' && raw !== 'postgresql' && raw !== 'pg') {
        throw new Error(`invalid_backend: ${raw}`);
      }
      dbBackend = resolveMcpDatabaseBackend(raw, env);
    } else if (arg === '--database-url' && argv[i + 1]) {
      databaseUrl = argv[++i]!;
      dbBackend = 'postgres';
    } else if (arg === '--scope-mode' && argv[i + 1]) {
      const raw = argv[++i]!;
      if (raw !== 'canon_readonly' && raw !== 'scoped_full') throw new Error(`invalid_scope_mode: ${raw}`);
      scopeMode = raw;
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[++i]!;
    } else if (arg === '--embedding-url' && argv[i + 1]) {
      embeddingBaseUrl = argv[++i]!;
    } else if (arg === '--embedding-model' && argv[i + 1]) {
      embeddingModel = argv[++i]!;
    } else if (arg === '--rerank-enabled') {
      rerankEnabled = true;
    } else if (arg === '--no-rerank') {
      rerankEnabled = false;
    } else if (arg === '--rerank-url' && argv[i + 1]) {
      rerankBaseUrl = argv[++i]!;
    } else if (arg === '--rerank-model' && argv[i + 1]) {
      rerankModel = argv[++i]!;
    } else {
      throw new Error(`unknown_argument: ${arg}`);
    }
  }

  return {
    help,
    transport,
    host,
    port: Number.isFinite(port) ? port : 20145,
    dbPath,
    dbBackend,
    ...(databaseUrl ? { databaseUrl } : {}),
    scopeMode,
    token,
    embeddingBaseUrl,
    embeddingModel,
    ...(rerankEnabled !== undefined ? { rerankEnabled } : {}),
    ...(rerankBaseUrl ? { rerankBaseUrl } : {}),
    ...(rerankModel ? { rerankModel } : {}),
  };
}

export async function runCli(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const args = parseCliArgs(argv, env);
  if (args.help) {
    process.stderr.write(
      [
        'Usage: saul-rag-mcp [options]',
        '  --transport <stdio|http>     Transport mode (default: stdio)',
        '  --host <127.0.0.1|::1>       Bind host for http mode (loopback only, default: 127.0.0.1)',
        '  --port <number>              Bind port for http mode (default: 20145)',
        '  --db <path>                  SQLite RAG database path (default: SAUL_RAG_DB_PATH or .local/rag/saul-rag.sqlite)',
        '  --scope-mode <mode>          canon_readonly (default) | scoped_full',
        '  --token <secret>             Bearer token for http mode (default: SAUL_RAG_MCP_TOKEN)',
        '  --rerank-enabled             Enable cloud reranking strictly for public canon namespace',
        '  --rerank-url <url>           Rerank endpoint base URL (default: SAUL_RERANK_BASE_URL)',
        '  --rerank-model <model>       Rerank model name (default: qwen3-rerank)',
      ].join('\n') + '\n',
    );
    return;
  }

  const engine = new RagEngine({
    dbPath: args.dbPath,
    dbBackend: args.dbBackend,
    ...(args.databaseUrl ? { databaseUrl: args.databaseUrl } : {}),
    embeddingBaseUrl: args.embeddingBaseUrl,
    embeddingModel: args.embeddingModel,
    ...(args.rerankEnabled !== undefined ? { rerankEnabled: args.rerankEnabled } : {}),
    ...(args.rerankBaseUrl ? { rerankBaseUrl: args.rerankBaseUrl } : {}),
    ...(args.rerankModel ? { rerankModel: args.rerankModel } : {}),
    env,
  });

  if (args.transport === 'stdio') {
    const server = createSaulRagMcpServer({ engine, scopeMode: args.scopeMode });
    const transport = new StdioServerTransport();
    const shutdown = () => {
      void server.close().catch(() => undefined);
      engine.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await server.connect(transport);
    // Log strictly to stderr so stdout remains clean for JSON-RPC frames.
    process.stderr.write(`[saul-rag-mcp] stdio ready scopeMode=${args.scopeMode}\n`);
    return;
  }

  const { server, host, port } = createLoopbackMcpHttpServer({
    engine,
    scopeMode: args.scopeMode,
    host: args.host,
    port: args.port,
    token: args.token,
  });

  const shutdown = () => {
    server.close(() => {
      engine.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  process.stderr.write(
    `[saul-rag-mcp] streamable-http listening on http://${host}:${port}/mcp scopeMode=${args.scopeMode}\n`,
  );
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli().catch((err) => {
    process.stderr.write(`[saul-rag-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
