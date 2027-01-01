import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { init, makeOpenClawConfig, parseArgs } from './init-saul.mjs';
import { DEFAULT_GROUP_MENTION_PATTERNS } from './setup-whatsapp.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('makeOpenClawConfig enables only saul plugin, minimal tools, and local Control UI', () => {
  const cfg = makeOpenClawConfig('saul-chat');
  assert.deepEqual(cfg.session, { dmScope: 'per-channel-peer' });
  assert.equal(cfg.agents.defaults.model.primary, 'nine_router/saul-chat');
  assert.deepEqual(cfg.agents.defaults.heartbeat, { every: '0m' });
  assert.deepEqual(cfg.agents.defaults.compaction, {
    enabled: true,
    mode: 'safeguard',
    keepRecentTokens: 10000,
    recentTurnsPreserve: 4,
    identifierPolicy: 'strict',
    qualityGuard: {
      enabled: true,
      maxRetries: 1,
    },
    timeoutSeconds: 60,
    memoryFlush: {
      enabled: false,
    },
    notifyUser: false,
  });
  assert.equal(cfg.models.providers.nine_router.models.find((m) => m.id === 'saul-chat')?.contextWindow, 32000);
  assert.equal(cfg.models.providers.nine_router.apiKey.id, 'SAUL_9ROUTER_API_KEY');
  assert.equal(cfg.tools.profile, 'minimal');
  assert.deepEqual(cfg.tools.alsoAllow, [
    'saul_remember',
    'saul_recall',
    'saul_web_lookup',
    'saul_daily_briefing',
    'saul_parse_document',
    'saul_react',
  ]);
  assert.deepEqual(cfg.tools.deny, ['tts', 'message']);
  assert.equal(cfg.tools.media.audio.enabled, true);
  assert.equal(cfg.tools.media.audio.maxBytes, 6291456);
  assert.equal(cfg.tools.media.models[0].model, 'saul-asr');
  assert.equal(cfg.tools.media.models[1].provider, 'nine_router');
  assert.equal(cfg.tools.media.models[1].model, 'saul-vision');
  assert.deepEqual(cfg.tools.media.models[1].capabilities, ['image']);
  assert.equal(cfg.tools.media.image.enabled, true);
  assert.equal(cfg.tools.media.image.maxChars, 1200);
  assert.equal(cfg.tools.media.image.attachments.mode, 'all');
  assert.equal(cfg.tools.media.image.attachments.maxAttachments, 2);
  assert.deepEqual(
    cfg.models.providers.nine_router.models.find((m) => m.id === 'saul-vision')?.input,
    ['text', 'image'],
  );
  assert.equal(cfg.tts.auto, 'off');
  assert.equal(cfg.tts.providers.openai.model, 'saul-tts');
  assert.equal(cfg.tts.providers.openai.voice, 'saul-v1');
  assert.deepEqual(cfg.plugins.allow, ['saul']);
  assert.deepEqual(cfg.plugins.slots, { memory: 'none' });
  assert.equal(cfg.plugins.entries.saul.config.ragTopK, 2);
  assert.equal(cfg.plugins.entries.saul.config.ragMinScore, 0.46);
  assert.equal(cfg.plugins.entries.saul.config.ragMinVectorScore, 0.47);
  assert.equal(cfg.plugins.entries.saul.config.voiceEnabled, true);
  assert.equal(cfg.plugins.entries.saul.config.whatsappVoicePolicy, 'adaptive');
  assert.equal(cfg.plugins.entries.saul.config.whatsappThinkingReactionEnabled, true);
  assert.equal(cfg.plugins.entries.saul.config.whatsappThinkingReactionEmoji, '🤔');
  assert.equal(cfg.plugins.entries.saul.config.whatsappReactionsEnabled, true);
  assert.equal(cfg.plugins.entries.saul.config.whatsappPassiveGroupReactionEnabled, false);
  assert.deepEqual(cfg.gateway.controlUi.allowedOrigins, [
    'http://127.0.0.1:18799',
    'http://localhost:18799',
  ]);
  assert.equal(cfg.gateway.http.endpoints.chatCompletions.enabled, true);
  assert.equal(cfg.channels, undefined);
  assert.throws(() => parseArgs(['--model', 'bad model']), /invalid_9router_model_id/);

  const waCfg = makeOpenClawConfig('saul-chat', {
    whatsappEnabled: true,
    whatsappAllowFrom: ['+15055034455', 'invalid-phone'],
  });
  assert.deepEqual(waCfg.plugins.allow, ['saul', 'whatsapp']);
  assert.equal(waCfg.channels.whatsapp.enabled, true);
  assert.equal(waCfg.channels.whatsapp.dmPolicy, 'allowlist');
  assert.equal(waCfg.channels.whatsapp.groupPolicy, 'open');
  assert.equal(waCfg.channels.whatsapp.historyLimit, 50);
  assert.equal(waCfg.channels.whatsapp.groups['*'].requireMention, true);
  assert.equal(waCfg.messages.ackReactionScope, 'off');
  assert.deepEqual(waCfg.messages.groupChat.mentionPatterns, [...DEFAULT_GROUP_MENTION_PATTERNS]);
  assert.equal(waCfg.messages.groupChat.historyLimit, 50);
  assert.equal(waCfg.channels.whatsapp.selfChatMode, false);
  assert.deepEqual(waCfg.channels.whatsapp.allowFrom, ['+15055034455']);

  const waDisabledGroup = makeOpenClawConfig('saul-chat', {
    whatsappEnabled: true,
    whatsappAllowFrom: ['+15055034455'],
    whatsappGroupPolicy: 'disabled',
    whatsappVoicePolicy: 'on_demand',
  });
  assert.equal(waDisabledGroup.channels.whatsapp.groupPolicy, 'disabled');
  assert.equal(waDisabledGroup.plugins.entries.saul.config.whatsappVoicePolicy, 'on_demand');
});

