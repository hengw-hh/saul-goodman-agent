import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BILINGUAL_REPLY_RULE,
  condenseSpeechText,
  containsCjk,
  detectAudioFormat,
  extractEnglishForTts,
  normalizeSaulSpeechText,
  oggOpusDurationMs,
  registerSaulVoice,
  selectSaulSpeechStyle,
  stripMarkdownForTts,
  synthesizeSaulSpeech,
  TURN_BILINGUAL_REMINDER,
  WHATSAPP_MAX_SPEECH_CHARS,
} from '../src/voice.js';

function makeFakeOggOpus(granuleSamples: bigint): Buffer {
  const buf = Buffer.alloc(64);
  buf.write('OggS', 0, 'ascii');
  buf.writeBigInt64LE(granuleSamples, 6);
  buf.write('OpusHead', 28, 'ascii');
  return buf;
}

test('extractEnglishForTts and normalizeSaulSpeechText isolate pure English from bilingual replies', () => {
  const bilingual = [
    '**English:**',
    'Did you know that you have rights? (smiles) Check [HHM](https://example.com) in ABQ — Better Call Saul!',
    '```js\nconsole.log("ignore");\n```',
    '',
    '**中文：**',
    '你知道自己拥有权利吗？先别慌，打给我再说——宪法说你有权利。',
    '> "Quoted English inside Chinese block should stay out."',
    '<details><summary>展开</summary>细节</details>',
  ].join('\n');
  const cleaned = stripMarkdownForTts(bilingual);
  assert.doesNotMatch(cleaned, /\*\*|```|https:\/\/|<details>|<\/details>/);

  const spoken = extractEnglishForTts(bilingual);
  assert.equal(containsCjk(spoken), false, spoken);
  assert.doesNotMatch(spoken, /English:|中文|smiles|console\.log|details|Quoted English/i);
  assert.match(spoken, /Did you know that you have rights\?/);
  assert.match(spoken, /H H M/);
  assert.match(spoken, /Albuquerque/);
  assert.match(spoken, /Better Call Saul!/);

  // Pure Chinese input returns empty string (never feeds Chinese to English voice).
  assert.equal(extractEnglishForTts('深呼吸，别慌，天还没塌。'), '');
  assert.equal(normalizeSaulSpeechText('**中文：** 纯中文回复，没有英文台词。'), '');

  // Trailing reference URLs after Chinese OR under an English Sources block never leak into TTS.
  const withTrailingLinks = [
    '**English:**',
    'I dug around for that exact line and came up empty, so take a look at the closest pages yourself.',
    '',
    '**中文：**',
    '这句原话我翻了一圈没找到确切出处，把相关页面链接放下面给你自己看。',
    '',
    '参考链接：',
    '- https://en.wikiquote.org/wiki/Better_Call_Saul',
    '- https://breakingbad.fandom.com/wiki/Saul_Goodman',
  ].join('\n');
  const spokenWithLinks = extractEnglishForTts(withTrailingLinks);
  assert.equal(
    spokenWithLinks,
    'I dug around for that exact line and came up empty, so take a look at the closest pages yourself.',
  );
  assert.doesNotMatch(spokenWithLinks, /https?:|wikiquote|fandom|参考链接/i);

  const withEnglishSourcesHeader = [
    '**English:**',
    'Nothing concrete turned up on that exact quote.',
    'Sources:',
    '- Wikiquote Better Call Saul: https://en.wikiquote.org/wiki/Better_Call_Saul',
  ].join('\n');
  assert.equal(extractEnglishForTts(withEnglishSourcesHeader), 'Nothing concrete turned up on that exact quote.');

  // Prompt rules avoid pink-elephant stock clichés.
  assert.doesNotMatch(BILINGUAL_REPLY_RULE, /pump the brakes|hold the phone|\bpal\b|neon sign|strip-mall/i);
  assert.doesNotMatch(TURN_BILINGUAL_REMINDER, /pump the brakes|hold the phone|\bpal\b|neon sign|strip-mall/i);

  // English & Chinese cues both drive style selection (including expressive whisper & indignant modes).
  assert.equal(selectSaulSpeechStyle('Did you know that you have rights? The Constitution says you do!'), 'pitch');
  assert.equal(selectSaulSpeechStyle('Between you and me, keep this quiet for now.'), 'whisper');
  assert.equal(selectSaulSpeechStyle('Are you kidding me?! That is highway robbery and a total scam!'), 'indignant');
  assert.equal(selectSaulSpeechStyle('Chicanery at the bar hearing over 1216 and Magna Carta'), 'courtroom');
  assert.equal(selectSaulSpeechStyle('Working at Cinnabon in Omaha as Gene Takavic'), 'serious');
  assert.equal(selectSaulSpeechStyle('Cucumber water for customer only at the nail salon'), 'witty');
  assert.equal(selectSaulSpeechStyle('Take a deep breath, that landlord cannot keep your deposit'), 'empathetic');
  assert.equal(selectSaulSpeechStyle('Just grabbing coffee'), 'default');
});

test('oggOpusDurationMs and detectAudioFormat validate audio headers accurately', () => {
  const ogg = makeFakeOggOpus(96000n); // 96000 / 48 = 2000ms
  assert.equal(detectAudioFormat(ogg), 'opus');
  assert.equal(oggOpusDurationMs(ogg), 2000);

  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0, 'ascii');
  wav.write('WAVE', 8, 'ascii');
  assert.equal(detectAudioFormat(wav), 'wav');

  const mp3 = Buffer.alloc(40);
  mp3.write('ID3', 0, 'ascii');
  assert.equal(detectAudioFormat(mp3), 'mp3');

  assert.equal(detectAudioFormat(Buffer.from('not-an-audio-file-at-all-0123456789')), null);
});

test('synthesizeSaulSpeech sends pure English only and degrades cleanly to text_fallback', async () => {
  const ogg = makeFakeOggOpus(144000n); // 3000ms
  let capturedBody: Record<string, unknown> | undefined;
  let capturedAuth = '';
  const logs: string[] = [];

  const okRes = await synthesizeSaulSpeech({
    text: '**English:**\nTake a breath. The sky is not falling.\n\n**中文：**\n深呼吸，别慌，天还没塌。',
    style: 'witty',
    format: 'opus',
    voiceConfig: {
      ttsBaseUrl: 'http://nine-router:20128/v1',
      apiKey: 'secret-router-key-should-not-log',
      ttsModel: 'saul-tts',
      ttsVoice: 'saul-v1',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(new Uint8Array(ogg), {
          status: 200,
          headers: {
            'Content-Type': 'audio/ogg',
            'x-saul-tts-provider': 'fish-audio/s3-pro-free',
          },
        });
      }) as typeof globalThis.fetch,
    },
    logger: { info: (m) => logs.push(m), warn: () => {} },
  });

  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.format, 'opus');
    assert.equal(okRes.durationMs, 3000);
    assert.equal(okRes.providerModel, 'fish-audio/s3-pro-free');
  }
  assert.equal(capturedAuth, 'Bearer secret-router-key-should-not-log');
  assert.equal(capturedBody?.input, 'Take a breath. The sky is not falling.');
  assert.equal(containsCjk(String(capturedBody?.input ?? '')), false);
  assert.equal(capturedBody?.style, 'witty');
  assert.equal(logs.some((l) => l.includes('secret-router-key') || l.includes('Take a breath')), false);

  // Pure Chinese degrades cleanly with no_english_text without hitting upstream
  const pureChinese = await synthesizeSaulSpeech({
    text: '纯中文测试，不应送进英文音色。',
    voiceConfig: {
      ttsBaseUrl: 'http://nine-router:20128/v1',
      apiKey: 'test-key',
      fetchImpl: (async () => {
        throw new Error('should not call upstream');
      }) as typeof globalThis.fetch,
    },
  });
  assert.equal(pureChinese.ok, false);
  if (!pureChinese.ok) {
    assert.equal(pureChinese.fallback, 'text_fallback');
    assert.equal(pureChinese.reason, 'no_english_text');
  }

  // Upstream 503 degrades gracefully to text_fallback
  const fail503 = await synthesizeSaulSpeech({
    text: 'Fallback test line.',
    voiceConfig: {
      ttsBaseUrl: 'http://nine-router:20128/v1',
      apiKey: 'test-key',
      fetchImpl: (async () => new Response('{"error":"unavailable"}', { status: 503 })) as typeof globalThis.fetch,
    },
  });
  assert.equal(fail503.ok, false);
  if (!fail503.ok) {
    assert.equal(fail503.fallback, 'text_fallback');
    assert.equal(fail503.reason, 'provider_failed');
  }

  // Missing API key degrades gracefully to text_fallback
  const noKey = await synthesizeSaulSpeech({
    text: 'Missing key test.',
    voiceConfig: { ttsBaseUrl: 'http://nine-router:20128/v1' },
    env: {},
  });
  assert.equal(noKey.ok, false);
  if (!noKey.ok) {
    assert.equal(noKey.fallback, 'text_fallback');
    assert.equal(noKey.reason, 'credential_unavailable');
  }

  // Over-length multi-sentence text is condensed cleanly at a sentence boundary by default
  // so voice delivery never drops silently on long user-requested replies.
  const longMultiSentence = Array.from(
    { length: 24 },
    (_, i) => `Sentence number ${i + 1} gives you real Albuquerque leverage before the judge blinks.`,
  ).join(' ');
  assert.ok(longMultiSentence.length > 1400);
  const condensed = condenseSpeechText(longMultiSentence, WHATSAPP_MAX_SPEECH_CHARS);
  assert.equal(condensed.truncated, true);
  assert.ok(condensed.text.length <= WHATSAPP_MAX_SPEECH_CHARS);
  assert.ok(condensed.text.endsWith('.'), `expected clean sentence boundary: ${condensed.text.slice(-30)}`);

  let condensedCaptured = '';
  const condensedRes = await synthesizeSaulSpeech({
    text: `**English:**\n${longMultiSentence}\n\n**中文：**\n这是一段用户主动要求展开的长篇拆解。`,
    maxChars: WHATSAPP_MAX_SPEECH_CHARS,
    voiceConfig: {
      ttsBaseUrl: 'http://nine-router:20128/v1',
      apiKey: 'test-key',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { input?: string };
        condensedCaptured = String(parsed.input ?? '');
        return new Response(new Uint8Array(ogg), {
          status: 200,
          headers: { 'Content-Type': 'audio/ogg', 'x-saul-tts-provider': 'fish-audio/s3-pro-free' },
        });
      }) as typeof globalThis.fetch,
    },
  });
  assert.equal(condensedRes.ok, true);
  assert.ok(condensedCaptured.length > 350 && condensedCaptured.length <= WHATSAPP_MAX_SPEECH_CHARS);
  assert.ok(condensedCaptured.endsWith('.'));

  // Explicit truncateOverLimit: false still rejects over-length text with text_too_long
  const tooLong = await synthesizeSaulSpeech({
    text: 'a'.repeat(1300),
    truncateOverLimit: false,
    voiceConfig: { ttsBaseUrl: 'http://nine-router:20128/v1', apiKey: 'test-key' },
  });
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) assert.equal(tooLong.reason, 'text_too_long');
});

test('registerSaulVoice unconditionally injects English-primary bilingual contract on direct and group turns', () => {
  type Handler = (event: unknown, ctx: { sessionKey?: string }) => Record<string, unknown> | undefined;
  let hook: Handler | undefined;
  const fakeApi = {
    on(name: string, fn: Handler) {
      if (name === 'before_prompt_build') hook = fn;
    },
  };
  registerSaulVoice(fakeApi as never, {});
  assert.ok(hook, 'before_prompt_build hook registered');

  const direct = hook!({}, { sessionKey: 'agent:main:main' });
  assert.ok(String(direct?.appendSystemContext ?? '').includes(BILINGUAL_REPLY_RULE));
  assert.equal(direct?.prependContext, TURN_BILINGUAL_REMINDER);

  const group = hook!({}, { sessionKey: 'agent:main:web:group:case-1' });
  assert.ok(String(group?.appendSystemContext ?? '').includes(BILINGUAL_REPLY_RULE));
  assert.equal(group?.prependContext, TURN_BILINGUAL_REMINDER);

  assert.equal(hook!({}, { sessionKey: 'agent:main:cron:daily' }), undefined);
});
