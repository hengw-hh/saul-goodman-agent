import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectAudioFormat,
  normalizeSaulSpeechText,
  oggOpusDurationMs,
  selectSaulSpeechStyle,
  stripMarkdownForTts,
  synthesizeSaulSpeech,
} from '../src/voice.js';

function makeFakeOggOpus(granuleSamples: bigint): Buffer {
  const buf = Buffer.alloc(64);
  buf.write('OggS', 0, 'ascii');
  buf.writeBigInt64LE(granuleSamples, 6);
  buf.write('OpusHead', 28, 'ascii');
  return buf;
}

test('stripMarkdownForTts and normalizeSaulSpeechText clean syntax without losing meaning', () => {
  const input = [
    '### 合同排雷',
    '**核心结论**：去 [HHM 官网](https://example.com) 看下条款 `section 4` [清嗓子]。',
    '```js\nconsole.log("ignore");\n```',
    '- 第一步：保留证据',
  ].join('\n');
  const cleaned = stripMarkdownForTts(input);
  assert.doesNotMatch(cleaned, /###|\*\*|```|https:\/\/|\[清嗓子\]/);
  assert.match(cleaned, /合同排雷/);
  assert.match(cleaned, /HHM 官网/);
  assert.match(cleaned, /保留证据/);

  const normalized = normalizeSaulSpeechText('我在 ABQ 对付 HHM 律所——你懂的...');
  assert.match(normalized, /Albuquerque/);
  assert.match(normalized, /H H M/);
  assert.doesNotMatch(normalized, /——|\.\.\./);

  assert.equal(selectSaulSpeechStyle('Better Call Saul! 宪法说你有权利'), 'pitch');
  assert.equal(selectSaulSpeechStyle('在 1216 律协听证会上当众反击'), 'courtroom');
  assert.equal(selectSaulSpeechStyle('在奥马哈 Cinnabon 肉桂卷店的日子'), 'serious');
  assert.equal(selectSaulSpeechStyle('美甲店后屋的黄瓜水只给付费客户'), 'witty');
  assert.equal(selectSaulSpeechStyle('深呼吸，被房东克扣押金天还没塌'), 'empathetic');
  assert.equal(selectSaulSpeechStyle('普通聊两句'), 'default');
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

test('synthesizeSaulSpeech succeeds with Opus duration parsing and degrades cleanly to text_fallback on failures', async () => {
  const ogg = makeFakeOggOpus(144000n); // 3000ms
  let capturedBody: Record<string, unknown> | undefined;
  let capturedAuth = '';
  const logs: string[] = [];

  const okRes = await synthesizeSaulSpeech({
    text: '**深呼吸，伙计**，天还没塌。',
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
  assert.equal(capturedBody?.input, '深呼吸，伙计，天还没塌。');
  assert.equal(capturedBody?.style, 'witty');
  assert.equal(logs.some((l) => l.includes('secret-router-key') || l.includes('深呼吸')), false);

  // Upstream 503 degrades gracefully to text_fallback
  const fail503 = await synthesizeSaulSpeech({
    text: '测试降级',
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
    text: '测试缺密钥',
    voiceConfig: { ttsBaseUrl: 'http://nine-router:20128/v1' },
    env: {},
  });
  assert.equal(noKey.ok, false);
  if (!noKey.ok) {
    assert.equal(noKey.fallback, 'text_fallback');
    assert.equal(noKey.reason, 'credential_unavailable');
  }

  // Over-length text rejected cleanly
  const tooLong = await synthesizeSaulSpeech({
    text: 'a'.repeat(1300),
    voiceConfig: { ttsBaseUrl: 'http://nine-router:20128/v1', apiKey: 'test-key' },
  });
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) assert.equal(tooLong.reason, 'text_too_long');
});
