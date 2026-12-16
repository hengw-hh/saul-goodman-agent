import assert from 'node:assert/strict';
import test from 'node:test';
import { computeWaveformBins, opusWaveform, WHATSAPP_WAVEFORM_BINS } from '../src/delivery-waveform.js';
import {
  createSaulWhatsAppDeliveryBoundary,
  DELIVERY_BOUNDARY_GLOBAL,
  registerSaulWhatsAppDelivery,
  resolveWhatsAppVoicePolicy,
  shouldAttachWhatsAppVoice,
  type WhatsAppDeliveryPort,
} from '../src/whatsapp-delivery.js';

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

test('shouldAttachWhatsAppVoice defaults to always and supports on_demand/voice_only/off overrides', () => {
  // Default policy is 'always': text DMs, voice DMs, and @-mentioned group replies all attach voice.
  assert.equal(resolveWhatsAppVoicePolicy(undefined), 'always');
  assert.equal(resolveWhatsAppVoicePolicy('invalid-policy'), 'always');
  assert.equal(resolveWhatsAppVoicePolicy('on_demand'), 'on_demand');
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '房东突然涨租违约怎么办？' }), true);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: true, userPrompt: 'hi' }), true);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '' }), true);

  // Explicit on_demand override preserves smart on-demand behavior
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: true, userPrompt: 'hi', policy: 'on_demand' }), true);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '帮我用语音念出来', policy: 'on_demand' }), true);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '复刻一下电视广告名场面', policy: 'on_demand' }), true);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: 'Read it aloud in Saul voice', policy: 'on_demand' }), true);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '房东突然涨租违约怎么办？', policy: 'on_demand' }), false);

  // Explicit voice_only and off overrides
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: false, userPrompt: '帮我用语音念出来', policy: 'voice_only' }), false);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: true, userPrompt: 'hi', policy: 'voice_only' }), true);
  assert.equal(shouldAttachWhatsAppVoice({ inboundVoice: true, userPrompt: '语音', policy: 'off' }), false);
});

test('WhatsApp delivery overlaps TTS with immediate bilingual text by default and supports voiceFirst mode', async () => {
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
  assert.deepEqual(order, ['text', 'voice']);
  assert.equal(sentVoices.length, 1);
  assert.equal(sentVoices[0]!.mimeType, 'audio/ogg; codecs=opus');
  assert.equal(sentVoices[0]!.bins, 64);
  assert.equal(sentTexts[0], reply);

  // Duplicate delivery for the same messageId is ignored cleanly
  await plan.delivery.deliver({ text: reply }, { kind: 'final' });
  assert.equal(sentTexts.length, 1);
  assert.equal(sentVoices.length, 1);

  // Never logs raw reply text or phone numbers
  assert.equal(logs.some((l) => l.includes('Did you know') || l.includes('5055034455')), false);
});

test('WhatsApp delivery defaults to always attaching English PTT voice on text DM & group replies, and supports on_demand + text_fallback', async () => {
  let ttsCalls = 0;
  const order: string[] = [];
  const sentTexts: string[] = [];
  const fakeWaveform = Uint8Array.from({ length: 64 }, (_, i) => i);

  // 1. Default ('always') boundary sends English PTT voice note first even on ordinary text DM & @-mentioned group reply
  const defaultBoundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: () => {}, warn: () => {}, error: () => {} } },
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
  const groupTextPort: WhatsAppDeliveryPort = {
    sessionKey: 'agent:main:whatsapp:group:120363000000000000@g.us',
    accountId: 'default',
    conversationId: '120363000000000000@g.us',
    messageId: 'msg-group-text-always',
    inboundVoice: false,
    inboundText: '@Saul 房东突然涨租怎么办？',
    sendText: async (t) => {
      order.push('text');
      sentTexts.push(t);
      return { messageId: 'ok-group-text' };
    },
    sendVoice: async () => {
      order.push('voice');
      return { messageId: 'ok-group-voice' };
    },
    start: () => {},
    stop: () => {},
  };
  const pDefault = defaultBoundary.createWhatsAppPlan(groupTextPort);
  await pDefault.delivery.deliver({ text: '**English:**\nCheck your lease first.\n\n**中文：**\n先看租约。' }, { kind: 'final' });
  assert.equal(ttsCalls, 1);
  assert.deepEqual(order, ['text', 'voice']);
  assert.equal(sentTexts.length, 1);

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
  await p1.delivery.deliver({ text: '**English:**\nCheck your lease.\n\n**中文：**\n先看租约。' }, { kind: 'final' });
  assert.equal(onDemandTtsCalls, 0);
  assert.equal(sentTexts.length, 2);

  // 3. Inbound voice turn when TTS fails -> gracefully falls back to bilingual text
  const voiceFailPort: WhatsAppDeliveryPort = {
    ...textPort,
    messageId: 'msg-voice-fail',
    inboundVoice: true,
  };
  const p2 = onDemandBoundary.createWhatsAppPlan(voiceFailPort);
  const res2 = await p2.delivery.deliver({ text: '**English:**\nStill got your back.\n\n**中文：**\n照样罩着你。' }, { kind: 'final' });
  assert.equal(onDemandTtsCalls, 1);
  assert.equal(res2.visibleReplySent, true);
  assert.equal(sentTexts.length, 3);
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
  assert.deepEqual(sentOrder, ['text', 'voice']);
  assert.ok(sentTtsInput.length > 350 && sentTtsInput.length <= 900);
  assert.ok(sentTtsInput.endsWith('.'));
  assert.equal(deliveredText, fullReply);
});

