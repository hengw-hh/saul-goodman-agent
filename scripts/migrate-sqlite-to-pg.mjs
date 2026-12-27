#!/usr/bin/env node
// Idempotent SQLite -> PostgreSQL (+ pgvector) migration tool for Saul Goodman Agent.
// Migrates approvals, telemetry spans, and RAG documents + 1024-dim vectors with ON CONFLICT DO NOTHING.
// Usage:
//   node scripts/migrate-sqlite-to-pg.mjs [--dry-run] [--database-url <url>]
//     [--approvals-db <path>] [--telemetry-db <path>] [--rag-db <path>] [--json]

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DEFAULT_ENV_FILE = join(REPO_ROOT, 'infra', '.env');
const DEFAULT_APPROVALS_DB = join(REPO_ROOT, '.local', 'approvals', 'saul-approvals.sqlite');
const DEFAULT_TELEMETRY_DB = join(REPO_ROOT, '.local', 'telemetry', 'saul-telemetry.sqlite');
const DEFAULT_RAG_DB = join(REPO_ROOT, '.local', 'rag', 'saul-rag.sqlite');

function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/u)) {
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
  return out;
}

function loadMergedEnv(env, envFile) {
  let fileEnv = {};
  if (envFile && existsSync(envFile)) {
    try {
      fileEnv = parseEnvFile(readFileSync(envFile, 'utf8'));
    } catch {
      fileEnv = {};
    }
  }
  return { ...fileEnv, ...env };
}

function hasSqliteTable(db, name) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function blobToFloat32Array(blob) {
  const view = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return new Float32Array(copy.buffer);
}

let cachedRuntime;
async function loadPgRuntime() {
  if (!cachedRuntime) {
    const modUrl = pathToFileURL(join(REPO_ROOT, 'plugins', 'saul', 'dist', 'approvals-runtime.js')).href;
    cachedRuntime = await import(modUrl);
  }
  return cachedRuntime;
}

