import assert from 'node:assert/strict';
import test from 'node:test';
import { computeWaveformBins, opusWaveform, WHATSAPP_WAVEFORM_BINS } from '../src/delivery-waveform.js';
import {
  createSaulWhatsAppDeliveryBoundary,
  decideWhatsAppVoice,
  DELIVERY_BOUNDARY_GLOBAL,
  extractCurrentTurnPrompt,
  hasInboundVoiceSignal,
  registerSaulWhatsAppDelivery,
  resolveWhatsAppVoicePolicy,
  shouldAttachWhatsAppVoice,
  type WhatsAppDeliveryPort,
} from '../src/whatsapp-delivery.js';
import { WhatsAppReactionCoordinator } from '../src/whatsapp-reactions.js';

function makeFakeOggOpus(): Buffer {
  const buf = Buffer.alloc(64);
  buf.write('OggS', 0, 'ascii');
  buf.writeBigInt64LE(96000n, 6);
  buf.write('OpusHead', 28, 'ascii');
  return buf;
}

test('computeWaveformBins normalizes 16-bit PCM into 64 WhatsApp amplitude bins', async () => {
  // Build 64 bins * 10 samples each = 640 s16le samples = 1280 bytes, ramping from 0 to peak.
  const samples = 640;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const amp = Math.round((i / (samples - 1)) * 20000);
    pcm.writeInt16LE(i % 2 === 0 ? amp : -amp, i * 2);
  }
  const bins = computeWaveformBins(pcm);
  assert.ok(bins);
  assert.equal(bins.length, WHATSAPP_WAVEFORM_BINS);
  assert.equal(bins[WHATSAPP_WAVEFORM_BINS - 1], 100);
  assert.ok(bins[0]! < bins[32]! && bins[32]! < bins[63]!);

  // Tiny / invalid buffers fail softly to undefined
  assert.equal(computeWaveformBins(Buffer.alloc(32)), undefined);
  assert.equal(await opusWaveform(Buffer.from('too-short')), undefined);
});

