import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeE164, applyWhatsAppConfigToFile, DEFAULT_GROUP_MENTION_PATTERNS } from './setup-whatsapp.mjs';

test('E.164 values are validated strictly', () => {
  assert.equal(normalizeE164('+8613812345678'), '+8613812345678');
  for (const x of ['8613812345678', '+01234567', '+123456', '+1234567890123456', ' +12345678']) {
    assert.throws(() => normalizeE164(x), /invalid_e164/);
  }
});

test('WhatsApp config enables strict @mention group gating, always voice default, and preserves unrelated settings', async () => {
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
    assert.deepEqual(config.messages.groupChat.mentionPatterns, [...DEFAULT_GROUP_MENTION_PATTERNS]);
    assert.equal(config.messages.groupChat.historyLimit, 50);
    assert.equal(config.channels.whatsapp.selfChatMode, false);
    assert.equal(config.channels.whatsapp.mediaMaxMb, 12);
    assert.equal(config.channels.whatsapp.sendReadReceipts, true);
    assert.deepEqual(config.plugins.allow, ['other', 'whatsapp']);
    assert.equal(config.plugins.entries.saul.config.whatsappVoicePolicy, 'always');
    assert.equal(config.channels.whatsapp.custom, 'kept');

    const initial = await readFile(file, 'utf8');
    await applyWhatsAppConfigToFile(file, { allowFrom: [phone] });
    assert.equal(await readFile(file, 'utf8'), initial);

    const overrideCfg = await applyWhatsAppConfigToFile(file, {
      groupPolicy: 'disabled',
      voicePolicy: 'on_demand',
    });
    assert.equal(overrideCfg.channels.whatsapp.groupPolicy, 'disabled');
    assert.equal(overrideCfg.channels.whatsapp.groups['*'].requireMention, true);
    assert.equal(overrideCfg.plugins.entries.saul.config.whatsappVoicePolicy, 'on_demand');

    await applyWhatsAppConfigToFile(file, { disable: true });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).channels.whatsapp.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DEFAULT_GROUP_MENTION_PATTERNS matches BCS/BB characters and lawyer cues without common false positives', () => {
  const regexes = DEFAULT_GROUP_MENTION_PATTERNS.map((p) => new RegExp(p, 'i'));
  const matches = (text) => regexes.some((re) => re.test(text));

  for (const hit of [
    '老白和海森堡',
    '小粉太惨了',
    '拉罗和萨拉曼卡',
    '炸鸡叔',
    '查克和霍华德',
    '律师怎么看',
    'Kim Wexler',
    'Mike Ehrmantraut',
    '麦克太稳了',
    'Better Call Saul',
    'Breaking Bad',
    'Gus Fring',
    'Walter White',
    'Jesse Pinkman',
    'Lalo',
    'HHM',
    '金·韦克斯勒',
    '叮叮叔',
  ]) {
    assert.equal(matches(hit), true, `expected hit for: ${hit}`);
  }

  for (const miss of [
    '今晚吃火锅吗？',
    '明天发奖金吗？',
    '小白菜多少钱？',
    '麦克风没声音了',
    '金价涨了吗',
    '白开水来一杯',
    'Kim said hi',
    'Mike is coming',
    'Hank called',
    'Jesse is late',
  ]) {
    assert.equal(matches(miss), false, `unexpected false positive for: ${miss}`);
  }
});