test('WhatsApp default concurrent mode sends text while TTS is still in flight and supports voiceFirst override', async () => {
  let releaseTts: (() => void) | undefined;
  const ttsGate = new Promise<void>((r) => {
    releaseTts = r;
  });
  let ttsStarted = false;
  let textSentBeforeTtsFinished = false;
  let ttsFinished = false;

  const boundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: () => {}, warn: () => {}, error: () => {} } },
    { voiceEnabled: true },
    {
      synthesizeFn: async () => {
        ttsStarted = true;
        await ttsGate;
        ttsFinished = true;
        return {
          ok: true,
          audio: makeFakeOggOpus(),
          format: 'opus',
          mimeType: 'audio/ogg; codecs=opus',
          providerModel: 'fish-audio/s3-pro',
          synthMs: 20,
        };
      },
      waveformFn: async () => undefined,
    },
  );

  const plan = boundary.createWhatsAppPlan({
    sessionKey: 'agent:main:whatsapp:direct:+15055034455',
    accountId: 'default',
    conversationId: '15055034455@s.whatsapp.net',
    messageId: 'msg-concurrent',
    inboundVoice: false,
    sendText: async () => {
      textSentBeforeTtsFinished = ttsStarted && !ttsFinished;
      releaseTts?.();
      return { messageId: 't-fast' };
    },
    sendVoice: async () => ({ messageId: 'v-after' }),
    start: () => {},
    stop: () => {},
  });

  await plan.delivery.deliver({ text: '**English:**\nFast reply.\n\n**中文：**\n秒回。' }, { kind: 'final' });
  assert.equal(textSentBeforeTtsFinished, true);

  // Explicit voiceFirst: true preserves voice-before-text serialization
  const vfOrder: string[] = [];
  const vfBoundary = createSaulWhatsAppDeliveryBoundary(
    { logger: { info: () => {}, warn: () => {}, error: () => {} } },
    { voiceEnabled: true },
    {
      voiceFirst: true,
      synthesizeFn: async () => ({
        ok: true,
        audio: makeFakeOggOpus(),
        format: 'opus',
        mimeType: 'audio/ogg; codecs=opus',
        providerModel: 'fish-audio/s3-pro',
        synthMs: 5,
      }),
      waveformFn: async () => undefined,
    },
  );
  const vfPlan = vfBoundary.createWhatsAppPlan({
    sessionKey: 'agent:main:whatsapp:direct:+15055034455',
    accountId: 'default',
    conversationId: '15055034455@s.whatsapp.net',
    messageId: 'msg-voice-first',
    inboundVoice: false,
    sendText: async () => {
      vfOrder.push('text');
      return { messageId: 't-vf' };
    },
    sendVoice: async () => {
      vfOrder.push('voice');
      return { messageId: 'v-vf' };
    },
    start: () => {},
    stop: () => {},
  });
  await vfPlan.delivery.deliver({ text: '**English:**\nVoice first.\n\n**中文：**\n语音优先。' }, { kind: 'final' });
  assert.deepEqual(vfOrder, ['voice', 'text']);
});