test('decideWhatsAppVoice defaults to adaptive and enforces strict deterministic priority rules', () => {
  const longExpressiveReply =
    '**中文：**\n先别急，房东扣押金得看合同里写的正常损耗标准。\n\n**English:**\nTake a breath, because your landlord cannot turn a routine security deposit into his personal slush fund. Walk through the lease clause by clause, compare move-in and move-out photos side by side, and put every deduction dispute in writing with a firm deadline before you even think about escalating.';
  const longNeutralReply =
    '**中文：**\n这里是一段比较长但语气平淡的常规说明，不包含情绪戏剧点，也不包含链接或代码。\n\n**English:**\nHere is a fairly routine note about scheduling a quick check-in next Tuesday afternoon around three o clock. Bring the regular folder, confirm the room reservation with the front desk ahead of time, and send a brief summary afterward so everyone keeps the same calendar entry on their side.';
  const longWithLinks = `${longExpressiveReply}\n\n参考链接：\n- https://example.com/lease-guide`;
  const longWithList = `${longExpressiveReply}\n\n- item one\n- item two\n- item three`;
  const longWithCode = `${longExpressiveReply}\n\n\`\`\`js\nconsole.log(1);\n\`\`\``;
  const shortReply = '**中文：**\n先看租约。\n\n**English:**\nCheck your lease first.';

  // Default policy is 'adaptive'
  assert.equal(resolveWhatsAppVoicePolicy(undefined), 'adaptive');
  assert.equal(resolveWhatsAppVoicePolicy('invalid-policy'), 'adaptive');
  assert.equal(resolveWhatsAppVoicePolicy('adaptive'), 'adaptive');
  assert.equal(resolveWhatsAppVoicePolicy('always'), 'always');
  assert.equal(resolveWhatsAppVoicePolicy('on_demand'), 'on_demand');
  assert.equal(resolveWhatsAppVoicePolicy('voice_only'), 'voice_only');
  assert.equal(resolveWhatsAppVoicePolicy('off'), 'off');

  // Inbound voice signal helper (boolean + OpenClaw audio markers)
  assert.equal(hasInboundVoiceSignal(true, ''), true);
  assert.equal(hasInboundVoiceSignal(false, '[Audio] hello'), true);
  assert.equal(hasInboundVoiceSignal(false, 'context\n[Audio 1/2] hello'), true);
  assert.equal(hasInboundVoiceSignal(false, '[media attached: /tmp/note.ogg (audio/ogg)]'), true);
  assert.equal(hasInboundVoiceSignal(false, '[media attached: /tmp/clip.opus]'), true);
  assert.equal(hasInboundVoiceSignal(false, '[media attached: /tmp/photo.jpg (image/jpeg)]'), false);

  // off / always / inbound_voice / voice_only
  assert.deepEqual(decideWhatsAppVoice({ inboundVoice: true, userPrompt: '语音', policy: 'off' }), {
    attach: false,
    reason: 'policy_off',
    mandatory: false,
  });
  assert.deepEqual(decideWhatsAppVoice({ inboundVoice: false, userPrompt: 'hi', policy: 'always' }), {
    attach: true,
    reason: 'policy_always',
    mandatory: true,
  });
  assert.deepEqual(decideWhatsAppVoice({ inboundVoice: true, userPrompt: 'hi', replyText: shortReply }), {
    attach: true,
    reason: 'inbound_voice',
    mandatory: true,
  });
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '[Audio 1/1] 帮我看下合同', replyText: shortReply }),
    { attach: true, reason: 'inbound_voice', mandatory: true },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '帮我用语音念出来', policy: 'voice_only' }),
    { attach: false, reason: 'policy_voice_only', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: true, userPrompt: 'hi', policy: 'voice_only' }),
    { attach: true, reason: 'inbound_voice', mandatory: true },
  );

  // Explicit text-only guard beats explicit voice words
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '不要发语音，文字回复就行', replyText: longExpressiveReply }),
    { attach: false, reason: 'explicit_text_only', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: 'Please send text only, no audio', replyText: longExpressiveReply }),
    { attach: false, reason: 'explicit_text_only', mandatory: false },
  );

  // Explicit voice request is MANDATORY even on short 1-sentence replies (including natural CN group phrasings & "why no voice" complaints)
  for (const prompt of [
    '发条语音',
    '来段语音',
    '发语音',
    '语音说',
    '帮我用语音念出来',
    'Read it aloud in Saul voice',
    '@Saul 发一段语音',
    '@Saul 来一条语音',
    '@Saul 用语音',
    '@Saul 发个英文语音',
    '@Saul 回条语音',
    '@Saul 怎么不发语音了？',
    '@Saul 为什么不发语音了，发语音给我听',
    '@Saul 为啥没语音了',
  ]) {
    assert.deepEqual(
      decideWhatsAppVoice({ inboundVoice: false, userPrompt: prompt, replyText: shortReply }),
      { attach: true, reason: 'explicit_request', mandatory: true },
      `expected explicit_request for: ${prompt}`,
    );
  }

  // Group chat history contamination must NOT trigger explicit_text_only or stale inbound_voice on the current turn
  const groupHistoryWithTextOnly = [
    '[Chat messages since your last reply - for context]',
    'Alice: 刚才别发语音，纯文字就行',
    'Bob: [Audio] earlier voice note',
    '[Current message - respond to this]',
    '@Saul 发语音说说你的看法',
  ].join('\n');
  assert.equal(extractCurrentTurnPrompt(groupHistoryWithTextOnly), '@Saul 发语音说说你的看法');
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: groupHistoryWithTextOnly, replyText: shortReply }),
    { attach: true, reason: 'explicit_request', mandatory: true },
  );

  const groupHistoryAudioThenShortText = [
    '[Chat messages since your last reply - for context]',
    'Alice: [Audio] old message',
    '[Current message - respond to this]',
    '@Saul 晚饭吃啥',
  ].join('\n');
  assert.equal(hasInboundVoiceSignal(false, groupHistoryAudioThenShortText), false);
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: groupHistoryAudioThenShortText, replyText: shortReply }),
    { attach: false, reason: 'adaptive_skip_short_reply', mandatory: false },
  );

  // on_demand override
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '复刻一下电视广告名场面', policy: 'on_demand' }),
    { attach: true, reason: 'on_demand_iconic_scene', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '房东突然涨租违约怎么办？', policy: 'on_demand' }),
    { attach: false, reason: 'on_demand_text_skip', mandatory: false },
  );

  // adaptive scene-aware decisions
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '演一段 chicanery 名场面', replyText: shortReply }),
    { attach: true, reason: 'adaptive_iconic_scene', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '帮我分析押金', replyText: longWithLinks }),
    { attach: false, reason: 'adaptive_skip_links', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '帮我分析押金', replyText: longWithList }),
    { attach: false, reason: 'adaptive_skip_structured', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '帮我分析押金', replyText: longWithCode }),
    { attach: false, reason: 'adaptive_skip_structured', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '房东涨租怎么办？', replyText: shortReply }),
    { attach: false, reason: 'adaptive_skip_short_reply', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '下周开会怎么安排？', replyText: longNeutralReply }),
    { attach: false, reason: 'adaptive_skip_neutral_tone', mandatory: false },
  );
  assert.deepEqual(
    decideWhatsAppVoice({ inboundVoice: false, userPrompt: '房东扣押金怎么办？', replyText: longExpressiveReply }),
    { attach: true, reason: 'adaptive_expressive_scene', mandatory: false },
  );

  // shouldAttachWhatsAppVoice mirrors decideWhatsAppVoice().attach
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '房东扣押金怎么办？', replyText: shortReply }), false);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '房东扣押金怎么办？', replyText: longExpressiveReply }), true);
});

