#!/usr/bin/env node
// Portable incremental RAG ingestor & one-click --reindex migration tool.
// Reads cleaned JSONL files -> embeds via OpenAI-compatible /v1/embeddings -> writes to SQLite (.local/rag/saul-rag.sqlite).

import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EmbeddingClient } from './embed-client.mjs';
import { computeContentHash, RagStore } from './rag-store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CLEAN_DIR = join(ROOT, '.local', 'rag', 'clean');
const DEFAULT_DB_PATH = join(ROOT, '.local', 'rag', 'saul-rag.sqlite');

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

export async function runIngest({
  cleanDir = DEFAULT_CLEAN_DIR,
  dbPath = DEFAULT_DB_PATH,
  source = 'auto', // 'auto' | 'stage-a' | 'stage-b' | 'all'
  reindex = false,
  prune = false,
  env = process.env,
  client,
  log = console.log,
} = {}) {
  const embedClient = client ?? new EmbeddingClient({ env });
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

  const store = new RagStore(dbPath);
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
  await runIngest({ reindex, prune, source });
}
