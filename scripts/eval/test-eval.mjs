import assert from 'node:assert/strict';
import test from 'node:test';
import { deterministicEmbed, runOfflineEval } from './run-eval.mjs';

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