test('WhatsApp delivery sends English PTT voice note with waveform first, then paired bilingual text synchronously', async () => {
  const order: string[] = [];
  const sentTexts: string[] = [];
  const sentVoices: Array<{ bytes: number; mimeType: string; bins?: number }> = [];
  const logs: string[] = [];
  const fakeWaveform = Uint8Array.from({ length: 64 }, (_, i) => i);

  const boundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) } },
    { voiceEnabled: true },
    {
      synthesizeFn: async (params) => {
        assert.equal(params.format, 'opus');
        assert.equal(params.style, 'pitch');
        return {
          ok: true,
          audio: makeFakeOggOpus(),
          format: 'opus',
          mimeType: 'audio/ogg; codecs=opus',
          durationMs: 2000,
          providerModel: 'fish-audio/s3-pro-free',
          synthMs: 42,
        };
      },
      waveformFn: async () => fakeWaveform,
    },
  );

  let started = 0;
  let stopped = 0;
  const port: WhatsAppDeliveryPort = {
    sessionKey: 'agent:main:whatsapp:direct:+15055034455',
    accountId: 'default',
    conversationId: '15055034455@s.whatsapp.net',
    messageId: 'msg-1',
    inboundVoice: true,
    sendText: async (text) => {
      order.push('text');
      sentTexts.push(text);
      return { messageId: 'out-text-1' };
    },
    sendVoice: async ({ audio, mimeType, waveform }) => {
      order.push('voice');
      sentVoices.push({ bytes: audio.length, mimeType, bins: waveform?.length });
      return { messageId: 'out-voice-1' };
    },
    start: () => {
      started++;
    },
    stop: () => {
      stopped++;
    },
  };

  const plan = boundary.createWhatsAppPlan(port);
  plan.dispatcherOptions.onReplyStart();
  const reply = '**English:**\nDid you know that you have rights? Better Call Saul!\n\n**中文：**\n你知道自己拥有权利吗？';
  const res = await plan.delivery.deliver({ text: reply }, { kind: 'final' });
  const settled = plan.dispatcherOptions.onSettled();

  assert.equal(started, 1);
  assert.equal(stopped, 1);
  assert.equal(res.visibleReplySent, true);
  assert.equal(settled.visibleReplySent, true);
  assert.equal(plan.finalize(), true);
  assert.deepEqual(order, ['voice', 'text']);
  assert.equal(sentVoices.length, 1);
  assert.equal(sentVoices[0]!.mimeType, 'audio/ogg; codecs=opus');
  assert.equal(sentVoices[0]!.bins, 64);
  assert.equal(sentTexts[0], reply);

  // Duplicate delivery for the same messageId is ignored cleanly
  await plan.delivery.deliver({ text: reply }, { kind: 'final' });
  assert.equal(sentTexts.length, 1);
  assert.equal(sentVoices.length, 1);

  // Never logs raw reply text or phone numbers, and logs voiceReason + voiceMandatory
  assert.equal(logs.some((l) => l.includes('Did you know') || l.includes('5055034455')), false);
  assert.ok(logs.some((l) => l.includes('voiceReason=inbound_voice') && l.includes('voiceMandatory=true')));
});

