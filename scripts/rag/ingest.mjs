#!/usr/bin/env node
// Portable incremental RAG ingestor & one-click --reindex migration tool.
// Reads cleaned JSONL files -> embeds via OpenAI-compatible /v1/embeddings -> writes to SQLite (.local/rag/saul-rag.sqlite).

import { existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EmbeddingClient } from './embed-client.mjs';
import { computeContentHash, RagStore } from './rag-store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CLEAN_DIR = join(ROOT, '.local', 'rag', 'clean');
const DEFAULT_DB_PATH = join(ROOT, '.local', 'rag', 'saul-rag.sqlite');
const DEFAULT_ENV_FILE = join(ROOT, 'infra', '.env');

function readEnvFileSafe(path = DEFAULT_ENV_FILE) {
  if (!path || !existsSync(path)) return {};
  const out = {};
  try {
    for (const raw of readFileSync(path, 'utf8').split(/\r?\n/u)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim().replace(/^export\s+/u, '');
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
  } catch {
    return {};
  }
  return out;
}

let cachedPgRuntime;
async function loadPgRuntime() {
  if (!cachedPgRuntime) {
    const modUrl = pathToFileURL(join(ROOT, 'plugins', 'saul', 'dist', 'approvals-runtime.js')).href;
    cachedPgRuntime = await import(modUrl);
  }
  return cachedPgRuntime;
}

async function resolveIngestPgStore({ pgStore, dbBackend, databaseUrl, explicitDbPath, env, envFile }) {
  if (pgStore) return { store: pgStore, owns: false };
  if (explicitDbPath && !dbBackend && !databaseUrl) return null;
  const mergedEnv = { ...readEnvFileSafe(envFile), ...env };
  const rawBackend = databaseUrl ? 'postgres' : (dbBackend ?? mergedEnv.SAUL_DB_BACKEND ?? '');
  if (!['postgres', 'postgresql', 'pg'].includes(String(rawBackend).trim().toLowerCase())) {
    return null;
  }
  const mod = await loadPgRuntime();
  const url = mod.resolveDatabaseUrl(databaseUrl, mergedEnv, { defaultHost: '127.0.0.1' });
  if (!url) return null;
  return { store: new mod.PgRagStore({ databaseUrl: url }), owns: true };
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readJsonl(filePath) {
  const raw = await readFile(filePath, 'utf8');
  return raw
    .split(/\r?\n/u)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

function sanitizeToken(text, token) {
  const str = String(text ?? '');
  return token ? str.split(token).join('[REDACTED]') : str;
}

function parseSseMessages(rawText) {
  const messages = [];
  for (const block of rawText.split(/\r?\n\r?\n/u)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') messages.push(parsed);
    } catch {
      // Ignore non-JSON SSE keep-alive or comment lines.
    }
  }
  return messages;
}

function pickJsonRpcMessage(messages, expectedId) {
  if (messages.length === 0) return undefined;
  if (expectedId !== undefined) {
    const exact = messages.find((m) => m.id === expectedId);
    if (exact) return exact;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if ('result' in messages[i] || 'error' in messages[i]) return messages[i];
  }
  return messages[messages.length - 1];
}

async function createMcpSession({ url, token, timeoutMs = DEFAULT_MCP_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
  let sessionId;
  let nextId = 1;

  const buildHeaders = (includeSession = true) => {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (includeSession && sessionId) headers['Mcp-Session-Id'] = sessionId;
    return headers;
  };

  const post = async (body, { expectedId, includeSession = true } = {}) => {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: buildHeaders(includeSession),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`mcp_transport_error: ${sanitizeToken(err?.message ?? err, token).slice(0, 200)}`);
    }
    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession && returnedSession.trim()) sessionId = returnedSession.trim();

    if (!res.ok) {
      const bodyText = sanitizeToken(await res.text().catch(() => ''), token).trim().slice(0, 200);
      const err = new Error(bodyText ? `mcp_http_${res.status}: ${bodyText}` : `mcp_http_${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }
    if (res.status === 202 || res.status === 204) return undefined;
    const rawText = await res.text();
    if (!rawText.trim()) return undefined;
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return pickJsonRpcMessage(parseSseMessages(rawText), expectedId);
    }
    if (contentType.includes('application/json') || rawText.trimStart().startsWith('{')) {
      return JSON.parse(rawText);
    }
    return pickJsonRpcMessage(parseSseMessages(rawText), expectedId);
  };

  const initialize = async (force = false) => {
    if (force) sessionId = undefined;
    const initId = nextId++;
    const msg = await post(
      {
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'saul-rag-ingest', version: '0.1.0' },
        },
      },
      { expectedId: initId, includeSession: false },
    );
    if (msg?.error) {
      throw new Error(`mcp_initialize_error: ${sanitizeToken(msg.error.message ?? 'unknown', token)}`);
    }
    try {
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } catch {
      // Best-effort notification for stateful servers; ignore stateless rejections.
    }
  };

  await initialize(false);

  return {
    async callTool(name, args) {
      const invoke = async () => {
        const id = nextId++;
        return post(
          {
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args },
          },
          { expectedId: id },
        );
      };
      let msg;
      try {
        msg = await invoke();
      } catch (err) {
        if (err?.httpStatus === 404 && sessionId) {
          await initialize(true);
          msg = await invoke();
        } else {
          throw err;
        }
      }
      if (!msg) throw new Error('mcp_empty_response');
      if (msg.error) {
        throw new Error(`mcp_rpc_error: ${sanitizeToken(msg.error.message ?? 'unknown', token)}`);
      }
      const result = msg.result;
      if (!result || typeof result !== 'object') throw new Error('mcp_invalid_tool_result');
      if (result.isError === true) {
        const detail =
          result.structuredContent !== undefined
            ? JSON.stringify(result.structuredContent)
            : (result.content?.[0]?.text ?? 'tool returned error');
        throw new Error(`mcp_tool_error: ${sanitizeToken(detail, token).slice(0, 300)}`);
      }
      if (result.structuredContent !== undefined) return result.structuredContent;
      if (typeof result.content?.[0]?.text === 'string') return JSON.parse(result.content[0].text);
      throw new Error('mcp_empty_tool_result');
    },
  };
}

export async function runIngest({
  cleanDir = DEFAULT_CLEAN_DIR,
  dbPath,
  dbBackend,
  databaseUrl,
  pgStore,
  envFile = DEFAULT_ENV_FILE,
  source = 'auto', // 'auto' | 'stage-a' | 'stage-b' | 'all'
  reindex = false,
  prune = false,
  env = process.env,
  client,
  mcpUrl,
  mcpToken,
  fetchImpl,
  timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
  log = console.log,
} = {}) {
  const explicitDbPath = dbPath !== undefined;
  const effectiveDbPath = dbPath ?? DEFAULT_DB_PATH;
  const rawMcpUrl = mcpUrl ?? env.SAUL_RAG_MCP_URL;
  const resolvedMcpUrl = typeof rawMcpUrl === 'string' && rawMcpUrl.trim() ? rawMcpUrl.trim() : undefined;
  const rawMcpToken = mcpToken ?? env.SAUL_RAG_MCP_TOKEN;
  const resolvedMcpToken = typeof rawMcpToken === 'string' && rawMcpToken.trim() ? rawMcpToken.trim() : undefined;

  if (resolvedMcpUrl && reindex) {
    throw new Error('reindex_requires_offline_direct_mode: stop MCP server and omit --mcp-url to run --reindex');
  }

  const stageAPath = join(cleanDir, 'canon-chunks.jsonl');
  const stageBPath = join(cleanDir, 'canon-zh-cards.jsonl');

  const inputFiles = [];
  if (source === 'stage-a') {
    inputFiles.push(stageAPath);
  } else if (source === 'stage-b') {
    inputFiles.push(stageBPath);
  } else {
    if (await exists(stageAPath)) inputFiles.push(stageAPath);
    if (await exists(stageBPath)) inputFiles.push(stageBPath);
  }

  // Online single-writer MCP mode: never opens local SQLite directly.
  if (resolvedMcpUrl) {
    const incoming = [];
    for (const file of inputFiles) {
      const rows = await readJsonl(file);
      incoming.push(...rows);
      log(`[ingest] Loaded ${rows.length} records from ${file}`);
    }
    if (incoming.length === 0) {
      throw new Error(`no_input_jsonl_found_in: ${cleanDir}`);
    }
    log(`[ingest] Online MCP mode: sending ${incoming.length} records sequentially to ${resolvedMcpUrl}...`);
    const session = await createMcpSession({
      url: resolvedMcpUrl,
      token: resolvedMcpToken,
      timeoutMs,
      fetchImpl: fetchImpl ?? globalThis.fetch,
    });
    let inserted = 0;
    let vectorized = 0;
    for (const rawDoc of incoming) {
      const payload = await session.callTool('rag_upsert', {
        id: rawDoc.id,
        namespace: rawDoc.namespace ?? 'canon',
        docType: rawDoc.doc_type ?? rawDoc.docType ?? 'canon',
        title: rawDoc.title,
        content: rawDoc.content,
        metadata: rawDoc.metadata ?? {},
      });
      if (!payload || payload.ok !== true) {
        const msg = sanitizeToken(payload?.message ?? payload?.error ?? 'upsert failed', resolvedMcpToken);
        throw new Error(`mcp_upsert_failed for ${rawDoc.id}: ${msg}`);
      }
      inserted += 1;
      if (payload.vectorized) vectorized += 1;
    }
    log(`[ingest] Online MCP ingest complete: inserted=${inserted}, vectorized=${vectorized}, mode=mcp`);
    return { inserted, updated: 0, skipped: 0, reindexed: 0, pruned: 0, vectorized, mode: 'mcp' };
  }

  const embedClient = client ?? new EmbeddingClient({ env });

  const pgCtx = await resolveIngestPgStore({
    pgStore,
    dbBackend,
    databaseUrl,
    explicitDbPath,
    env,
    envFile,
  });

  if (pgCtx) {
    const store = pgCtx.store;
    try {
      const incoming = [];
      for (const file of inputFiles) {
        const rows = await readJsonl(file);
        incoming.push(...rows);
        log(`[ingest:pg] Loaded ${rows.length} records from ${file}`);
      }

      if (reindex) {
        const byId = new Map();
        for (const existing of await store.listDocuments()) {
          byId.set(existing.id, existing);
        }
        for (const doc of incoming) {
          byId.set(doc.id, {
            ...doc,
            namespace: doc.namespace ?? 'canon',
            doc_type: doc.doc_type ?? 'canon',
            content_hash: computeContentHash(doc),
          });
        }
        const allDocs = [...byId.values()];
        if (allDocs.length === 0) {
          log('[ingest:pg] --reindex requested but 0 documents found.');
          return { inserted: 0, updated: 0, skipped: 0, reindexed: 0, pruned: 0, backend: 'postgres' };
        }
        log(`[ingest:pg] Reindexing ${allDocs.length} documents with model=${embedClient.model} (${embedClient.baseUrl})...`);
        const vectors = await embedClient.embedBatch(allDocs.map((d) => d.content));
        const dim = vectors[0].length;
        await store.resetVectorsForReindex({ model: embedClient.model, dim, baseUrlHint: embedClient.baseUrl });
        for (let i = 0; i < allDocs.length; i += 1) {
          await store.upsertDocument(allDocs[i], vectors[i]);
        }
        let pruned = 0;
        if (prune && incoming.length > 0) {
          const keepCanonIds = new Set(incoming.filter((d) => (d.namespace ?? 'canon') === 'canon').map((d) => d.id));
          pruned = await store.deleteStaleInNamespace('canon', keepCanonIds);
        }
        log(`[ingest:pg] Reindex complete: reindexed=${allDocs.length}, dim=${dim}, pruned=${pruned}`);
        return { inserted: 0, updated: 0, skipped: 0, reindexed: allDocs.length, pruned, dim, backend: 'postgres' };
      }

      if (incoming.length === 0) {
        throw new Error(`no_input_jsonl_found_in: ${cleanDir}`);
      }

      const existingMap = await store.getExistingHashMap();
      const toEmbed = [];
      let skipped = 0;
      for (const rawDoc of incoming) {
        const doc = {
          ...rawDoc,
          namespace: rawDoc.namespace ?? 'canon',
          doc_type: rawDoc.doc_type ?? 'canon',
        };
        const hash = computeContentHash(doc);
        doc.content_hash = hash;
        const prev = existingMap.get(doc.id);
        if (prev && prev.contentHash === hash && prev.hasVector) {
          skipped += 1;
        } else {
          toEmbed.push({ doc, isUpdate: Boolean(prev) });
        }
      }

      let inserted = 0;
      let updated = 0;
      let dim = (await store.getIndexInfo()).embeddingDim;

      if (toEmbed.length > 0) {
        log(
          `[ingest:pg] Embedding ${toEmbed.length} changed/new docs (skipped=${skipped}) via model=${embedClient.model} (${embedClient.baseUrl})...`,
        );
        const vectors = await embedClient.embedBatch(toEmbed.map((item) => item.doc.content));
        dim = vectors[0].length;
        await store.ensureModelCompatible({ model: embedClient.model, dim, baseUrlHint: embedClient.baseUrl });
        for (let i = 0; i < toEmbed.length; i += 1) {
          await store.upsertDocument(toEmbed[i].doc, vectors[i]);
          if (toEmbed[i].isUpdate) updated += 1;
          else inserted += 1;
        }
      } else {
        log(`[ingest:pg] Up-to-date: all ${skipped} documents unchanged, 0 embedding requests needed.`);
      }

      let pruned = 0;
      if (prune) {
        const keepCanonIds = new Set(incoming.filter((d) => (d.namespace ?? 'canon') === 'canon').map((d) => d.id));
        pruned = await store.deleteStaleInNamespace('canon', keepCanonIds);
      }

      const info = await store.getIndexInfo();
      log(
        `[ingest:pg] Done: inserted=${inserted}, updated=${updated}, skipped=${skipped}, pruned=${pruned}, totalDocs=${info.documentCount}, model=${info.embeddingModel}(${info.embeddingDim}d)`,
      );
      return { inserted, updated, skipped, reindexed: 0, pruned, dim, backend: 'postgres' };
    } finally {
      if (pgCtx.owns) await store.close().catch(() => {});
    }
  }

  const store = new RagStore(effectiveDbPath);
  try {
    // 1. Load incoming JSONL records (if any).
    const incoming = [];
    for (const file of inputFiles) {
      const rows = await readJsonl(file);
      incoming.push(...rows);
      log(`[ingest] Loaded ${rows.length} records from ${file}`);
    }

    // 2. If --reindex, re-embed ALL existing DB docs (including group/private cold memories!) + any incoming docs.
    if (reindex) {
      const byId = new Map();
      for (const existing of store.listDocuments()) {
        byId.set(existing.id, existing);
      }
      for (const doc of incoming) {
        byId.set(doc.id, {
          ...doc,
          namespace: doc.namespace ?? 'canon',
          doc_type: doc.doc_type ?? 'canon',
          content_hash: computeContentHash(doc),
        });
      }
      const allDocs = [...byId.values()];
      if (allDocs.length === 0) {
        log('[ingest] --reindex requested but 0 documents found.');
        return { inserted: 0, updated: 0, skipped: 0, reindexed: 0, pruned: 0 };
      }
      log(`[ingest] Reindexing ${allDocs.length} documents with model=${embedClient.model} (${embedClient.baseUrl})...`);
      const vectors = await embedClient.embedBatch(allDocs.map((d) => d.content));
      const dim = vectors[0].length;
      store.resetVectorsForReindex({ model: embedClient.model, dim, baseUrlHint: embedClient.baseUrl });
      for (let i = 0; i < allDocs.length; i += 1) {
        store.upsertDocument(allDocs[i], vectors[i]);
      }
      let pruned = 0;
      if (prune && incoming.length > 0) {
        const keepCanonIds = new Set(incoming.filter((d) => (d.namespace ?? 'canon') === 'canon').map((d) => d.id));
        pruned = store.deleteStaleInNamespace('canon', keepCanonIds);
      }
      log(`[ingest] Reindex complete: reindexed=${allDocs.length}, dim=${dim}, pruned=${pruned}`);
      return { inserted: 0, updated: 0, skipped: 0, reindexed: allDocs.length, pruned, dim };
    }

    if (incoming.length === 0) {
      throw new Error(`no_input_jsonl_found_in: ${cleanDir}`);
    }

    // 3. Incremental mode: only embed new or changed documents (or docs missing vectors).
    const existingMap = store.getExistingHashMap();
    const toEmbed = [];
    let skipped = 0;
    for (const rawDoc of incoming) {
      const doc = {
        ...rawDoc,
        namespace: rawDoc.namespace ?? 'canon',
        doc_type: rawDoc.doc_type ?? 'canon',
      };
      const hash = computeContentHash(doc);
      doc.content_hash = hash;
      const prev = existingMap.get(doc.id);
      if (prev && prev.contentHash === hash && store.hasVector(prev.rowid)) {
        skipped += 1;
      } else {
        toEmbed.push({ doc, isUpdate: Boolean(prev) });
      }
    }

    let inserted = 0;
    let updated = 0;
    let dim = store.getIndexInfo().embeddingDim;

    if (toEmbed.length > 0) {
      log(
        `[ingest] Embedding ${toEmbed.length} changed/new docs (skipped=${skipped}) via model=${embedClient.model} (${embedClient.baseUrl})...`,
      );
      const vectors = await embedClient.embedBatch(toEmbed.map((item) => item.doc.content));
      dim = vectors[0].length;
      store.ensureModelCompatible({ model: embedClient.model, dim, baseUrlHint: embedClient.baseUrl });
      for (let i = 0; i < toEmbed.length; i += 1) {
        store.upsertDocument(toEmbed[i].doc, vectors[i]);
        if (toEmbed[i].isUpdate) updated += 1;
        else inserted += 1;
      }
    } else {
      log(`[ingest] Up-to-date: all ${skipped} documents unchanged, 0 embedding requests needed.`);
    }

    let pruned = 0;
    if (prune) {
      const keepCanonIds = new Set(incoming.filter((d) => (d.namespace ?? 'canon') === 'canon').map((d) => d.id));
      pruned = store.deleteStaleInNamespace('canon', keepCanonIds);
    }

    const info = store.getIndexInfo();
    log(
      `[ingest] Done: inserted=${inserted}, updated=${updated}, skipped=${skipped}, pruned=${pruned}, totalDocs=${info.documentCount}, model=${info.embeddingModel}(${info.embeddingDim}d)`,
    );
    return { inserted, updated, skipped, reindexed: 0, pruned, dim };
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const reindex = args.includes('--reindex');
  const prune = args.includes('--prune');
  const sourceIdx = args.indexOf('--source');
  const source = sourceIdx !== -1 && args[sourceIdx + 1] ? args[sourceIdx + 1] : 'auto';
  const mcpUrlIdx = args.indexOf('--mcp-url');
  const mcpUrl = mcpUrlIdx !== -1 && args[mcpUrlIdx + 1] ? args[mcpUrlIdx + 1] : undefined;
  const mcpTokenIdx = args.indexOf('--mcp-token');
  const mcpToken = mcpTokenIdx !== -1 && args[mcpTokenIdx + 1] ? args[mcpTokenIdx + 1] : undefined;
  const backendIdx = args.indexOf('--backend');
  const dbBackend = backendIdx !== -1 && args[backendIdx + 1] ? args[backendIdx + 1] : undefined;
  const dbUrlIdx = args.indexOf('--database-url');
  const databaseUrl = dbUrlIdx !== -1 && args[dbUrlIdx + 1] ? args[dbUrlIdx + 1] : undefined;
  const dbPathIdx = args.indexOf('--db');
  const dbPath = dbPathIdx !== -1 && args[dbPathIdx + 1] ? resolve(args[dbPathIdx + 1]) : undefined;
  await runIngest({ reindex, prune, source, mcpUrl, mcpToken, dbBackend, databaseUrl, dbPath });
}
