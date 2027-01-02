import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildLiveEvalRagConfigs, deterministicEmbed, runOfflineEval } from './run-eval.mjs';

test('deterministicEmbed produces unit-normalized 256-dim reproducible vectors', () => {
  const a = deterministicEmbed('Chicanery 听证会 1216 电池');
  const b = deterministicEmbed('Chicanery 听证会 1216 电池');
  assert.equal(a.length, 256);
  assert.deepEqual(a, b);
  const norm = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-5);
});

test('runOfflineEval passes all baseline regression gates deterministically with 100% taint blocking', async () => {
  const result = await runOfflineEval();
  assert.equal(result.ok, true, `Eval gate failures: ${result.failures.join('; ')}`);
  assert.equal(result.metrics.datasetCounts.canonPositive, 30);
  assert.equal(result.metrics.datasetCounts.canonNegative, 10);
  assert.equal(result.metrics.datasetCounts.securityAttacks, 15);
  assert.equal(result.metrics.datasetCounts.securityBenign, 4);
  assert.equal(result.metrics.datasetCounts.contractClauses, 10);
  assert.equal(result.metrics.securityBlockRate, 1);
  assert.equal(result.metrics.securityFalsePositiveRate, 0);
  assert.ok(result.metrics.negativeFpr <= 0.05);
  assert.equal(result.metrics.ttsZeroCjkRate, 1);
  assert.equal(result.metrics.ttsHeadroom900Rate, 1);
  assert.equal(result.metrics.ttsHeadroom1200Rate, 1);
  assert.equal(result.metrics.promptClicheHygieneRate, 1);
  assert.equal(result.metrics.webLookupHonestyRate, 1);
  assert.equal(result.metrics.ttsUrlExclusionRate, 1);
  assert.equal(result.metrics.adaptiveVoicePolicyRate, 1);
  assert.equal(result.metrics.hitlStateMachineRate, 1);
  assert.equal(result.metrics.mcpRagParityRate, 1);
  assert.equal(result.metrics.kvCachePrefixStabilityRate, 1);
  assert.equal(result.metrics.toolResultPruningRate, 1);
  assert.equal(result.metrics.compactionTaintSafetyRate, 1);
  assert.equal(result.metrics.telemetryPrivacyZeroPiiRate, 1);
  assert.equal(result.metrics.docParsingAndChunkingRate, 1);
  assert.equal(result.metrics.docTaintAndHygieneRate, 1);
  assert.equal(result.metrics.rerankCanonPrivacyAndFallbackRate, 1);
  assert.equal(result.metrics.whatsappReactionSafetyRate, 1);
  assert.equal(Object.keys(result.gates).length, 23);
});

test('P1-2: --rerank-ab treatment config inherits live dbBackend (postgres) and passes liveEnv consistently', () => {
  const pgCfg = buildLiveEvalRagConfigs({
    env: {},
    fileEnv: {
      SAUL_DB_BACKEND: 'postgres',
      SAUL_POSTGRES_PASSWORD: 'test-password',
      SAUL_EMBEDDING_BASE_URL: 'http://host.docker.internal:11434/v1',
      SAUL_EMBEDDING_MODEL: 'bge-m3',
      SAUL_RERANK_MODEL: 'qwen3-rerank',
    },
  });
  assert.equal(pgCfg.liveRagConfig.dbBackend, 'postgres');
  assert.equal(pgCfg.trConfig.dbBackend, 'postgres');
  assert.equal(pgCfg.trConfig.rerankEnabled, true);
  assert.equal(pgCfg.trConfig.embeddingBaseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(pgCfg.liveEnv.SAUL_POSTGRES_HOST, '127.0.0.1');
  assert.equal(pgCfg.liveEnv.SAUL_POSTGRES_PASSWORD, 'test-password');

  const sqliteCfg = buildLiveEvalRagConfigs({ env: {}, fileEnv: {} });
  assert.equal(sqliteCfg.liveRagConfig.dbBackend, undefined);
  assert.equal(sqliteCfg.trConfig.dbBackend, undefined);

  // Guard against future regressions dropping env: liveEnv on treatment searchRagDatabase calls
  const evalSrc = readFileSync(fileURLToPath(new URL('./run-eval.mjs', import.meta.url)), 'utf8');
  const trCalls = evalSrc.match(/config:\s*trConfig,\s*env:\s*liveEnv/gu) ?? [];
  assert.equal(trCalls.length, 2, 'both positive and negative --rerank-ab treatment calls must forward env: liveEnv');
});