test('WhatsApp delivery defaults to adaptive (skips short neutral text, sends expressive/mandatory) and supports always/on_demand + text_fallback', async () => {
  let ttsCalls = 0;
  const order: string[] = [];
  const sentTexts: string[] = [];
  const logs: string[] = [];
  const fakeWaveform = Uint8Array.from({ length: 64 }, (_, i) => i);

  // 1. Default ('adaptive') boundary skips short text reply, sends voice on expressive substantive reply
  const defaultBoundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) } },
    { voiceEnabled: true },
    {
      synthesizeFn: async () => {
        ttsCalls++;
        return {
          ok: true,
          audio: makeFakeOggOpus(),
          format: 'opus',
          mimeType: 'audio/ogg; codecs=opus',
          durationMs: 2000,
          providerModel: 'fish-audio/s3-pro-free',
          synthMs: 12,
        };
      },
      waveformFn: async () => fakeWaveform,
    },
  );
  const shortGroupPort: WhatsAppDeliveryPort = {
    sessionKey: 'agent:main:whatsapp:group:120363000000000000@g.us',
    accountId: 'default',
    conversationId: '120363000000000000@g.us',
    messageId: 'msg-group-short-adaptive',
    inboundVoice: false,
    inboundText: '@Saul 房东突然涨租怎么办？',
    sendText: async (t) => {
      order.push('text');
      sentTexts.push(t);
      return { messageId: 'ok-group-text-short' };
    },
    sendVoice: async () => {
      order.push('voice');
      return { messageId: 'ok-group-voice-short' };
    },
    start: () => {},
    stop: () => {},
  };
  const pShort = defaultBoundary.createWhatsAppPlan(shortGroupPort);
  await pShort.delivery.deliver({ text: '**中文：**\n先看租约。\n\n**English:**\nCheck your lease first.' }, { kind: 'final' });
  assert.equal(ttsCalls, 0);
  assert.deepEqual(order, ['text']);
  assert.equal(sentTexts.length, 1);
  assert.ok(logs.some((l) => l.includes('voiceReason=adaptive_skip_short_reply') && l.includes('voiceMandatory=false')));

  const expressiveGroupPort: WhatsAppDeliveryPort = {
    ...shortGroupPort,
    messageId: 'msg-group-expressive-adaptive',
  };
  const expressiveReply =
    '**中文：**\n别急，房东想凭空扣押金，得拿出合同依据和交接照片。\n\n**English:**\nTake a breath, because your landlord cannot turn a routine security deposit into his personal slush fund. Walk through the lease clause by clause, compare move-in and move-out photos side by side, and put every deduction dispute in writing with a firm deadline before you even think about escalating.';
  const pExpressive = defaultBoundary.createWhatsAppPlan(expressiveGroupPort);
  await pExpressive.delivery.deliver({ text: expressiveReply }, { kind: 'final' });
  assert.equal(ttsCalls, 1);
  assert.deepEqual(order, ['text', 'voice', 'text']);
  assert.equal(sentTexts.length, 2);
  assert.ok(logs.some((l) => l.includes('voiceReason=adaptive_expressive_scene') && l.includes('voiceMandatory=false')));

  // 2. Explicit env SAUL_WHATSAPP_VOICE_POLICY=on_demand skips TTS on ordinary text turns and degrades to text_fallback on TTS failure
  let onDemandTtsCalls = 0;
  const onDemandBoundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: () => {}, warn: () => {}, error: () => {} } },
    { voiceEnabled: true },
    {
      env: { SAUL_WHATSAPP_VOICE_POLICY: 'on_demand' },
      synthesizeFn: async () => {
        onDemandTtsCalls++;
        return { ok: false, fallback: 'text_fallback', reason: 'provider_failed', synthMs: 10 };
      },
    },
  );

  const textPort: WhatsAppDeliveryPort = {
    sessionKey: 'agent:main:whatsapp:direct:+15055034455',
    accountId: 'default',
    conversationId: '15055034455@s.whatsapp.net',
    messageId: 'msg-text-only',
    inboundVoice: false,
    inboundText: '房东突然涨租怎么办？',
    sendText: async (t) => {
      sentTexts.push(t);
      return { messageId: 'ok-1' };
    },
    sendVoice: async () => {
      throw new Error('should not send voice on ordinary text turn under on_demand');
    },
    start: () => {},
    stop: () => {},
  };
  const p1 = onDemandBoundary.createWhatsAppPlan(textPort);
  await p1.delivery.deliver({ text: '**中文：**\n先看租约。\n\n**English:**\nCheck your lease.' }, { kind: 'final' });
  assert.equal(onDemandTtsCalls, 0);
  assert.equal(sentTexts.length, 3);

  // 3. Inbound voice turn when TTS fails -> gracefully falls back to bilingual text
  const voiceFailPort: WhatsAppDeliveryPort = {
    ...textPort,
    messageId: 'msg-voice-fail',
    inboundVoice: true,
  };
  const p2 = onDemandBoundary.createWhatsAppPlan(voiceFailPort);
  const res2 = await p2.delivery.deliver({ text: '**中文：**\n照样罩着你。\n\n**English:**\nStill got your back.' }, { kind: 'final' });
  assert.equal(onDemandTtsCalls, 1);
  assert.equal(res2.visibleReplySent, true);
  assert.equal(sentTexts.length, 4);
});

