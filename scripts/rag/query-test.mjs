#!/usr/bin/env node
// Local CLI recall tester with strict similarity-threshold-first defaults.
// Usage: node scripts/rag/query-test.mjs "查克在听证会上为什么崩溃" [--top-k 2] [--min-score 0.45]

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EmbeddingClient } from './embed-client.mjs';
import { DEFAULT_SEARCH_OPTIONS, RagStore } from './rag-store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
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

async function resolveQueryPgStore({ pgStore, dbBackend, databaseUrl, explicitDbPath, env, envFile }) {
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

export function parseQueryArgs(argv) {
  const options = {
    query: '',
    topK: DEFAULT_SEARCH_OPTIONS.topK,
    minScore: DEFAULT_SEARCH_OPTIONS.minScore,
    minVectorScore: DEFAULT_SEARCH_OPTIONS.minVectorScore,
    namespaces: ['canon'],
    docTypes: undefined,
    dbBackend: undefined,
    databaseUrl: undefined,
    dbPath: undefined,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--top-k' && argv[i + 1]) {
      options.topK = Number(argv[++i]);
    } else if (arg === '--min-score' && argv[i + 1]) {
      options.minScore = Number(argv[++i]);
    } else if (arg === '--min-vec' && argv[i + 1]) {
      options.minVectorScore = Number(argv[++i]);
    } else if (arg === '--namespace' && argv[i + 1]) {
      options.namespaces = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--doc-type' && argv[i + 1]) {
      options.docTypes = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--backend' && argv[i + 1]) {
      options.dbBackend = argv[++i];
    } else if (arg === '--database-url' && argv[i + 1]) {
      options.databaseUrl = argv[++i];
    } else if (arg === '--db' && argv[i + 1]) {
      options.dbPath = resolve(argv[++i]);
    } else {
      positional.push(arg);
    }
  }
  options.query = positional.join(' ').trim();
  return options;
}

export async function runQuery(
  options,
  { dbPath, dbBackend, databaseUrl, pgStore, envFile = DEFAULT_ENV_FILE, client, env = process.env, log = console.log } = {},
) {
  if (!options.query) {
    throw new Error('usage: node scripts/rag/query-test.mjs "你的查询词" [--top-k 2] [--min-score 0.45]');
  }
  const embedClient = client ?? new EmbeddingClient({ env });
  const explicitDbPath = (dbPath ?? options.dbPath) !== undefined;
  const pgCtx = await resolveQueryPgStore({
    pgStore,
    dbBackend: dbBackend ?? options.dbBackend,
    databaseUrl: databaseUrl ?? options.databaseUrl,
    explicitDbPath,
    env,
    envFile,
  });

  if (pgCtx) {
    const store = pgCtx.store;
    try {
      const info = await store.getIndexInfo();
      if (info.embeddingModel && info.embeddingModel !== embedClient.model) {
        throw new Error(
          `EMBEDDING_MODEL_MISMATCH: index=${info.embeddingModel}, client=${embedClient.model}. Run pnpm rag:reindex first.`,
        );
      }
      const t0 = performance.now();
      const queryVector = await embedClient.embedOne(options.query);
      const tEmbed = performance.now() - t0;

      const t1 = performance.now();
      const hits = await store.search({
        queryText: options.query,
        queryVector,
        namespaces: options.namespaces,
        docTypes: options.docTypes,
        topK: options.topK,
        minScore: options.minScore,
        minVectorScore: options.minVectorScore,
      });
      const tSearch = performance.now() - t1;

      log(
        `[query:pg] "${options.query}" | model=${embedClient.model} | embed=${tEmbed.toFixed(0)}ms search=${tSearch.toFixed(1)}ms | topK=${options.topK} minScore=${options.minScore} -> hits=${hits.length}`,
      );
      if (hits.length === 0) {
        log('[query:pg] 未达到相似度阈值，返回 0 条（避免噪声注入）。');
        return hits;
      }
      hits.forEach((h, idx) => {
        log(
          `\n#${idx + 1} [${h.id}] score=${h.score} (vec=${h.vectorScore}, fts=${h.textScore}) ns=${h.namespace} type=${h.docType}`,
        );
        log(`Title: ${h.title}`);
        log(h.content.slice(0, 360) + (h.content.length > 360 ? ' ...' : ''));
      });
      return hits;
    } finally {
      if (pgCtx.owns) await store.close().catch(() => {});
    }
  }

  const store = new RagStore(dbPath ?? options.dbPath ?? DEFAULT_DB_PATH);
  try {
    const info = store.getIndexInfo();
    if (info.embeddingModel && info.embeddingModel !== embedClient.model) {
      throw new Error(
        `EMBEDDING_MODEL_MISMATCH: index=${info.embeddingModel}, client=${embedClient.model}. Run pnpm rag:reindex first.`,
      );
    }
    const t0 = performance.now();
    const queryVector = await embedClient.embedOne(options.query);
    const tEmbed = performance.now() - t0;

    const t1 = performance.now();
    const hits = store.search({
      queryText: options.query,
      queryVector,
      namespaces: options.namespaces,
      docTypes: options.docTypes,
      topK: options.topK,
      minScore: options.minScore,
      minVectorScore: options.minVectorScore,
    });
    const tSearch = performance.now() - t1;

    log(
      `[query] "${options.query}" | model=${embedClient.model} | embed=${tEmbed.toFixed(0)}ms search=${tSearch.toFixed(1)}ms | topK=${options.topK} minScore=${options.minScore} -> hits=${hits.length}`,
    );
    if (hits.length === 0) {
      log('[query] 未达到相似度阈值，返回 0 条（避免噪声注入）。');
      return hits;
    }
    hits.forEach((h, idx) => {
      log(
        `\n#${idx + 1} [${h.id}] score=${h.score} (vec=${h.vectorScore}, fts=${h.textScore}) ns=${h.namespace} type=${h.doc_type}`,
      );
      log(`Title: ${h.title}`);
      log(h.content.slice(0, 360) + (h.content.length > 360 ? ' ...' : ''));
    });
    return hits;
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseQueryArgs(process.argv.slice(2));
  await runQuery(opts);
}
