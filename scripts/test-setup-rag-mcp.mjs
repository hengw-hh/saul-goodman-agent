import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMcpClientConfig } from './setup-rag-mcp.mjs';

test('buildMcpClientConfig defaults to stdio canon_readonly without hardcoded secrets', () => {
  const cfg = buildMcpClientConfig({ repoRoot: '/repo' });
  assert.equal(cfg.transport, 'stdio');
  assert.equal(cfg.scopeMode, 'canon_readonly');
  assert.equal(cfg.mcpServers['saul-rag'].command, 'node');
  assert.ok(cfg.mcpServers['saul-rag'].args.includes('canon_readonly'));
  assert.ok(cfg.openclawCommand.includes('openclaw'));
});

test('buildMcpClientConfig generates streamable-http config with env placeholder token', () => {
  const cfg = buildMcpClientConfig({
    repoRoot: '/repo',
    transport: 'http',
    scopeMode: 'scoped_full',
    url: 'http://127.0.0.1:20145/mcp',
  });
  assert.equal(cfg.transport, 'streamable-http');
  assert.equal(cfg.scopeMode, 'scoped_full');
  assert.equal(cfg.mcpServers['saul-rag'].url, 'http://127.0.0.1:20145/mcp');
  assert.equal(cfg.mcpServers['saul-rag'].headers.Authorization, 'Bearer ${SAUL_RAG_MCP_TOKEN}');
});