test('registerSaulWhatsAppDelivery binds global boundary and captures prompt hints via before_prompt_build', async () => {
  let hook: ((ev: unknown, ctx: { sessionKey?: string }) => void) | undefined;
  const fakeApi = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    on(name: string, fn: (ev: unknown, ctx: { sessionKey?: string }) => void) {
      if (name === 'before_prompt_build') hook = fn;
    },
  };
  let ttsCalled = false;
  registerSaulWhatsAppDelivery(fakeApi as never, { voiceEnabled: true, whatsappVoicePolicy: 'on_demand' }, {
    synthesizeFn: async () => {
      ttsCalled = true;
      return { ok: true, audio: makeFakeOggOpus(), format: 'opus', mimeType: 'audio/ogg; codecs=opus', providerModel: 'saul-tts', synthMs: 5 };
    },
    waveformFn: async () => undefined,
  });

  const globalBoundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as ReturnType<
    typeof createSaulWhatsAppDeliveryBoundary
  >;
  assert.equal(globalBoundary?.version, 1);

  // Simulate user text asking to read aloud -> captured by before_prompt_build -> triggers voice delivery
  hook!({ prompt: '帮我用语音复刻这段名场面' }, { sessionKey: 'agent:main:whatsapp:direct:+15055034455' });
  const plan = globalBoundary.createWhatsAppPlan({
    sessionKey: 'agent:main:whatsapp:direct:+15055034455',
    accountId: 'default',
    conversationId: '15055034455@s.whatsapp.net',
    messageId: 'msg-prompt-hint',
    inboundVoice: false,
    sendText: async () => ({ messageId: 't1' }),
    sendVoice: async () => ({ messageId: 'v1' }),
    start: () => {},
    stop: () => {},
  });
  await plan.delivery.deliver({ text: '**English:**\nBetter Call Saul!\n\n**中文：**\n找索尔！' }, { kind: 'final' });
  assert.equal(ttsCalled, true);
});

test('WhatsApp delivery condenses >1200-char English replies at sentence boundary instead of dropping voice with text_too_long', async () => {
  const longEnglish = Array.from(
    { length: 22 },
    (_, i) => `Clause ${i + 1} says the landlord still has to document every single deduction in writing.`,
  ).join(' ');
  assert.ok(longEnglish.length > 1500);
  const fullReply = `**English:**\n${longEnglish}\n\n**中文：**\n这是完整的多条合同拆解正文。`;

  let sentTtsInput = '';
  const sentOrder: string[] = [];
  let deliveredText = '';
  const boundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: () => {}, warn: () => {}, error: () => {} } },
    {
      voiceEnabled: true,
      ttsBaseUrl: 'http://nine-router:20128/v1',
      apiKey: 'test-key',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string };
        sentTtsInput = String(body.input ?? '');
        return new Response(new Uint8Array(makeFakeOggOpus()), {
          status: 200,
          headers: { 'Content-Type': 'audio/ogg', 'x-saul-tts-provider': 'fish-audio/s3-pro-free' },
        });
      }) as typeof globalThis.fetch,
    },
    {
      waveformFn: async () => Uint8Array.from({ length: 64 }, () => 50),
    },
  );

  const plan = boundary.createWhatsAppPlan({
    sessionKey: 'agent:main:whatsapp:group:120363000000000000@g.us',
    accountId: 'default',
    conversationId: '120363000000000000@g.us',
    messageId: 'msg-long-group-reply',
    inboundVoice: false,
    inboundText: '@Saul 帮我详细拆解合同',
    sendVoice: async () => {
      sentOrder.push('voice');
      return { messageId: 'v-long' };
    },
    sendText: async (text) => {
      sentOrder.push('text');
      deliveredText = text;
      return { messageId: 't-long' };
    },
    start: () => {},
    stop: () => {},
  });

  const res = await plan.delivery.deliver({ text: fullReply }, { kind: 'final' });
  assert.equal(res.visibleReplySent, true);
  assert.deepEqual(sentOrder, ['voice', 'text']);
  assert.ok(sentTtsInput.length > 350 && sentTtsInput.length <= 900);
  assert.ok(sentTtsInput.endsWith('.'));
  assert.equal(deliveredText, fullReply);
});