test('init seeds Saul workspace, generates distinct secrets, and refuses to overwrite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'saul-init-'));
  try {
    await cp(join(REPO_ROOT, 'workspace-seed'), join(root, 'workspace-seed'), { recursive: true });
    let count = 0;
    const result = await init('saul-chat', { root, randomFn: () => `secret-${++count}` });

    const env = await readFile(result.env, 'utf8');
    assert.match(env, /NINE_ROUTER_PORT=20138/);
    assert.match(env, /OPENCLAW_PORT=18799/);
    assert.match(env, /NINE_ROUTER_INITIAL_PASSWORD=secret-1/);
    assert.match(env, /OPENCLAW_GATEWAY_TOKEN=secret-5/);
    assert.match(env, /SAUL_9ROUTER_API_KEY=\n/);
    assert.match(env, /SAUL_EMBEDDING_MODEL=bge-m3/);
    assert.match(env, /SAUL_ASR_BRIDGE_KEY=secret-6/);
    assert.match(env, /SAUL_TTS_BRIDGE_KEY=secret-7/);
    assert.match(env, /SAUL_RERANK_BRIDGE_ENABLED=0/);
    assert.match(env, /SAUL_RERANK_BRIDGE_PORT=20131/);
    assert.match(env, /SAUL_RERANK_BRIDGE_KEY=secret-8/);
    assert.match(env, /SAUL_RERANK_ENABLED=0/);
    assert.match(env, /SAUL_RERANK_MODEL=qwen3-rerank/);
    assert.match(env, /SAUL_TTS_FISH_VOICE_ID=\n/);
    assert.match(env, /SAUL_WHATSAPP_VOICE_POLICY=adaptive/);
    assert.match(env, /SAUL_WHATSAPP_THINKING_REACTION=🤔/);
    assert.match(env, /SAUL_WHATSAPP_REACTIONS_ENABLED=1/);
    assert.match(env, /SAUL_WHATSAPP_PASSIVE_GROUP_REACTION=0/);
    assert.match(env, /SAUL_VISION_MODEL=qwen3-vl-plus/);
    assert.match(env, /SAUL_DB_BACKEND=postgres/);
    assert.match(env, /SAUL_POSTGRES_PORT=54329/);
    assert.match(env, /SAUL_POSTGRES_USER=saul/);
    assert.match(env, /SAUL_POSTGRES_DB=saul/);
    assert.match(env, /SAUL_POSTGRES_PASSWORD=secret-9/);

    const soul = await readFile(join(result.workspace, 'SOUL.md'), 'utf8');
    assert.match(soul, /Saul Goodman/);
    const identity = await readFile(join(result.workspace, 'IDENTITY.md'), 'utf8');
    assert.match(identity, /Jimmy McGill/);

    await assert.rejects(() => init('other-model', { root }), /existing_saul_file_refusing_overwrite/);
    assert.equal(await readFile(result.env, 'utf8'), env);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