export async function migrateSqliteToPg(options = {}) {
  const runtime = options.runtime ?? (await loadPgRuntime());
  const dryRun = Boolean(options.dryRun);
  const log = typeof options.log === 'function' ? options.log : () => {};
  const envFile = options.envFile === undefined ? DEFAULT_ENV_FILE : options.envFile;
  const mergedEnv = loadMergedEnv(options.env ?? process.env, envFile);

  const approvalsDbPath = options.approvalsDbPath ?? mergedEnv.SAUL_APPROVAL_DB_PATH ?? DEFAULT_APPROVALS_DB;
  const telemetryDbPath = options.telemetryDbPath ?? mergedEnv.SAUL_TELEMETRY_DB_PATH ?? DEFAULT_TELEMETRY_DB;
  const ragDbPath = options.ragDbPath ?? mergedEnv.SAUL_RAG_DB_PATH ?? DEFAULT_RAG_DB;

  let pool = options.pool ?? null;
  let ownsPool = false;
  let redactedUrl = 'injected-pool';

  if (!pool && !dryRun) {
    const databaseUrl = runtime.resolveDatabaseUrl(options.databaseUrl, mergedEnv, { defaultHost: '127.0.0.1' });
    if (!databaseUrl) {
      throw new Error(
        'pg_database_url_unavailable: set SAUL_DATABASE_URL or SAUL_POSTGRES_PASSWORD (in env or infra/.env) with a local/private PostgreSQL host.',
      );
    }
    redactedUrl = runtime.redactDatabaseUrl(databaseUrl);
    pool = runtime.createPgPool(databaseUrl, { max: 4 });
    ownsPool = true;
  } else if (options.databaseUrl) {
    redactedUrl = runtime.redactDatabaseUrl(options.databaseUrl);
  }

  const report = {
    ok: true,
    dryRun,
    target: redactedUrl,
    approvals: { present: false, source: 0, inserted: 0, skipped: 0, pgTotal: null },
    telemetry: { present: false, source: 0, inserted: 0, skipped: 0, pgTotal: null },
    rag: {
      present: false,
      metaKeys: 0,
      documentsSource: 0,
      documentsInserted: 0,
      documentsSkipped: 0,
      vectorsSource: 0,
      vectorsInserted: 0,
      pgDocumentsTotal: null,
      pgVectorsTotal: null,
    },
  };

  try {
    // 1. Approvals
    if (approvalsDbPath && existsSync(approvalsDbPath)) {
      const db = new DatabaseSync(approvalsDbPath, { open: true, readOnly: true });
      try {
        if (hasSqliteTable(db, 'saul_approvals')) {
          report.approvals.present = true;
          const rows = db.prepare('SELECT * FROM saul_approvals ORDER BY created_at ASC').all();
          report.approvals.source = rows.length;
          if (!dryRun && pool) {
            await runtime.initPgApprovalSchema(pool);
            for (const r of rows) {
              const res = await pool.query(
                `INSERT INTO saul_approvals (
                  id, status, session_key_hash, chat_kind, owner_required, taint_source,
                  scope, action, workspace_dir, relative_path, payload_json, payload_hash,
                  preview, created_at, expires_at, decided_at, decided_by_hash,
                  decision_channel, resumed_at, result_summary
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
                ON CONFLICT (id) DO NOTHING`,
                [
                  String(r.id),
                  String(r.status),
                  String(r.session_key_hash),
                  String(r.chat_kind),
                  Number(r.owner_required ?? 1),
                  String(r.taint_source),
                  String(r.scope),
                  String(r.action),
                  String(r.workspace_dir),
                  r.relative_path ?? null,
                  String(r.payload_json),
                  String(r.payload_hash),
                  String(r.preview),
                  Number(r.created_at),
                  Number(r.expires_at),
                  r.decided_at == null ? null : Number(r.decided_at),
                  r.decided_by_hash ?? null,
                  r.decision_channel ?? null,
                  r.resumed_at == null ? null : Number(r.resumed_at),
                  r.result_summary ?? null,
                ],
              );
              const changed = Number(res.rowCount ?? 0);
              if (changed > 0) report.approvals.inserted += changed;
              else report.approvals.skipped += 1;
            }
            const cnt = await pool.query('SELECT COUNT(*) AS n FROM saul_approvals');
            report.approvals.pgTotal = Number(cnt.rows[0]?.n ?? 0);
          }
        }
      } finally {
        db.close();
      }
    }
    log(
      `[migrate] approvals: present=${report.approvals.present} source=${report.approvals.source} inserted=${report.approvals.inserted} skipped=${report.approvals.skipped}`,
    );

    // 2. Telemetry spans
    if (telemetryDbPath && existsSync(telemetryDbPath)) {
      const db = new DatabaseSync(telemetryDbPath, { open: true, readOnly: true });
      try {
        if (hasSqliteTable(db, 'telemetry_spans')) {
          report.telemetry.present = true;
          const rows = db
            .prepare(
              `SELECT trace_id, span_id, parent_span_id, kind, name, status, start_time_ms, duration_ms, session_hash, attributes_json
               FROM telemetry_spans ORDER BY id ASC`,
            )
            .all();
          report.telemetry.source = rows.length;
          if (!dryRun && pool) {
            await runtime.initPgTelemetrySchema(pool);
            const store = new runtime.PgTelemetryStore({ pool });
            const batchSize = 100;
            for (let i = 0; i < rows.length; i += batchSize) {
              const slice = rows.slice(i, i + batchSize).map((r) => ({
                traceId: String(r.trace_id),
                spanId: String(r.span_id),
                parentSpanId: r.parent_span_id ?? null,
                kind: String(r.kind),
                name: String(r.name),
                status: String(r.status),
                startTimeMs: Number(r.start_time_ms),
                durationMs: Number(r.duration_ms),
                sessionHash: r.session_hash ?? null,
                attributesJson: String(r.attributes_json ?? '{}'),
              }));
              const inserted = await store.insertBatch(slice);
              report.telemetry.inserted += inserted;
              report.telemetry.skipped += Math.max(0, slice.length - inserted);
            }
            report.telemetry.pgTotal = await store.countAll();
          }
        }
      } finally {
        db.close();
      }
    }
    log(
      `[migrate] telemetry: present=${report.telemetry.present} source=${report.telemetry.source} inserted=${report.telemetry.inserted} skipped=${report.telemetry.skipped}`,
    );

    // 3. RAG documents + pgvector embeddings
    if (ragDbPath && existsSync(ragDbPath)) {
      const db = new DatabaseSync(ragDbPath, { open: true, readOnly: true });
      try {
        if (hasSqliteTable(db, 'documents')) {
          report.rag.present = true;
          const metaRows = hasSqliteTable(db, 'index_meta')
            ? db.prepare('SELECT key, value FROM index_meta').all()
            : [];
          report.rag.metaKeys = metaRows.length;

          const hasVecTable = hasSqliteTable(db, 'document_vectors');
          const docRows = hasVecTable
            ? db
                .prepare(
                  `SELECT d.rowid, d.id, d.namespace, d.doc_type, d.title, d.content, d.metadata_json, d.content_hash, d.created_at, d.updated_at, v.embedding
                   FROM documents d
                   LEFT JOIN document_vectors v ON v.doc_rowid = d.rowid
                   ORDER BY d.rowid ASC`,
                )
                .all()
            : db
                .prepare(
                  `SELECT rowid, id, namespace, doc_type, title, content, metadata_json, content_hash, created_at, updated_at, NULL AS embedding
                   FROM documents ORDER BY rowid ASC`,
                )
                .all();

          report.rag.documentsSource = docRows.length;
          report.rag.vectorsSource = docRows.filter((r) => r.embedding != null).length;

          if (!dryRun && pool) {
            await runtime.initPgRagSchema(pool);
            for (const m of metaRows) {
              await pool.query(
                `INSERT INTO rag_index_meta (key, value) VALUES ($1, $2)
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
                [String(m.key), String(m.value)],
              );
            }

            for (const r of docRows) {
              const fields = runtime.buildWeightedLexicalFields
                ? runtime.buildWeightedLexicalFields(String(r.title), String(r.content))
                : {
                    searchTokens: runtime.buildSearchTokensText(String(r.title), String(r.content)),
                    titleTokens: '',
                    contentTokens: '',
                  };
              const ins = await pool.query(
                `INSERT INTO rag_documents (
                  id, namespace, doc_type, title, content, metadata_json, content_hash,
                  search_tokens, title_tokens, content_tokens, created_at, updated_at
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                ON CONFLICT (id) DO NOTHING
                RETURNING rowid`,
                [
                  String(r.id),
                  String(r.namespace),
                  String(r.doc_type),
                  String(r.title),
                  String(r.content),
                  String(r.metadata_json ?? '{}'),
                  String(r.content_hash),
                  fields.searchTokens,
                  fields.titleTokens,
                  fields.contentTokens,
                  Number(r.created_at),
                  Number(r.updated_at),
                ],
              );

              let pgRowid;
              if (ins.rows[0]) {
                pgRowid = Number(ins.rows[0].rowid);
                report.rag.documentsInserted += 1;
              } else {
                report.rag.documentsSkipped += 1;
                const found = await pool.query('SELECT rowid FROM rag_documents WHERE id = $1', [String(r.id)]);
                pgRowid = found.rows[0] ? Number(found.rows[0].rowid) : undefined;
                if (pgRowid !== undefined && fields.contentTokens) {
                  await pool.query(
                    `UPDATE rag_documents
                     SET title_tokens = $1, content_tokens = $2, search_tokens = $3
                     WHERE rowid = $4 AND (title_tokens = '' OR content_tokens = '')`,
                    [fields.titleTokens, fields.contentTokens, fields.searchTokens, pgRowid],
                  ).catch(() => {});
                }
              }

              if (pgRowid !== undefined && r.embedding != null) {
                const vec = blobToFloat32Array(r.embedding);
                const literal = runtime.formatPgVector(vec);
                const vecRes = await pool.query(
                  `INSERT INTO rag_document_vectors (doc_rowid, embedding)
                   VALUES ($1, $2::vector)
                   ON CONFLICT (doc_rowid) DO NOTHING`,
                  [pgRowid, literal],
                );
                report.rag.vectorsInserted += Number(vecRes.rowCount ?? 0);
              }
            }

            const docCnt = await pool.query('SELECT COUNT(*) AS n FROM rag_documents');
            const vecCnt = await pool.query('SELECT COUNT(*) AS n FROM rag_document_vectors');
            report.rag.pgDocumentsTotal = Number(docCnt.rows[0]?.n ?? 0);
            report.rag.pgVectorsTotal = Number(vecCnt.rows[0]?.n ?? 0);
          }
        }
      } finally {
        db.close();
      }
    }
    log(
      `[migrate] rag: present=${report.rag.present} docs=${report.rag.documentsSource} (inserted=${report.rag.documentsInserted}) vectors=${report.rag.vectorsSource} (inserted=${report.rag.vectorsInserted})`,
    );

    return report;
  } finally {
    if (ownsPool && pool?.end) {
      await pool.end().catch(() => {});
    }
  }
}

export function parseMigrateArgs(argv) {
  const out = { dryRun: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--database-url' && argv[i + 1]) out.databaseUrl = argv[++i];
    else if (arg === '--approvals-db' && argv[i + 1]) out.approvalsDbPath = resolve(argv[++i]);
    else if (arg === '--telemetry-db' && argv[i + 1]) out.telemetryDbPath = resolve(argv[++i]);
    else if (arg === '--rag-db' && argv[i + 1]) out.ragDbPath = resolve(argv[++i]);
    else if (arg === '--env-file' && argv[i + 1]) out.envFile = resolve(argv[++i]);
    else throw new Error(`unknown_argument: ${arg}`);
  }
  return out;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  try {
    const args = parseMigrateArgs(process.argv.slice(2));
    if (args.help) {
      console.log(
        'Usage: node scripts/migrate-sqlite-to-pg.mjs [--dry-run] [--database-url <url>] [--approvals-db <path>] [--telemetry-db <path>] [--rag-db <path>] [--env-file <path>] [--json]',
      );
      process.exit(0);
    }
    const result = await migrateSqliteToPg({
      ...args,
      log: args.json ? () => {} : console.log,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`MIGRATE_SQLITE_TO_PG=${result.dryRun ? 'dry_run_ok' : 'ok'}`);
    }
  } catch (err) {
    console.error(`MIGRATE_SQLITE_TO_PG_FAILED=${err?.message ?? err}`);
    process.exit(1);
  }
}
