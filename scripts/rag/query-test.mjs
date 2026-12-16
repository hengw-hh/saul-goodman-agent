#!/usr/bin/env node
// Local CLI recall tester with strict similarity-threshold-first defaults.
// Usage: node scripts/rag/query-test.mjs "查克在听证会上为什么崩溃" [--top-k 2] [--min-score 0.45]

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EmbeddingClient } from './embed-client.mjs';
import { DEFAULT_SEARCH_OPTIONS, RagStore } from './rag-store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_DB_PATH = join(ROOT, '.local', 'rag', 'saul-rag.sqlite');

export function parseQueryArgs(argv) {
  const options = {
    query: '',
    topK: DEFAULT_SEARCH_OPTIONS.topK,
    minScore: DEFAULT_SEARCH_OPTIONS.minScore,
    minVectorScore: DEFAULT_SEARCH_OPTIONS.minVectorScore,
    namespaces: ['canon'],
    docTypes: undefined,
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
    } else {
      positional.push(arg);
    }
  }
  options.query = positional.join(' ').trim();
  return options;
}

export async function runQuery(options, { dbPath = DEFAULT_DB_PATH, client, env = process.env, log = console.log } = {}) {
  if (!options.query) {
    throw new Error('usage: node scripts/rag/query-test.mjs "你的查询词" [--top-k 2] [--min-score 0.45]');
  }
  const embedClient = client ?? new EmbeddingClient({ env });
  const store = new RagStore(dbPath);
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
