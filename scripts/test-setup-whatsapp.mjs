import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeE164,
  applyWhatsAppConfigToFile,
  DEFAULT_GROUP_MENTION_PATTERNS,
  main as runSetupWhatsApp,
} from './setup-whatsapp.mjs';

test('E.164 values are validated strictly', () => {
  assert.equal(normalizeE164('+8613812345678'), '+8613812345678');
  for (const x of ['8613812345678', '+01234567', '+123456', '+1234567890123456', ' +12345678']) {
    assert.throws(() => normalizeE164(x), /invalid_e164/);
  }
});

test('WhatsApp config enables strict @mention group gating, adaptive voice default, and preserves unrelated settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-setup-wa-'));
  const file = join(dir, 'openclaw.json');
  const phone = '+8613812345678';
  try {
    await writeFile(
      file,
      JSON.stringify({
        channels: { whatsapp: { custom: 'kept' } },
        plugins: { allow: ['other'], entries: { saul: { enabled: true, config: { voiceEnabled: true } } } },
      }),
    );
    const config = await applyWhatsAppConfigToFile(file, { allowFrom: [phone, phone] });
    assert.deepEqual(config.channels.whatsapp.allowFrom, [phone]);
    assert.equal(config.channels.whatsapp.dmPolicy, 'allowlist');
    assert.equal(config.channels.whatsapp.groupPolicy, 'open');
    assert.equal(config.channels.whatsapp.historyLimit, 50);
    assert.equal(config.channels.whatsapp.groups['*'].requireMention, true);
    assert.equal(config.messages.ackReactionScope, 'off');
    assert.deepEqual(config.messages.groupChat.mentionPatterns, [...DEFAULT_GROUP_MENTION_PATTERNS]);
    assert.equal(config.messages.groupChat.historyLimit, 50);
    assert.equal(config.channels.whatsapp.selfChatMode, false);
    assert.equal(config.channels.whatsapp.mediaMaxMb, 12);
    assert.equal(config.channels.whatsapp.sendReadReceipts, true);
    assert.deepEqual(config.plugins.allow, ['other', 'whatsapp']);
    assert.equal(config.plugins.entries.saul.config.whatsappVoicePolicy, 'adaptive');
    assert.equal(config.plugins.entries.saul.config.whatsappThinkingReactionEnabled, true);
    assert.equal(config.plugins.entries.saul.config.whatsappThinkingReactionEmoji, '🤔');
    assert.equal(config.plugins.entries.saul.config.whatsappReactionsEnabled, true);
    assert.equal(config.plugins.entries.saul.config.whatsappPassiveGroupReactionEnabled, false);
    assert.equal(config.channels.whatsapp.custom, 'kept');

    const initial = await readFile(file, 'utf8');
    await applyWhatsAppConfigToFile(file, { allowFrom: [phone] });
    assert.equal(await readFile(file, 'utf8'), initial);

    const overrideCfg = await applyWhatsAppConfigToFile(file, {
      groupPolicy: 'disabled',
      voicePolicy: 'on_demand',
      thinkingReaction: '⏳',
      passiveGroupReaction: 'on',
    });
    assert.equal(overrideCfg.channels.whatsapp.groupPolicy, 'disabled');
    assert.equal(overrideCfg.channels.whatsapp.groups['*'].requireMention, true);
    assert.equal(overrideCfg.plugins.entries.saul.config.whatsappVoicePolicy, 'on_demand');
    assert.equal(overrideCfg.plugins.entries.saul.config.whatsappThinkingReactionEnabled, true);
    assert.equal(overrideCfg.plugins.entries.saul.config.whatsappThinkingReactionEmoji, '⏳');
    assert.equal(overrideCfg.plugins.entries.saul.config.whatsappPassiveGroupReactionEnabled, true);

    // Re-running without reaction overrides preserves custom values
    const preserved = await applyWhatsAppConfigToFile(file, { allowFrom: [phone] });
    assert.equal(preserved.plugins.entries.saul.config.whatsappThinkingReactionEmoji, '⏳');
    assert.equal(preserved.plugins.entries.saul.config.whatsappPassiveGroupReactionEnabled, true);

    // Disabling thinking reaction keeps emoji setting untouched
    const thinkingOff = await applyWhatsAppConfigToFile(file, { thinkingReaction: 'off' });
    assert.equal(thinkingOff.plugins.entries.saul.config.whatsappThinkingReactionEnabled, false);
    assert.equal(thinkingOff.plugins.entries.saul.config.whatsappThinkingReactionEmoji, '⏳');

    // Invalid reaction CLI / programmatic arguments fail strictly
    await assert.rejects(
      () => applyWhatsAppConfigToFile(file, { thinkingReaction: 'not-an-emoji' }),
      /invalid_thinking_reaction/,
    );
    await assert.rejects(
      () => applyWhatsAppConfigToFile(file, { thinkingReaction: '🤔😂' }),
      /invalid_thinking_reaction/,
    );
    await assert.rejects(
      () => applyWhatsAppConfigToFile(file, { passiveGroupReaction: 'maybe' }),
      /invalid_passive_group_reaction/,
    );
    await assert.rejects(
      () => runSetupWhatsApp(['--config', file, '--thinking-reaction', 'bad']),
      /invalid_thinking_reaction/,
    );
    await assert.rejects(
      () => runSetupWhatsApp(['--config', file, '--passive-group-reaction', 'yes']),
      /invalid_passive_group_reaction/,
    );
    await runSetupWhatsApp(['--config', file, '--thinking-reaction', '👀', '--passive-group-reaction', 'off']);
    const afterCli = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(afterCli.plugins.entries.saul.config.whatsappThinkingReactionEnabled, true);
    assert.equal(afterCli.plugins.entries.saul.config.whatsappThinkingReactionEmoji, '👀');
    assert.equal(afterCli.plugins.entries.saul.config.whatsappPassiveGroupReactionEnabled, false);

    await applyWhatsAppConfigToFile(file, { disable: true });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).channels.whatsapp.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DEFAULT_GROUP_MENTION_PATTERNS enforces strict @-mention only and ignores unmentioned keywords', () => {
  const regexes = DEFAULT_GROUP_MENTION_PATTERNS.map((p) => new RegExp(p, 'i'));
  const matches = (text) => regexes.some((re) => re.test(text));

  for (const hit of ['@Saul 帮我看一下', '@saul what do you think?', '@索尔 这合同有问题吗']) {
    assert.equal(matches(hit), true, `expected hit for: ${hit}`);
  }

  for (const miss of [
    '这事找律师问问',
    '老白和索尔',
    '小粉太惨了',
    '拉罗和萨拉曼卡',
    '炸鸡叔',
    '查克和霍华德',
    'Better Call Saul',
    'Kim Wexler',
    'Saul Goodman',
    '索尔怎么看',
    '今晚吃火锅吗？',
    '明天发奖金吗？',
  ]) {
    assert.equal(matches(miss), false, `unexpected non-@ hit for: ${miss}`);
  }
});
