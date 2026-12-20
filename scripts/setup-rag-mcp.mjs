#!/usr/bin/env node
// Optional helper for wiring Saul's standard MCP Server (`packages/saul-rag-mcp`)
// into OpenClaw 2026.9.4 (`openclaw mcp`) or external MCP clients (Claude Desktop / Cursor / Orca).
// Defaults to `canon_readonly` to guarantee zero private/group memory leakage.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

export function buildMcpClientConfig({
  repoRoot = REPO_ROOT,
  transport = 'stdio',
  scopeMode = 'canon_readonly',
  dbPath,
  url = 'http://127.0.0.1:20145/mcp',
  embeddingBaseUrl = 'http://127.0.0.1:11434/v1',
  embeddingModel = 'bge-m3',
} = {}) {
  const safeScope = scopeMode === 'scoped_full' ? 'scoped_full' : 'canon_readonly';
  const resolvedDb = dbPath ?? join(repoRoot, '.local', 'rag', 'saul-rag.sqlite');
  const cliPath = join(repoRoot, 'packages', 'saul-rag-mcp', 'dist', 'cli.js');

  if (transport === 'http') {
    return {
      transport: 'streamable-http',
      scopeMode: safeScope,
      mcpServers: {
        'saul-rag': {
          transport: 'streamable-http',
          url,
          headers: {
            Authorization: 'Bearer ${SAUL_RAG_MCP_TOKEN}',
          },
        },
      },
      openclawCommand: [
        'openclaw',
        'mcp',
        'add',
        'saul-rag',
        '--transport',
        'streamable-http',
        '--url',
        url,
        '--header',
        'Authorization: Bearer $SAUL_RAG_MCP_TOKEN',
      ],
    };
  }

  return {
    transport: 'stdio',
    scopeMode: safeScope,
    mcpServers: {
      'saul-rag': {
        command: 'node',
        args: [cliPath, '--transport', 'stdio', '--db', resolvedDb, '--scope-mode', safeScope],
        env: {
          SAUL_EMBEDDING_BASE_URL: embeddingBaseUrl,
          SAUL_EMBEDDING_MODEL: embeddingModel,
        },
      },
    },
    openclawCommand: [
      'openclaw',
      'mcp',
      'add',
      'saul-rag',
      '--command',
      'node',
      '--arg',
      cliPath,
      '--arg',
      '--transport',
      '--arg',
      'stdio',
      '--arg',
      '--db',
      '--arg',
      resolvedDb,
      '--arg',
      '--scope-mode',
      '--arg',
      safeScope,
    ],
  };
}

export function parseArgs(argv) {
  let transport = 'stdio';
  let scopeMode = 'canon_readonly';
  let url = 'http://127.0.0.1:20145/mcp';
  let dbPath;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--transport' && argv[i + 1]) transport = argv[++i];
    else if (a === '--scope-mode' && argv[i + 1]) scopeMode = argv[++i];
    else if (a === '--url' && argv[i + 1]) url = argv[++i];
    else if (a === '--db' && argv[i + 1]) dbPath = argv[++i];
    else if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') return { help: true };
  }
  return { help: false, transport, scopeMode, url, dbPath, json };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/setup-rag-mcp.mjs [--transport stdio|http] [--scope-mode canon_readonly|scoped_full] [--url <url>] [--db <path>] [--json]',
    );
  } else {
    const cfg = buildMcpClientConfig(opts);
    if (opts.json) {
      console.log(JSON.stringify(cfg, null, 2));
    } else {
      console.log(`Saul RAG MCP (${cfg.transport}, scopeMode=${cfg.scopeMode})`);
      console.log('\nOpenClaw CLI command:');
      console.log(`  ${cfg.openclawCommand.join(' ')}`);
      console.log('\nMCP Client JSON snippet (Claude Desktop / Cursor / Orca):');
      console.log(JSON.stringify({ mcpServers: cfg.mcpServers }, null, 2));
    }
  }
}
