import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  DEFAULT_RAG_TOP_K,
  MAX_RAG_TOP_K,
  isValidRagNamespace,
  type RagEngine,
} from './rag-engine.js';

export type RagMcpScopeMode = 'canon_readonly' | 'scoped_full';

export function resolveScopeMode(raw?: string): RagMcpScopeMode {
  return raw?.trim().toLowerCase() === 'scoped_full' ? 'scoped_full' : 'canon_readonly';
}

export interface CreateSaulRagMcpServerOptions {
  engine: RagEngine;
  scopeMode?: RagMcpScopeMode;
  serverName?: string;
  serverVersion?: string;
}

function jsonToolResponse(payload: Record<string, unknown>, isError = false) {
  return {
    isError,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/**
 * Create a standard MCP Server instance backed by a single-writer RagEngine.
 *
 * Security model (SAUL_RAG_MCP_SCOPE_MODE):
 * - `canon_readonly` (default): hides rag_upsert & rag_forget from tools/list,
 *   refuses any non-canon namespace request, and restricts stats/resources strictly to `canon`.
 * - `scoped_full` (internal trusted callers only): exposes all 4 tools with strict
 *   namespace allowlist validation (`canon` | `private:owner` | `group:<16hex>`).
 */
export function createSaulRagMcpServer(options: CreateSaulRagMcpServerOptions): McpServer {
  const { engine } = options;
  const scopeMode: RagMcpScopeMode = options.scopeMode ?? 'canon_readonly';
  const server = new McpServer({
    name: options.serverName ?? 'saul-rag-mcp',
    version: options.serverVersion ?? '0.1.0',
  });

  // 1. Tool: rag_search (both canon_readonly and scoped_full)
  server.registerTool(
    'rag_search',
    {
      title: 'Hybrid RAG Search',
      description:
        scopeMode === 'canon_readonly'
          ? 'Search Saul Goodman public canon knowledge (Better Call Saul / Breaking Bad) via hybrid vector + FTS5 recall (read-only canon namespace).'
          : 'Search Saul Goodman hybrid SQLite RAG index across caller-validated isolated namespaces (canon, private:owner, group:<16hex>).',
      inputSchema: {
        query: z.string().min(1).max(400),
        namespaces: z.array(z.string().min(1).max(64)).min(1).max(4).optional(),
        docTypes: z.array(z.string().min(1).max(64)).max(8).optional(),
        topK: z.number().int().min(1).max(MAX_RAG_TOP_K).optional(),
        minScore: z.number().min(0).max(1).optional(),
        minVectorScore: z.number().min(0).max(1).optional(),
      },
    },
    async (args) => {
      const requested = args.namespaces && args.namespaces.length > 0 ? args.namespaces : ['canon'];

      if (scopeMode === 'canon_readonly') {
        const forbidden = requested.find((ns) => ns.trim() !== 'canon');
        if (forbidden) {
          return jsonToolResponse(
            {
              ok: false,
              status: 'refused',
              error: 'scope_denied',
              message: 'canon_readonly mode only permits searching the public "canon" namespace.',
            },
            true,
          );
        }
      } else {
        for (const ns of requested) {
          if (!isValidRagNamespace(ns)) {
            return jsonToolResponse(
              {
                ok: false,
                status: 'refused',
                error: 'invalid_namespace',
                message: `Namespace must match canon, private:owner, or group:<16hex>: ${ns}`,
              },
              true,
            );
          }
        }
      }

      const result = await engine.search({
        query: args.query,
        namespaces: scopeMode === 'canon_readonly' ? ['canon'] : requested,
        docTypes: args.docTypes,
        topK: args.topK ?? DEFAULT_RAG_TOP_K,
        minScore: args.minScore,
        minVectorScore: args.minVectorScore,
      });

      return jsonToolResponse(result as unknown as Record<string, unknown>, !result.ok);
    },
  );

  // 2. Tool: rag_stats (both modes; canon_readonly strictly scopes counts to canon only)
  server.registerTool(
    'rag_stats',
    {
      title: 'RAG Index Statistics',
      description: 'Return index metadata, embedding model/dimension, and document counts without exposing private text.',
      inputSchema: {
        namespace: z.string().min(1).max(64).optional(),
      },
    },
    async (args) => {
      if (scopeMode === 'canon_readonly' && args.namespace && args.namespace.trim() !== 'canon') {
        return jsonToolResponse(
          {
            ok: false,
            error: 'scope_denied',
            message: 'canon_readonly mode only permits inspecting the "canon" namespace.',
          },
          true,
        );
      }
      if (scopeMode === 'scoped_full' && args.namespace && !isValidRagNamespace(args.namespace)) {
        return jsonToolResponse(
          {
            ok: false,
            error: 'invalid_namespace',
            message: `Invalid namespace format: ${args.namespace}`,
          },
          true,
        );
      }

      const stats = await engine.statsAsync({
        namespace: args.namespace,
        canonOnly: scopeMode === 'canon_readonly',
      });
      return jsonToolResponse(stats as unknown as Record<string, unknown>, false);
    },
  );

  // 3 & 4. Write/Delete tools ONLY registered in `scoped_full` mode (hidden in `canon_readonly`).
  if (scopeMode === 'scoped_full') {
    server.registerTool(
      'rag_upsert',
      {
        title: 'Upsert RAG Document',
        description:
          'Insert or update a document in the single-writer SQLite RAG index via the serialized write queue. Persists text safely even if Embedding is temporarily offline.',
        inputSchema: {
          id: z.string().min(1).max(160).optional(),
          namespace: z.string().min(1).max(64),
          docType: z.string().min(1).max(64),
          title: z.string().min(1).max(200),
          content: z.string().min(1).max(12000),
          metadata: z.record(z.string(), z.unknown()).optional(),
        },
      },
      async (args) => {
        if (!isValidRagNamespace(args.namespace)) {
          return jsonToolResponse(
            {
              ok: false,
              error: 'invalid_namespace',
              message: `Namespace must match canon, private:owner, or group:<16hex>: ${args.namespace}`,
            },
            true,
          );
        }
        try {
          const outcome = await engine.upsert({
            id: args.id,
            namespace: args.namespace,
            docType: args.docType,
            title: args.title,
            content: args.content,
            metadata: args.metadata,
          });
          return jsonToolResponse(outcome as unknown as Record<string, unknown>, false);
        } catch (error) {
          return jsonToolResponse(
            {
              ok: false,
              error: 'upsert_failed',
              message: error instanceof Error ? error.message : String(error),
            },
            true,
          );
        }
      },
    );

    server.registerTool(
      'rag_forget',
      {
        title: 'Forget Archived Memory',
        description:
          'Delete matching archived memory records inside one exact non-canon namespace (private:owner or group:<16hex>). Cannot delete canon.',
        inputSchema: {
          namespace: z.string().min(1).max(64),
          query: z.string().min(2).max(400),
        },
      },
      async (args) => {
        if (!isValidRagNamespace(args.namespace)) {
          return jsonToolResponse(
            {
              ok: false,
              error: 'invalid_namespace',
              message: `Invalid namespace format: ${args.namespace}`,
            },
            true,
          );
        }
        if (args.namespace.trim() === 'canon') {
          return jsonToolResponse(
            {
              ok: false,
              error: 'cannot_forget_canon',
              message: 'Public canon knowledge cannot be deleted via rag_forget.',
            },
            true,
          );
        }
        try {
          const outcome = await engine.forget({
            namespace: args.namespace,
            query: args.query,
          });
          return jsonToolResponse(outcome as unknown as Record<string, unknown>, false);
        } catch (error) {
          return jsonToolResponse(
            {
              ok: false,
              error: 'forget_failed',
              message: error instanceof Error ? error.message : String(error),
            },
            true,
          );
        }
      },
    );
  }

  // Resources (read-only, strictly non-sensitive)
  server.registerResource(
    'rag-meta',
    'saul-rag://meta',
    {
      title: 'Saul RAG Index Metadata',
      description: 'Health, schema version, embedding model/dimension, and scope mode of the Saul RAG server.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const stats = await engine.statsAsync({ canonOnly: scopeMode === 'canon_readonly' });
      const payload = {
        ok: true,
        backend: engine.backend,
        scopeMode,
        configuredModel: engine.embeddingModel,
        rerankEnabled: engine.rerankConfig.enabled,
        rerankModel: engine.rerankConfig.enabled ? engine.rerankConfig.model : null,
        rerankScope: 'canon_only',
        dbAvailable: stats.dbAvailable,
        schemaVersion: stats.schemaVersion ?? null,
        indexModel: stats.embeddingModel ?? null,
        indexDim: stats.embeddingDim ?? null,
        modelAligned: !stats.embeddingModel || stats.embeddingModel === engine.embeddingModel,
        totalDocuments: stats.totalDocuments,
        totalVectors: stats.totalVectors,
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    'rag-canon-scenes',
    'saul-rag://canon/scenes',
    {
      title: 'Saul Public Canon Catalog',
      description: 'Read-only catalog of public canon scenes (strictly namespace="canon"; never includes private or group memories).',
      mimeType: 'application/json',
    },
    async (uri) => {
      const scenes = await engine.listCanonScenesAsync(100);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ namespace: 'canon', count: scenes.length, scenes }, null, 2),
          },
        ],
      };
    },
  );

  return server;
}