test('WhatsApp delivery keeps voice and text synchronized (never sends text before TTS finishes) and retries transient sendText failure after voice sends', async () => {
  const events: string[] = [];
  let textAttempts = 0;

  const boundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: () => {}, warn: () => {}, error: () => {} } },
    { voiceEnabled: true, whatsappVoicePolicy: 'always' },
    {
      synthesizeFn: async () => {
        events.push('tts_start');
        await new Promise((r) => setTimeout(r, 30));
        events.push('tts_done');
        return {
          ok: true,
          audio: makeFakeOggOpus(),
          format: 'opus',
          mimeType: 'audio/ogg; codecs=opus',
          providerModel: 'fish-audio/s3-pro-free',
          synthMs: 30,
        };
      },
      waveformFn: async () => Uint8Array.from({ length: 64 }, () => 40),
    },
  );

  const plan = boundary.createWhatsAppPlan({
    sessionKey: 'agent:main:whatsapp:group:120363000000000000@g.us',
    accountId: 'default',
    conversationId: '120363000000000000@g.us',
    messageId: 'msg-sync-paired',
    inboundVoice: false,
    sendVoice: async () => {
      events.push('send_voice');
      return { messageId: 'v-sync' };
    },
    sendText: async () => {
      textAttempts++;
      events.push(`send_text_${textAttempts}`);
      if (textAttempts === 1) throw new Error('transient_socket_hiccup');
      return { messageId: 't-sync' };
    },
    start: () => {},
    stop: () => {},
  });

  const res = await plan.delivery.deliver({ text: '**English:**\nPaired reply.\n\n**中文：**\n同步送达。' }, { kind: 'final' });
  assert.equal(res.visibleReplySent, true);
  assert.deepEqual(events, ['tts_start', 'tts_done', 'send_voice', 'send_text_1', 'send_text_2']);
});

test('WhatsApp delivery re-pulses typing after thinking hourglass and swaps hourglass to completion mood emoji', async () => {
  const events: string[] = [];
  const reactions: string[] = [];
  const coordinator = new WhatsAppReactionCoordinator({ thinkingEnabled: true, reactionsEnabled: true });
  const boundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: () => {}, warn: () => {}, error: () => {} } },
    { voiceEnabled: false },
    { voicePolicy: 'off', reactionCoordinator: coordinator },
  );

  const plan = boundary.createWhatsAppPlan({
    sessionKey: 'agent:main:whatsapp:direct:+15055034455',
    accountId: 'default',
    conversationId: '15055034455@s.whatsapp.net',
    chatJid: '15055034455@s.whatsapp.net',
    messageId: 'msg-hourglass-mood',
    inboundVoice: false,
    inboundText: '房东合同里写了高额违约金陷阱怎么办',
    sendReaction: async (req) => {
      reactions.push(req.emoji);
      events.push(`react:${req.emoji || 'clear'}`);
    },
    pulseTyping: () => {
      events.push('pulse_typing');
    },
    sendVoice: async () => ({ messageId: 'v-unused' }),
    sendText: async () => {
      events.push('send_text');
      return { messageId: 't-ok' };
    },
    start: () => {
      events.push('start_typing');
    },
    stop: () => {
      events.push('stop_typing');
    },
  });

  plan.dispatcherOptions.onReplyStart();
  await new Promise((r) => setTimeout(r, 20));
  const delivered = await plan.delivery.deliver(
    { text: '**中文：**\n别签这种霸王条款。\n\n**English:**\nNever sign a predatory penalty trap.' },
    { kind: 'final' },
  );
  await new Promise((r) => setTimeout(r, 20));
  plan.dispatcherOptions.onSettled();

  assert.equal(delivered.visibleReplySent, true);
  assert.deepEqual(reactions, ['🤔', '⚠️']);
  assert.equal(events[0], 'start_typing');
  assert.equal(events[1], 'react:🤔');
  assert.equal(events[2], 'pulse_typing');
  assert.equal(events[3], 'send_text');
  assert.equal(events[4], 'react:⚠️');
});
